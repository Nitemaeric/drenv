// Repair of half-typed Ruby for `Ruby.parseRepaired`. See "Parse repair" in
// ARCHITECTURE.md.
import { asGrammarReads } from "./grammar-gaps.ts";
import type { Node, Tree } from "./ruby.ts";
import { walk } from "./walk.ts";

/** What `parseRepaired` changed in the text it parsed. `blank`: `token` is
 * real text from `start` to `end` that the tree holds as spaces. `insert`:
 * `token` was added after the last character of line `end.line`, and `start`
 * to `end` is the code on that line. Positions are in the real text. */
export type Repair = {
  kind: "blank" | "insert";
  token: string;
  start: { line: number; character: number };
  end: { line: number; character: number };
};

/** A dangling `.`, `&.` or `::` that may be blanked. `tie`: the next word is
 * `else` / `when` and the like, so the repair is kept when it is no worse. */
export type Dangling = {
  line: number;
  character: number;
  token: string;
  tie: boolean;
};

/** Lines `first..last` that hold whole statements between structural lines. */
export type Segment = { first: number; last: number };

/** The segments of a file and where each structural header line starts. */
export type Skeleton = {
  segments: Segment[];
  headers: { line: number; character: number }[];
  /** Header lines that are whole only with this fix. Its positions count
   * from `character`, where the line's code starts. */
  mended: { line: number; character: number; fix: Fix }[];
  /** Text after the `end` of a structural line: nothing belongs there. */
  trailing: { line: number; start: number; end: number }[];
};

const NOTHING: Skeleton = {
  segments: [],
  headers: [],
  mended: [],
  trailing: [],
};

/** A segment's lines as they should be parsed, and what was changed. Lines
 * in `repairs` count from the segment's first line. */
export type Fix = { lines: string[]; repairs: Repair[] };

/** Parses or returns null when the budget is spent. The caller frees. */
export type BudgetParse = (text: string) => Tree | null;

/** Each `end` with nothing left to close, with what tree-sitter takes for its
 * arguments (`end of it`). */
const looseEnds = (root: Node): Node[] =>
  (root.namedChildren as Node[]).filter((child) => {
    const name = child.type === "call" && !child.childForFieldName("receiver")
      ? child.childForFieldName("method")
      : child;
    return name?.type === "identifier" && name.text === "end";
  });

/** Characters under ERROR nodes, plus one per ERROR and per missing node. An
 * `end` with nothing left to close is not an ERROR: tree-sitter reads it as
 * an identifier at the top level. It counts too. */
export const errorWeight = (tree: Tree, root = tree.rootNode): number => {
  let weight = 0;
  walk(root, (node) => {
    if (node.isMissing) {
      weight++;
      return false;
    }
    if (node.type === "ERROR") {
      weight += node.endIndex - node.startIndex + 1;
      return false;
    }
    return node.hasError;
  }, true);
  return weight + looseEnds(root).length;
};

/** A space before `::` is Ruby (`class A < (B) ::C`, `module (B) ::C`), and
 * tree-sitter reads it with a missing `;` after the `)` or with the left
 * constant in an ERROR. The index knows both shapes (`joinSpaced` in
 * resolve.ts), so they are not something to repair. */
const tolerated = (node: Node): boolean => {
  if (node.isMissing) return node.type === ";";
  if (node.type !== "ERROR" || node.namedChildCount !== 1) return false;
  const next = node.nextSibling;
  return !!next && next.startPosition.row === node.endPosition.row &&
    next.text.startsWith("::") &&
    /^[\s()A-Za-z0-9_:]+$/.test(node.text);
};

/** True when an error in this tree reaches past its own line: an ERROR over
 * several lines or over a `class` / `module` / `def` / `end`, a missing
 * `end`, or an `end` left over at the top level. Such a tree has lost the
 * structure around the error. Any other error stays where it is. */
export const collapsed = (tree: Tree): boolean => {
  const root = tree.rootNode;
  if (looseEnds(root).length > 0) return true;
  let found = false;
  walk(root, (node) => {
    if (found) return false;
    if (node.isMissing) {
      found = node.type === "end";
      return false;
    }
    if (node.type === "ERROR") {
      found = node.endPosition.row > node.startPosition.row ||
        node.children.some((child) =>
          /^(?:class|module|def|end)$/.test(child!.type)
        );
      return false;
    }
    return node.hasError;
  }, true);
  return found;
};

/** True when an ERROR in this tree holds the `class`, `module` or `def` of a
 * definition, which is lost with it. */
export const brokenHeader = (tree: Tree): boolean => {
  let found = false;
  walk(tree.rootNode, (node) => {
    if (found) return false;
    if (node.type === "ERROR") {
      found = node.children.some((child) =>
        /^(?:class|module|def)$/.test(child!.type)
      );
    }
    return node.hasError;
  }, true);
  return found;
};

/** `errorWeight` without what is `tolerated`. */
const repairWeight = (tree: Tree, root = tree.rootNode): number => {
  let weight = errorWeight(tree, root);
  if (weight === 0) return 0;
  walk(root, (node) => {
    if (tolerated(node)) {
      weight -= node.isMissing ? 1 : node.endIndex - node.startIndex + 1;
      return false;
    }
    return node.hasError && node.type !== "ERROR";
  }, true);
  return weight;
};

const HEADER = /^(?:class|module|def)\b/;
const ENDS = /^end\b/;
const CONTINUES = /^(?:rescue|ensure|else)\b/;
const HEADER_NODES = new Set([
  "class",
  "module",
  "method",
  "singleton_method",
  "singleton_class",
]);
/** Tokens cut from the end of a header line that is not whole. */
const MAX_CUTS = 8;
const HEREDOC = /<<([~-]?)(["'`]?)([A-Za-z_]\w*)\2/g;

/** A copy of `value` that shares no text with it. A line cut from a file's text
 * is a view of the whole text to the engine, so one line kept is the file
 * kept: what outlives a parse is stored as a copy. */
export const detached = <T>(value: T): T => JSON.parse(JSON.stringify(value));

/** Length of the line without its `\r`. */
const codeLength = (line: string): number =>
  line.endsWith("\r") ? line.length - 1 : line.length;

type Open = {
  line: number;
  indent: string;
  header: boolean;
  parent: Open | null;
  end?: number;
  continued?: boolean;
  /** Not a whole header by itself, and not one that could be mended. */
  invalid?: boolean;
  structural?: boolean;
};

/** The code of each line, without its indentation. */
type Code = {
  /** Null for a line that carries no structure: blank, comment, heredoc body,
   * `=begin` block, and everything from `__END__` (line `stop`). */
  code: (string | null)[];
  indents: string[];
  /** 1 for each line of a heredoc body. */
  body: Uint8Array;
  stop: number;
};

const codeOf = (lines: string[]): Code => {
  const code: (string | null)[] = new Array(lines.length).fill(null);
  const indents: string[] = new Array(lines.length).fill("");
  let stop = lines.length;
  const unterminated = new Set<string>();
  const body = new Uint8Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("__END__") && line.trim() === "__END__") {
      stop = i;
      break;
    }
    if (line.startsWith("=begin")) {
      let j = i + 1;
      while (j < lines.length && !lines[j].startsWith("=end")) j++;
      i = j;
      continue;
    }
    const indent = line.match(/^[ \t]*/)![0];
    const rest = line.slice(indent.length).trimEnd();
    if (rest === "" || rest.startsWith("#")) continue;
    code[i] = rest;
    indents[i] = indent;
    if (!rest.includes("<<")) continue;
    // Heredoc bodies, when every terminator is found.
    let j = i + 1;
    for (const match of asGrammarReads(rest).matchAll(HEREDOC)) {
      const [, dash, , id] = match;
      const before = rest[match.index - 1];
      if (
        dash === "" &&
        (!/^[A-Z_]/.test(id) || (before !== undefined && /[)\]]/.test(before)))
      ) continue;
      const key = dash === "" ? id : `~${id}`;
      if (unterminated.has(key)) break;
      let k = j;
      while (
        k < lines.length &&
        (dash === "" ? lines[k].replace(/\r$/, "") : lines[k].trim()) !== id
      ) k++;
      if (k === lines.length) {
        unterminated.add(key);
        break;
      }
      j = k + 1;
    }
    for (let k = i + 1; k < j; k++) body[k] = 1;
    i = j - 1;
  }
  return { code, indents, body, stop };
};

/** Splits a file by its indentation. A `class` / `module` / `def` line whose
 * `end` sits at the same indentation, with only deeper lines between, is
 * structural when everything around it is too. The lines between structural
 * lines are the segments: each is a run of whole statements when the file is
 * indented the usual way, so it can be parsed and repaired on its own. */
export const segmentsOf = (
  lines: string[],
  parse: BudgetParse,
  /** Header lines already checked, by their text: whole, not a header, or
   * how to make it whole. Filled here. */
  checked: Map<string, boolean | Fix> = new Map(),
  /** True when this position is inside a string or heredoc of the plain
   * tree. A line of a multi-line string does not end a `class`. */
  inText: (line: number, character: number) => boolean = () => false,
): Skeleton => {
  const { code, indents, body, stop } = codeOf(lines);

  const headers: Open[] = [];
  const stack: Open[] = [];
  const trailing: Skeleton["trailing"] = [];
  for (let i = 0; i < stop; i++) {
    const text = code[i];
    if (text === null) continue;
    const indent = indents[i];
    const deeper = (than: Open) =>
      indent.length > than.indent.length && indent.startsWith(than.indent);
    // The header at this line's indentation, which an `end` here closes,
    // and whether any header would be cut short otherwise.
    let hit: Open | undefined;
    let cuts = false;
    for (let j = stack.length - 1; j >= 0 && !deeper(stack[j]); j--) {
      if (!stack[j].header) continue;
      cuts = true;
      if (stack[j].indent === indent) hit = stack[j];
    }
    let taken = false;
    if (hit && ENDS.test(text)) {
      hit.end = i;
      const junk = text.slice(3);
      if (junk.trim() !== "" && !junk.trimStart().startsWith("#")) {
        trailing.push({
          line: i,
          start: indent.length + 3 + (junk.length - junk.trimStart().length),
          end: indent.length + text.length,
        });
      }
      while (stack.pop() !== hit);
      taken = true;
    } else if (hit && CONTINUES.test(text)) {
      // `rescue` at the `def`'s own indentation: the body is not a run of
      // whole statements, so the method stays one piece.
      hit.continued = true;
      while (stack[stack.length - 1] !== hit) stack.pop();
      taken = true;
    } else if (cuts && inText(i, indent.length)) {
      taken = true;
    } else {
      while (stack.length > 0 && !deeper(stack[stack.length - 1])) stack.pop();
    }
    if (taken) continue;
    const open: Open = {
      line: i,
      indent,
      header: HEADER.test(text),
      parent: stack[stack.length - 1] ?? null,
    };
    stack.push(open);
    if (open.header) headers.push(open);
  }

  const validHeader = (node: Node | null, row: number): boolean =>
    !!node && HEADER_NODES.has(node.type) &&
    (!node.hasError || repairWeight(node.tree, node) === 0) &&
    node.startPosition.row === row && node.endPosition.row === row + 1;
  /** True when the line and an `end` are one whole header. Undefined when
   * the budget is spent. */
  const wholeAlone = (text: string): boolean | undefined => {
    const tree = parse(`${text}\nend\n`);
    if (!tree) return undefined;
    try {
      const root = tree.rootNode;
      return root.namedChildCount === 1 && validHeader(root.namedChild(0), 0);
    } finally {
      tree.delete();
    }
  };
  /** `class Foo <` is no header, but `class Foo` is. The end of the line is
   * cut back, one token at a time, until the rest is a whole header: the
   * line stays structural and so does everything under it. */
  const mend = (text: string): false | Fix | undefined => {
    const tokens = [...text.matchAll(/[\p{L}\p{N}_?!]+|[^\s\p{L}\p{N}_]/gu)];
    const least = Math.max(2, tokens.length - MAX_CUTS);
    for (let k = tokens.length - 1; k >= least; k--) {
      const cut = tokens[k].index;
      const whole = wholeAlone(text.slice(0, cut).trimEnd());
      if (whole === undefined) return undefined;
      if (!whole) continue;
      return {
        lines: [text.slice(0, cut) + " ".repeat(text.length - cut)],
        repairs: [{
          kind: "blank",
          token: text.slice(cut),
          start: { line: 0, character: cut },
          end: { line: 0, character: text.length },
        }],
      };
    }
    return false;
  };

  // A header must be whole by itself: `def hit(n,` is not. A header under
  // one that is not structural is not looked at, so this goes level by level.
  for (;;) {
    // Parents come first in `headers`.
    for (const h of headers) {
      h.structural = h.end !== undefined && !h.continued && !h.invalid &&
        (h.parent === null || h.parent.structural === true);
    }
    const unknown: Open[] = [];
    let settled = true;
    for (const h of headers) {
      if (!h.structural || h.invalid !== undefined) continue;
      settled = false;
      const known = checked.get(code[h.line]!);
      if (known === undefined) unknown.push(h);
      else h.invalid = known === false;
    }
    if (settled) break;
    if (unknown.length === 0) continue;
    const batch = parse(unknown.map((h) => `${code[h.line]}\nend\n`).join(""));
    if (!batch) return NOTHING;
    const unsure: Open[] = [];
    try {
      const byRow = new Map<number, Node>();
      const root = batch.rootNode;
      for (const child of root.namedChildren as Node[]) {
        byRow.set(child.startPosition.row, child);
      }
      unknown.forEach((h, i) => {
        if (validHeader(byRow.get(2 * i) ?? null, 2 * i)) {
          checked.set(detached(code[h.line]!), true);
          h.invalid = false;
        } else unsure.push(h);
      });
    } finally {
      batch.delete();
    }
    // One broken header can swallow the ones after it in the batch.
    for (const h of unsure) {
      const text = code[h.line]!;
      let known = checked.get(text);
      if (known === undefined) {
        known = wholeAlone(text) || mend(text);
        if (known === undefined) return NOTHING;
        checked.set(detached(text), detached(known));
      }
      h.invalid = known === false;
    }
  }
  const mended: Skeleton["mended"] = [];
  for (const h of headers) {
    const known = h.structural ? checked.get(code[h.line]!) : undefined;
    if (typeof known === "object") {
      mended.push({ line: h.line, character: h.indent.length, fix: known });
    }
  }

  const structural = new Uint8Array(lines.length);
  for (const h of headers) {
    if (!h.structural) continue;
    structural[h.line] = 1;
    structural[h.end!] = 1;
  }
  const segments: Segment[] = [];
  let first = -1;
  let last = -1;
  for (let i = 0; i <= stop; i++) {
    if (i < stop && !structural[i]) {
      // Blank and comment lines are in a segment only between its code. A
      // heredoc body is part of it.
      if (code[i] !== null || (body[i] && first !== -1)) {
        if (first === -1) first = i;
        last = i;
      }
      continue;
    }
    if (first !== -1) segments.push({ first, last });
    first = -1;
  }
  const starts = headers.filter((h) => h.structural).map((h) => ({
    line: h.line,
    character: h.indent.length,
  }));
  return {
    segments,
    headers: starts,
    mended,
    trailing: trailing.filter((t) => structural[t.line]),
  };
};

/** True when a structural header line is not the start of a `class` /
 * `module` / `def` node in this tree: an error on another line took it. */
export const lostHeader = (
  tree: Tree,
  headers: { line: number; character: number }[],
  /** In a tree with no errors, a header line inside a string or heredoc is
   * text. In one with errors, an open quote took it. */
  textIsText: boolean,
): boolean => {
  const root = tree.rootNode;
  for (const { line, character } of headers) {
    const word = root.descendantForPosition({ row: line, column: character });
    if (
      textIsText && word &&
      /^(?:string|heredoc)_content$|^comment$/.test(word.type)
    ) {
      continue;
    }
    const owner = word?.parent;
    if (
      !owner || !HEADER_NODES.has(owner.type) ||
      owner.startPosition.row !== line ||
      owner.startPosition.column !== character
    ) return true;
  }
  return false;
};

const CLOSER: Record<string, string> = {
  ")": ")",
  "]": "]",
  "}": "}",
  end: ";end",
};
const PAIR: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const OPENS_BLOCK =
  /^(?:if|unless|while|until|case|begin|def|class|module|for|do)\b/;
const OPENS_BLOCK_LATER =
  /(?:=\s*(?:if|unless|while|until|case|begin)\b|\bdo(?:\s*\|[^|]*\|?)?\s*$)/;

/** Closers for the brackets and blocks this text opens and does not close.
 * A guess from the words: the parse that follows decides. */
const unclosed = (text: string): string => {
  const stack: string[] = [];
  for (const ch of text) {
    if (PAIR[ch]) stack.push(PAIR[ch]);
    else if (ch === stack[stack.length - 1]) stack.pop();
  }
  let blocks = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (/^end\b/.test(line)) blocks--;
    else if (/\bend$/.test(line)) continue;
    else if (OPENS_BLOCK.test(line) || OPENS_BLOCK_LATER.test(line)) blocks++;
  }
  return stack.reverse().join("") + CLOSER.end.repeat(Math.max(0, blocks));
};

/** ERROR and missing nodes, outermost only, and each `end` left over at the
 * top level. */
const problemsOf = (tree: Tree): Node[] => {
  const out: Node[] = [];
  const root = tree.rootNode;
  if (root.type === "ERROR") return [root];
  const loose = new Set(looseEnds(root).map((node) => node.id));
  walk(root, (node) => {
    if (loose.has(node.id)) out.push(node);
    else if (node.isMissing || node.type === "ERROR") {
      if (!tolerated(node)) out.push(node);
      return false;
    }
    return node.hasError || node.id === root.id;
  }, true);
  return out;
};

/** The `<<~ID` of each heredoc whose terminator never comes. That is not an
 * ERROR to tree-sitter, but in the file the body would run on past the
 * segment and swallow the rest. */
const openHeredocs = (tree: Tree): Node[] => {
  const beginnings: Node[] = [];
  const closed = new Set<number>();
  let bodies = 0;
  walk(tree.rootNode, (node) => {
    if (node.type === "heredoc_beginning") beginnings.push(node);
    else if (node.type === "heredoc_body") {
      const end = node.lastChild;
      if (end?.type === "heredoc_end" && end.endIndex > end.startIndex) {
        closed.add(bodies);
      }
      bodies++;
      return false;
    }
  }, true);
  return beginnings.filter((_, i) => !closed.has(i));
};

/** The closer a missing node stands for. In `%w[a` tree-sitter names `)`
 * whatever the literal opened with. */
const closerFor = (missing: Node): string | undefined => {
  const open = missing.parent?.firstChild;
  if (open && open !== missing && open.text.startsWith("%")) {
    const last = open.text[open.text.length - 1];
    return PAIR[last] ?? last;
  }
  return CLOSER[missing.type];
};

/** Rows an ERROR is about: those of its loose tokens and inner ERRORs, or
 * every row when it has none. Whole expressions inside it are kept. */
const looseRows = (error: Node): number[] => {
  const rows = new Set<number>();
  for (const child of error.children as Node[]) {
    if (child.childCount > 0 && child.type !== "ERROR") continue;
    for (let r = child.startPosition.row; r <= child.endPosition.row; r++) {
      rows.add(r);
    }
  }
  if (rows.size === 0) {
    for (let r = error.startPosition.row; r <= error.endPosition.row; r++) {
      rows.add(r);
    }
  }
  return [...rows];
};

const MAX_ROUNDS = 6;
const MAX_APPENDED = 12;
/** A segment no longer than this is blanked whole when nothing else works. */
export const MAX_BLANKED_LINES = 200;

class OutOfBudget extends Error {}

/** Repairs one segment so it parses by itself: null when it already does or
 * cannot be helped, undefined when the budget ran out. `whole` is the tree
 * of exactly this text when the caller has it; it is not freed here.
 *
 * First the dangling dots, each kept when the segment gets better. Then what
 * tree-sitter's own recovery reports, which is local once the segment stands
 * alone: a missing closer is added at the end of its line (which moves no
 * real character), the token before any other missing node is blanked, an
 * ERROR that opens a bracket or a block gets its closer, and any other ERROR
 * is blanked. Last, the lines the errors are on are blanked, then the whole
 * segment. */
export const repairSegment = (
  original: string[],
  dangling: Dangling[],
  parse: BudgetParse,
  whole?: Tree,
): Fix | null | undefined => {
  let lines = original.slice();
  let appended: string[] = new Array(lines.length).fill("");
  let repairs: Repair[] = [];
  const noAppend = new Set<number>();

  const text = (): string =>
    lines.map((line, row) => {
      if (!appended[row]) return line;
      const at = codeLength(line);
      return line.slice(0, at) + appended[row] + line.slice(at);
    }).join("\n");

  /** Runs `use` on the tree of the current text and frees it. */
  const withTree = <T>(use: (tree: Tree) => T): T => {
    if (whole && repairs.length === 0 && appended.every((a) => !a)) {
      return use(whole);
    }
    const tree = parse(text());
    if (!tree) throw new OutOfBudget();
    try {
      return use(tree);
    } finally {
      tree.delete();
    }
  };

  const heredocs = original.some((line) => line.includes("<<"));
  const weigh = (tree: Tree): number =>
    repairWeight(tree) + (heredocs ? openHeredocs(tree).length : 0);

  /** Blanks real text from one position to another, and records it. */
  const blank = (
    startRow: number,
    startColumn: number,
    endRow: number,
    endColumn: number,
  ): boolean => {
    let token = "";
    let start: Repair["start"] | undefined;
    let end: Repair["end"] | undefined;
    for (let row = startRow; row <= endRow && row < lines.length; row++) {
      const line = lines[row];
      const from = row === startRow ? startColumn : 0;
      const to = Math.min(
        row === endRow ? endColumn : codeLength(line),
        codeLength(line),
      );
      if (to <= from) continue;
      const piece = line.slice(from, to);
      if (piece.trim() === "") continue;
      lines[row] = line.slice(0, from) + piece.replace(/[^\r\n]/g, " ") +
        line.slice(to);
      const lead = piece.length - piece.trimStart().length;
      start ??= { line: row, character: from + lead };
      end = { line: row, character: from + piece.trimEnd().length };
      token += (token ? "\n" : "") + piece.trim();
    }
    if (!start || !end) return false;
    repairs.push({ kind: "blank", token, start, end });
    return true;
  };

  const append = (row: number, closers: string): boolean => {
    if (
      noAppend.has(row) || appended[row].length + closers.length > MAX_APPENDED
    ) return false;
    appended[row] += closers;
    return true;
  };

  /** The last row at or before `row` with code on it. */
  const codeRow = (row: number): number => {
    let r = Math.min(row, lines.length - 1);
    while (r > 0 && lines[r].trim() === "") r--;
    return r;
  };

  /** One round of fixes from this tree. False when nothing could change. */
  const fixFrom = (tree: Tree): boolean => {
    let changed = false;
    const root = tree.rootNode;
    if (heredocs) {
      for (const node of openHeredocs(tree)) {
        const from = node.startPosition;
        const to = node.endPosition;
        if (blank(from.row, from.column, to.row, to.column)) changed = true;
      }
    }
    for (const node of problemsOf(tree)) {
      const { row, column } = node.startPosition;
      if (row >= lines.length) continue;
      if (node.isMissing) {
        const closer = closerFor(node);
        if (closer) {
          if (append(codeRow(row), closer)) changed = true;
          continue;
        }
        // The token before it: the `.` of `k.`, the `+` of `1 +`.
        let r = row;
        let c = Math.min(column, codeLength(lines[r]));
        for (;;) {
          const before = lines[r].slice(0, c).trimEnd();
          if (before !== "") {
            c = before.length - 1;
            break;
          }
          if (r === 0) {
            r = -1;
            break;
          }
          r--;
          c = codeLength(lines[r]);
        }
        if (r < 0) continue;
        const leaf = root.descendantForPosition({ row: r, column: c });
        if (!leaf || leaf.isMissing) continue;
        const from = leaf.startPosition;
        const to = leaf.endPosition;
        if (blank(from.row, from.column, to.row, to.column)) changed = true;
        continue;
      }
      // In what was added: take it back and do not add there again.
      if (column >= codeLength(lines[row]) && appended[row]) {
        appended[row] = "";
        noAppend.add(row);
        changed = true;
        continue;
      }
      const lastRow = codeRow(node.endPosition.row);
      if (node.type === "ERROR" && !appended[lastRow]) {
        const closers = unclosed(node.text);
        if (closers && append(lastRow, closers)) {
          changed = true;
          continue;
        }
      }
      // The whole segment in one ERROR is left to the steps after this.
      if (node === root) continue;
      const to = node.endPosition;
      if (blank(row, column, to.row, to.column)) changed = true;
    }
    return changed;
  };

  const finish = (): Fix | null => {
    const out = lines.slice();
    for (let row = 0; row < out.length; row++) {
      if (!appended[row]) continue;
      const line = out[row];
      const at = codeLength(line);
      out[row] = line.slice(0, at) + appended[row] + line.slice(at);
      const real = original[row];
      const lead = real.length - real.trimStart().length;
      repairs.push({
        kind: "insert",
        token: appended[row].replace(/;?(end|.)/g, "$1 ").trim(),
        start: { line: row, character: Math.min(lead, codeLength(real)) },
        end: { line: row, character: real.trimEnd().length },
      });
    }
    if (repairs.length === 0) return null;
    repairs.sort((a, b) =>
      a.start.line - b.start.line || a.start.character - b.start.character
    );
    return { lines: out, repairs };
  };

  const run = (): Fix | null => {
    // Dangling dots: all together, then one at a time. Two each hide the
    // other's repair.
    if (dangling.length > 0) {
      let weight = withTree(weigh);
      const attempt = (group: Dangling[]): boolean => {
        const kept = { lines: lines.slice(), repairs: repairs.slice() };
        for (const { line, character, token } of group) {
          blank(line, character, line, character + token.length);
        }
        const repaired = withTree(weigh);
        if (
          repaired < weight ||
          (repaired === weight && group.every((d) => d.tie))
        ) {
          weight = repaired;
          return true;
        }
        lines = kept.lines;
        repairs = kept.repairs;
        return false;
      };
      if (!attempt(dangling) && dangling.length > 1) {
        try {
          for (const one of dangling) attempt([one]);
        } catch (error) {
          if (!(error instanceof OutOfBudget)) throw error;
        }
      }
      if (weight === 0) return finish();
    }
    const afterDots = { lines: lines.slice(), repairs: repairs.slice() };
    const restart = () => {
      lines = afterDots.lines.slice();
      repairs = afterDots.repairs.slice();
      appended = appended.map(() => "");
    };

    try {
      for (let round = 0; round <= MAX_ROUNDS; round++) {
        const state = withTree((tree) =>
          weigh(tree) === 0
            ? "clean"
            : round < MAX_ROUNDS && fixFrom(tree)
            ? "changed"
            : "stuck"
        );
        if (state === "clean") return finish();
        if (state === "stuck") break;
      }

      // The lines the errors are on.
      restart();
      const rows = withTree((tree) => {
        const hit = new Set<number>();
        for (const node of problemsOf(tree)) {
          if (node.type === "ERROR") {
            for (const row of looseRows(node)) hit.add(row);
          } else hit.add(codeRow(node.startPosition.row));
        }
        if (heredocs) {
          for (const node of openHeredocs(tree)) {
            hit.add(node.startPosition.row);
          }
        }
        return [...hit];
      });
      for (const row of rows) {
        if (row < lines.length) blank(row, 0, row, codeLength(lines[row]));
      }
      if (withTree(weigh) === 0) return finish();
    } catch (error) {
      if (!(error instanceof OutOfBudget)) throw error;
    }

    restart();
    if (lines.length > MAX_BLANKED_LINES) return finish();
    blank(0, 0, lines.length - 1, codeLength(lines[lines.length - 1]));
    return finish();
  };

  try {
    return run();
  } catch (error) {
    if (error instanceof OutOfBudget) return undefined;
    throw error;
  }
};

/** Where the quote that opens at `from` ends on this line, or the line's
 * length when it does not. `closers`: what ends it and the `#{` in it that is
 * open there. Empty for a string that is only text so far: Ruby lets it go on
 * on the next line. */
const readQuote = (
  code: string,
  from: number,
): { end: number; closers: string } => {
  const quote = code[from];
  const open = { end: code.length, closers: "" };
  for (let i = from + 1; i < code.length; i++) {
    if (code[i] === "\\") i++;
    else if (code[i] === quote) return { end: i, closers: "" };
    else if (quote !== "'" && code[i] === "#" && code[i + 1] === "{") {
      const inner = ["}"];
      for (i += 2; i < code.length; i++) {
        const ch = code[i];
        if (PAIR[ch]) inner.push(PAIR[ch]);
        else if (ch === inner.at(-1)) {
          inner.pop();
          if (inner.length === 0) break;
        } else if (/["'`]/.test(ch)) {
          const { end, closers } = readQuote(code, i);
          // Cut off in the string of an argument: `"a #{go("`.
          if (end === code.length) {
            inner.push(closers || ch);
            break;
          }
          i = end;
        }
      }
      if (inner.length > 0) {
        open.closers = inner.reverse().join("") + quote;
        return open;
      }
    }
  }
  return open;
};

/** `/` and `%` after one of these, at the start, or after a word and a space,
 * open a literal. */
const BEFORE_LITERAL =
  /(?:^|[(,=~[{|&!;:<>]|(?<![\w.])(?:and|if|not|or|return|unless|until|when|while))[ \t]*$|[\w?!][ \t]+$/;

/** The brackets of one line of code, without those in its strings, regexes and
 * comment, and the `closers` of a string it ends in (`readQuote`). Read word by word, so it can be wrong: what is built on it is
 * parsed before it is used. */
const bracketsOf = (code: string): { brackets: string; closers: string } => {
  let out = "";
  let closers = "";
  for (let i = 0; i < code.length; i++) {
    const ch = code[i];
    if (PAIR[ch] || ch === ")" || ch === "]" || ch === "}") out += ch;
    else if (ch === '"' || ch === "'" || ch === "`") {
      ({ end: i, closers } = readQuote(code, i));
    } else if (ch === "#") {
      if (i === 0 || /\s/.test(code[i - 1])) break;
    } else if (ch === "?") {
      // `?(` is a character.
      if (
        !/[\w)\]}?!]/.test(code[i - 1] ?? " ") &&
        /[^\w\s]/.test(code[i + 1] ?? " ")
      ) i++;
    } else if (ch === "/" || ch === "%") {
      const open = ch === "/"
        ? "/"
        : /^%[wWiIqQrsx]?([^\w\s=])/.exec(code.slice(i, i + 3))?.[1];
      if (!open || !BEFORE_LITERAL.test(code.slice(0, i))) continue;
      const close = PAIR[open] ?? (open === "<" ? ">" : open);
      const from = code.indexOf(open, i);
      const end = code.indexOf(close, from + 1);
      // `x / y`: no literal starts with a space.
      if (end !== -1 && !(ch === "/" && /\s/.test(code[i + 1]))) i = end;
    }
  }
  return { brackets: out, closers };
};

/** A line of a hash, not of a block. */
const PAIR_LINE = /^(?:["']?[\p{L}_][\p{L}\p{N}_]*["'?!]?:(?!:)|[^{]*=>)/u;

/** The closers missing at the end of `line`, for what was opened on `opened`,
 * and the `,` between what they close and the next row. */
export type Closing = { line: number; closers: string; opened: number[] };

/** Finds brackets left open from the layout alone, in one pass: a bracket is
 * open when a later line starts no deeper than the bracket's own line and does
 * not close it, and so is a `#{` its line does not close. Its closer belongs after the last code before that line. Valid
 * Ruby can be laid out otherwise (`foo(1,` above `2)`): the caller parses the
 * result, and lists in `asWritten` the lines that turned out whole. */
export const unclosedByLayout = (
  lines: string[],
  asWritten: ReadonlySet<string>,
): Closing[] => {
  const { code, indents, stop } = codeOf(lines);
  const open: { closer: string; line: number }[] = [];
  const byLine = new Map<number, Closing>();
  let last = 0;
  const close = () => {
    const { closer, line } = open.pop()!;
    const at = byLine.get(last) ?? { line: last, closers: "", opened: [] };
    at.closers += closer;
    at.opened.push(line);
    byLine.set(last, at);
    return at;
  };
  for (let i = 0; i < stop; i++) {
    const text = code[i];
    if (text === null) continue;
    for (let top = open.at(-1); top; top = open.at(-1)) {
      const indent = indents[top.line];
      const deeper = indents[i].length > indent.length &&
        indents[i].startsWith(indent);
      if (deeper || text[0] === top.closer || asWritten.has(code[top.line]!)) {
        break;
      }
      const at = close();
      // The next row of a list: `{ a: 1` above `{ a: 2 },` lacks `},`.
      const list = open.at(-1)?.closer;
      if (
        list && !/^[)\]}]/.test(text) &&
        (list !== "}" || PAIR_LINE.test(text))
      ) at.closers += ",";
    }
    const { brackets, closers } = bracketsOf(text);
    if (closers && !asWritten.has(text)) {
      byLine.set(i, { line: i, closers, opened: [i] });
    }
    for (const ch of brackets) {
      if (PAIR[ch]) open.push({ closer: PAIR[ch], line: i });
      else if (open.at(-1)?.closer === ch) open.pop();
    }
    last = i;
  }
  while (open.length > 0) close();
  return [...byLine.values()].sort((a, b) => a.line - b.line);
};

/** Of those, the ones on a line that ends inside the `#{` of a string. In valid
 * Ruby that is rare. */
export const openInterpolations = (
  lines: string[],
  asWritten: ReadonlySet<string>,
): Closing[] =>
  unclosedByLayout(lines, asWritten).filter(({ closers }) =>
    /["`]/.test(closers)
  );

/** What `closings` adds to `lines`, as repairs. */
export const closingRepairs = (
  lines: string[],
  closings: Closing[],
): Repair[] =>
  closings.map(({ line, closers }) => {
    const real = lines[line];
    return {
      kind: "insert",
      token: [...closers.replaceAll(",", "")].join(" "),
      start: { line, character: real.length - real.trimStart().length },
      end: { line, character: real.trimEnd().length },
    };
  });

/** `lines` with each closer added after the last character of its line. */
export const withClosings = (lines: string[], closings: Closing[]): string => {
  const out = lines.slice();
  for (const { line, closers } of closings) {
    const at = codeLength(out[line]);
    out[line] = out[line].slice(0, at) + closers + out[line].slice(at);
  }
  return out.join("\n");
};

/** Whether every closer `withClosings` added is a bracket in `tree`, not text
 * of a string or comment. If so and the tree has no error, the brackets were
 * missing: the text without them cannot be whole. */
export const closingsHold = (
  tree: Tree,
  lines: string[],
  closings: Closing[],
): boolean =>
  closings.every(({ line, closers }) =>
    [...closers].every((closer, i) => {
      const node = tree.rootNode.descendantForPosition({
        row: line,
        column: codeLength(lines[line]) + i,
      });
      return node?.childCount === 0 && node.text === closer;
    })
  );

/** Whether an error in `tree` holds a closing bracket that closes nothing: what
 * is left of a bracket `unclosedByLayout` closed too early. */
export const strayCloser = (tree: Tree): boolean => {
  let found = false;
  walk(tree.rootNode, (node) => {
    if (found) return false;
    if (node.type === "ERROR") {
      found = node.children.some((child) => /^[)\]}]$/.test(child!.type));
    }
    return node.hasError;
  }, true);
  return found;
};

/** Lines a piece of a long segment has at least, when it can be cut. */
const PIECE_LINES = 50;
/** A line that goes on with the statement above it. */
const GOES_ON =
  /^(?:(?:end|else|elsif|when|in|rescue|ensure|then|and|or)\b|[)\]}.&|?:+*\/,-])/;

/** Cuts a segment before statements at its own indentation. */
export const piecesOf = (lines: string[], segment: Segment): Segment[] => {
  const { code, indents } = codeOf(
    lines.slice(segment.first, segment.last + 1),
  );
  let least = Infinity;
  code.forEach((text, i) => {
    if (text !== null) least = Math.min(least, indents[i].length);
  });
  const out: Segment[] = [];
  let first = 0;
  code.forEach((text, i) => {
    if (
      text === null || indents[i].length > least || i - first < PIECE_LINES ||
      GOES_ON.test(text)
    ) return;
    out.push({ first: segment.first + first, last: segment.first + i - 1 });
    first = i;
  });
  out.push({ first: segment.first + first, last: segment.last });
  return out;
};

/** Gives up on a piece: blanks what is inside its first statement, or all of
 * it when that does not leave whole code. One repair stands for all of it, and
 * its `token` is only the first line. */
export const blankPiece = (lines: string[], parse: BudgetParse): Fix => {
  const { code, indents } = codeOf(lines);
  const whole = (kept: string[]): boolean => {
    const tree = parse(kept.join("\n"));
    if (!tree) return false;
    try {
      return errorWeight(tree) === 0;
    } finally {
      tree.delete();
    }
  };
  const blanked = (line: string) => line.replace(/[^\r\n]/g, " ");
  const head = code.findIndex((text) => text !== null);
  const outer = head === -1 ? "" : indents[head];
  let out = lines.map((line, i) =>
    code[i] !== null && indents[i].length <= outer.length ? line : blanked(line)
  );
  if (!whole(out)) out = lines.map(blanked);
  const from = lines.findIndex((line, i) => line !== out[i]);
  const to = lines.findLastIndex((line, i) => line !== out[i]);
  if (from === -1) return { lines: out, repairs: [] };
  return {
    lines: out,
    repairs: [{
      kind: "blank",
      token: lines[from].trim(),
      start: {
        line: from,
        character: lines[from].length - lines[from].trimStart().length,
      },
      end: { line: to, character: lines[to].trimEnd().length },
    }],
  };
};

/** `def id = ` and the start of its body. `def id=(v)` is a setter: the `=`
 * of an endless method has space around it, or `)` before it. */
const ENDLESS =
  /\bdef[ \t]+(?:\w+\.)?\w+[?!]?(?:[ \t]*\((?:[^()\n]|\([^()\n]*\))*\)[ \t]*|[ \t]+)=[ \t]+(?=[^\s=])/g;
/** Lines the body of an endless method is looked for on. */
const MAX_BODY_LINES = 10;

/** The arguments of the paren-less call this statement starts with. */
const bareArguments = (statement: Node): Node | null => {
  for (
    let n: Node | null = statement;
    n && n.startIndex === statement.startIndex;
    n = n.namedChild(0)
  ) {
    if (n.type !== "call") continue;
    // Ruby has no `def id = go 1 do … end`.
    if (n.childForFieldName("block")) return null;
    const args = n.childForFieldName("arguments");
    if (args) return args.text.startsWith("(") ? null : args;
  }
  return null;
};

/** `def id = raise "x"` is valid Ruby that the grammar has no rule for: the
 * body of an endless method may be a call without parentheses. Writes them in
 * (`def id = raise("x")`): `(` over the space before the arguments, and `)`
 * over the one after or at the end of the line, so nothing moves. A body that
 * is not a whole statement by itself is left as it is. Null when there is
 * none to write. */
export const parenthesizeEndless = (
  text: string,
  parse: BudgetParse,
): string | null => {
  let out = text;
  let added = 0;
  for (const match of text.matchAll(ENDLESS)) {
    const from = match.index + match[0].length;
    let to = from;
    for (let line = 0; line < MAX_BODY_LINES && to < text.length; line++) {
      const nl = text.indexOf("\n", line === 0 ? to : to + 1);
      to = nl === -1 ? text.length : nl;
      const tree = parse(text.slice(from, to));
      if (!tree) return out === text ? null : out;
      let args: { start: number; end: number } | null = null;
      try {
        const root = tree.rootNode;
        if (root.hasError) continue; // it goes on on the next line
        const [body, ...rest] = root.namedChildren.filter((n) =>
          n?.type !== "comment"
        );
        const bare = body && rest.length === 0 ? bareArguments(body) : null;
        if (bare) args = { start: bare.startIndex, end: bare.endIndex };
      } finally {
        tree.delete();
      }
      if (!args) break;
      const open = from + args.start - 1;
      const close = from + args.end;
      if (!/[ \t]/.test(text[open])) break;
      const over = /[ \t]/.test(text[close] ?? "");
      if (!over && !/^(?:\r?\n|$)/.test(text.slice(close, close + 2))) break;
      out = out.slice(0, open + added) + "(" +
        out.slice(open + 1 + added, close + added) + ")" +
        out.slice(close + added + (over ? 1 : 0));
      if (!over) added++;
      break;
    }
  }
  return out === text ? null : out;
};
