// Valid Ruby the vendored grammar reads wrongly, spelled so that it does not.
// See "Parse repair" in ARCHITECTURE.md.
import type { Node, Tree } from "./ruby.ts";
import { childrenOf } from "./walk.ts";

/** Words after which `<<ID` starts a heredoc even with no space between. */
const BEFORE_VALUE =
  /(?<![.\p{L}\p{N}_@$])(?:and|begin|break|case|class|do|else|elsif|ensure|if|in|next|not|or|rescue|return|then|unless|until|when|while)$/u;
/** `%w<<a>`: a literal that `<` opens. */
const PERCENT = /%[wWiIqQrsx]?$/;
/** What `<<ID` after a space appends to, whatever else the file says. */
const ALWAYS_VALUE = /(?:[@$][\p{L}\p{N}_]+|(?<![.\p{L}\p{N}_])self|["'`])$/u;
const BARE_NAME = /(?<![.:@$\p{L}\p{N}_])[\p{Ll}_][\p{L}\p{N}_]*$/u;

/** How far back a local is looked for, in characters. */
const LOOK_BACK = 4_000;

/** Whether `name` is visibly a local where `before` ends: a parameter of the
 * method or a block, or assigned, since the last `def`. */
const isLocal = (before: string, name: string): boolean => {
  const def = before.lastIndexOf("def ");
  const scope = before.slice(Math.max(def, 0));
  const word = `(?<![.:@$\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_?!:])`;
  return new RegExp(
    `${word}[ \\t]*(?:,[^\\n=]*)?(?:[-+*/|&]|\\|\\||&&|\\*\\*)?=(?![=~>])` +
      `|\\|[^|\\n]*${word}[^|\\n]*\\|` +
      (def === -1 ? "" : `|^def [^\\n( ]+(?:\\([^)\\n]*| [^\\n=]*)${word}`),
    "u",
  ).test(scope);
};

/** Whether the `<<` or `/` at `at`, right before a word, is the operator.
 * Ruby: always after a value it touches (`list<<item`, `a.b<<ITEM`); after a
 * space only when the word before it is a local (`puts <<EOS`). Then the answer
 * is that word. */
const shiftAt = (text: string, at: number): boolean | string => {
  const before = text.slice(Math.max(0, text.lastIndexOf("\n", at) + 1), at);
  if (/(?:[\p{L}\p{N}_][?!]?|["'`)\]}])$/u.test(before)) {
    return !BEFORE_VALUE.test(before) && !PERCENT.test(before);
  }
  const code = before.trimEnd();
  if (code === before) return false;
  if (ALWAYS_VALUE.test(code)) return true;
  if (BEFORE_VALUE.test(code)) return false;
  return BARE_NAME.exec(code)?.[0] ?? false;
};

const HEREDOC_LIKE = /<<(?=[~-]?["'`\p{L}\p{N}_])/gu;
/** A `/` after a space and right before a word: `puts /a/` and `w /2`. Not
 * where `%` in its place would open a literal (`w /x`, `w /(a)`). */
const REGEX_LIKE =
  /(?<=[\p{L}\p{N}_][ \t]+)\/(?=[\p{L}\p{N}_])(?![wWiIqQrsx](?![\p{L}\p{N}_]))/gu;
/** `def !=(o)` is read as an endless method named `!`, and `a.!=(b)` as an
 * assignment to `a.!`. */
const NOT_EQUAL = /(\bdef[ \t]+|\.)!=/g;

const spelled = (
  text: string,
  isShift: (at: number) => boolean,
): string => {
  let out = text;
  if (out.includes("<<")) {
    out = out.replace(
      HEREDOC_LIKE,
      (op, at: number) => isShift(at) ? ">>" : op,
    );
  }
  if (out.includes("/")) {
    out = out.replace(REGEX_LIKE, (op, at: number) => isShift(at) ? "%" : op);
  }
  return out.includes("!=") ? out.replace(NOT_EQUAL, "$1!~") : out;
};

/** `isLocal` of the last characters before `at`. */
const looksLocal = (text: string, at: number, name: string): boolean =>
  isLocal(text.slice(Math.max(0, at - LOOK_BACK), at), name);

/** `text` as the grammar must see it, each character in its place: `>>` for a
 * `<<` it would take for a heredoc, `%` for a `/` it would take for a regex,
 * `!~` for the `!=` of a `def` or after a dot. Each stands for an operator of the same kind, and the tree still holds
 * the text as written (`parseWith`): read an operator by its `text`, not by
 * its `type`. In a string or comment the change has no effect.
 *
 * Here `name <<item` is judged from the words above it. `parseWith` asks the
 * tree. */
export const asGrammarReads = (text: string): string =>
  spelled(text, (at) => {
    const shift = shiftAt(text, at);
    return typeof shift === "string" ? looksLocal(text, at, shift) : shift;
  });

/** A name that may be bound here: what follows it can follow a parameter, a
 * `for` variable or the left of an assignment. */
const MAY_BIND =
  /(?<![.@$\p{L}\p{N}_])[\p{Ll}_][\p{L}\p{N}_]*(?=[ \t]*(?:[,)\]}|{;:#\r\n]|[-+*\/%&^<>|]{0,2}=|(?:do|in|then)\b|$))/gu;
/** The name of a heredoc, quoted or not. */
const HEREDOC_ID = /^<<[~-]?(?:(["'`])(.*?)\1|([\p{L}\p{N}_]+))/u;
const MAX_ID = 200;

/** A `<<` or `/` that is the operator only if the `name` before it is a
 * local. */
type Unsure = { at: number; name: string; end: number };

/** Each `name <<item` and `name /2` of `text` whose `name` may be a local
 * there. */
const unsureOf = (text: string): Unsure[] => {
  const out: Unsure[] = [];
  let bound: Map<string, number> | undefined;
  const places = [HEREDOC_LIKE, REGEX_LIKE].flatMap((like) =>
    [...text.matchAll(like)].map((match) => match.index)
  );
  for (const at of places.sort((a, b) => a - b)) {
    const name = shiftAt(text, at);
    if (typeof name !== "string") continue;
    if (!bound) {
      bound = new Map();
      for (const match of text.matchAll(MAY_BIND)) {
        if (!bound.has(match[0])) bound.set(match[0], match.index);
      }
    }
    let end = at;
    while (text[end - 1] === " " || text[end - 1] === "\t") end--;
    if ((bound.get(name) ?? Infinity) < end - name.length) {
      out.push({ at, name, end });
    }
  }
  return out;
};

const HARD_SCOPES = new Set([
  "program",
  "method",
  "singleton_method",
  "class",
  "module",
  "singleton_class",
]);
const SOFT_SCOPES = new Set(["do_block", "block", "lambda"]);
/** Nodes that bind each identifier right under them. */
const BINDS_ALL = new Set([
  "method_parameters",
  "block_parameters",
  "lambda_parameters",
  "destructured_parameter",
  "left_assignment_list",
  "destructured_left_assignment",
  "rest_assignment",
  "exception_variable",
  "array_pattern",
  "find_pattern",
]);
/** Nodes that bind the identifier in one field. */
const BINDS_FIELD: Record<string, string> = {
  optional_parameter: "name",
  keyword_parameter: "name",
  splat_parameter: "name",
  hash_splat_parameter: "name",
  block_parameter: "name",
  assignment: "left",
  operator_assignment: "left",
  for: "pattern",
  in_clause: "pattern",
  match_pattern: "pattern",
  as_pattern: "name",
};

type Scope = { names: Set<string>; outer: Scope | null };

/** For each of `unsure` that is code in `tree`, whether its name is a local
 * there, as Ruby has it: bound above it in the same `def`, `class` or file, or
 * in a block around it. Undefined when an error hides what is around it. */
const settle = (
  tree: Tree,
  unsure: Unsure[],
): Map<number, boolean | undefined> => {
  const out = new Map<number, boolean | undefined>();
  const byEnd = new Map(unsure.map((u) => [u.end, u]));
  const ends = unsure.map((u) => u.end);
  const last = ends[ends.length - 1];
  const holdsOne = (node: Node): boolean => {
    let low = 0;
    let high = ends.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (ends[middle] > node.startIndex) high = middle;
      else low = middle + 1;
    }
    return low < ends.length && ends[low] <= node.endIndex;
  };
  type Step = { node: Node; scope: Scope; broken: boolean };
  const stack: Step[] = [{
    node: tree.rootNode,
    scope: { names: new Set(), outer: null },
    broken: false,
  }];
  for (let step = stack.pop(); step; step = stack.pop()) {
    const { node } = step;
    let { scope, broken } = step;
    if (node.startIndex >= last) continue;
    const { type } = node;
    if (type === "identifier") {
      const one = byEnd.get(node.endIndex);
      if (!one || node.text !== one.name) continue;
      let found = false;
      for (let s: Scope | null = scope; s && !found; s = s.outer) {
        found = s.names.has(one.name);
      }
      out.set(one.at, broken ? undefined : found);
      continue;
    }
    if (type === "ERROR") broken = true;
    const hard = HARD_SCOPES.has(type);
    if (hard || SOFT_SCOPES.has(type)) {
      if (!holdsOne(node)) continue;
      scope = { names: new Set(), outer: hard ? null : scope };
    }
    const children = childrenOf(node);
    if (BINDS_ALL.has(type)) {
      for (const c of children) {
        if (c.type === "identifier") scope.names.add(c.text);
      }
    } else if (BINDS_FIELD[type]) {
      const bound = node.childForFieldName(BINDS_FIELD[type]);
      if (bound?.type === "identifier") scope.names.add(bound.text);
    } else if (type === "keyword_pattern" && children.length === 1) {
      scope.names.add(children[0].text);
    }
    for (let i = children.length - 1; i >= 0; i--) {
      stack.push({ node: children[i], scope, broken });
    }
  }
  return out;
};

/** Parses of one text before `name <<item` is left as it was last read. */
const MAX_PARSES = 4;

/** The line of `text` around `at`. */
const lineAt = (text: string, at: number): string => {
  const end = text.indexOf("\n", at);
  return text.slice(
    text.lastIndexOf("\n", at) + 1,
    end === -1 ? text.length : end,
  ).trim();
};

/** Parses `text` as `asGrammarReads` spells it, into a tree of `text`. Whether
 * `name` in `name <<item` is a local is read from the tree: the text is parsed
 * with a guess, and again when the tree shows the guess was wrong. Null when
 * the parser gives up.
 *
 * `appends` holds the lines where it was the operator. They are added here, and
 * a part of the text parsed later, without the `def` above it, goes by them. */
export const parseWith = <T extends Tree | null>(
  parser: {
    parse(input: string | ((index: number) => string)): T;
  },
  text: string,
  appends: Set<string> = new Set(),
): T => {
  const parse = (read: string): T => {
    if (read === text) return parser.parse(text);
    // The tree keeps this function to answer `node.text`.
    let source = read;
    try {
      return parser.parse((index) => source.slice(index));
    } finally {
      source = text;
    }
  };
  const known = (at: number) =>
    appends.size > 0 &&
    appends.has(lineAt(text, at));
  const unsure = /<<| \/|\t\//.test(text)
    ? unsureOf(text).filter(({ at }) => !known(at))
    : [];
  const names = new Map(unsure.map(({ at, name }) => [at, name]));
  const shifts = new Map<number, boolean>();
  if (unsure.length > 0) {
    // A heredoc with no end would hide the rest of the file from the tree.
    const lines = new Set(text.split("\n").map((line) => line.trim()));
    for (const { at } of unsure) {
      if (text[at] === "/") {
        // `puts /a/` ends on its line.
        const end = text.indexOf("\n", at);
        const slash = text.indexOf("/", at + 1);
        shifts.set(at, slash === -1 || (end !== -1 && slash > end));
        continue;
      }
      const id = HEREDOC_ID.exec(text.slice(at, at + MAX_ID));
      shifts.set(at, !lines.has(id?.[2] ?? id?.[3] ?? ""));
    }
  }
  const read = () =>
    spelled(text, (at) => {
      const shift = shiftAt(text, at);
      return typeof shift === "string" ? shifts.get(at) ?? known(at) : shift;
    });
  let tree = parse(read());
  if (unsure.length === 0) return tree;
  for (let parses = 1; tree && parses < MAX_PARSES; parses++) {
    let changed = false;
    for (const [at, local] of settle(tree, unsure)) {
      const shift = local ?? looksLocal(text, at, names.get(at)!);
      if (shifts.get(at) === shift) continue;
      shifts.set(at, shift);
      changed = true;
    }
    if (!changed) break;
    tree.delete();
    tree = parse(read());
  }
  for (const [at, shift] of shifts) {
    if (shift) appends.add(lineAt(text, at));
  }
  return tree;
};
