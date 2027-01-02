import {
  CORE_CLASSES,
  enclosingMethod,
  selfKind,
  unwrapParens,
} from "../resolve.ts";
import type { Node, Tree } from "../ruby.ts";
import type { ApiEntry, Def, Pos, YardSig } from "../types.ts";
import { typeArms } from "../yard.ts";
import { isTopLevel } from "./additions.ts";
import { constructors } from "./constructor.ts";
import type { Ctx } from "./ctx.ts";
import { definedInWorkspace, engineChain } from "./engine-receiver.ts";
import { reachable, reached } from "./reach.ts";

const entryFor = (
  ctx: Ctx,
  receiver: string,
  method: string,
  preferSingleton: boolean,
): ApiEntry | undefined => {
  const matches = ctx.engine.api.get(receiver)?.filter((e) =>
    e.label === method
  );
  // A constant call runs the eigenclass def. A typed variable is an instance,
  // so it keeps the wrapper pushed first.
  if (preferSingleton) return matches?.find((e) => e.singleton) ?? matches?.[0];
  return matches?.find((e) => !e.singleton) ?? matches?.[0];
};

const beforeOrAt = (a: Pos, row: number, column: number): boolean =>
  row < a.line || (row === a.line && column <= a.character);

const callFrom = (start: Node | null): Node | null => {
  let node = start;
  while (node && node.type !== "call") node = node.parent;
  return node;
};

// The comma between arguments belongs to the call that owns that argument
// list. `p.foo(p.bar(1, 2),| 3)` is `foo`, not the inner `bar`.
const commaCall = (start: Node | null): Node | null =>
  start?.type === "," ? callFrom(start) : null;

/** `recv.name = …` / `recv.name=(…)` is the writer `name=`. */
const isSetterAssign = (call: Node): boolean => {
  const parent = call.parent;
  if (parent?.type !== "assignment") return false;
  if (parent.childForFieldName("left")?.id !== call.id) return false;
  for (let i = 0; i < parent.childCount; i++) {
    if (parent.child(i)!.text === "=") return true;
  }
  return false;
};

const onNode = (node: Node, pos: Pos): boolean =>
  node.startPosition.row === pos.line &&
  pos.character >= node.startPosition.column &&
  pos.character < node.endPosition.column;

const engineSingletonOnly = (
  ctx: Ctx,
  receiver: string,
  method: string,
): boolean => {
  const matches = ctx.engine.api.get(receiver)?.filter((e) =>
    e.label === method
  );
  return !!matches?.length && matches.every((e) => e.singleton);
};

/** The project's defs that replace an engine module's method. A def written
 * in the module's body counts too: the engine's module extends itself. */
const overriding = (ctx: Ctx, module: string, name: string): Def[] => {
  const singleton = ctx.resolver.nearestMethods(module, name, true);
  return singleton.length > 0
    ? singleton
    : (ctx.ws.defs.get(name) ?? []).filter((d) =>
      d.kind === "method" && d.container === module
    );
};

/** True when the cursor is among this call's arguments: between its
 * parentheses, or from the first argument of a paren-less call up to its
 * block. `pl.foo` has none. */
const holdsCursor = (call: Node, pos: Pos): boolean => {
  const args = call.childForFieldName("arguments");
  const open = args?.firstChild;
  if (!args || !open) return false;
  if (open.type === "(") {
    return beforeOrAt(pos, open.endPosition.row, open.endPosition.column) &&
      !closedBefore(call, pos);
  }
  const block = call.childForFieldName("block")?.startPosition;
  return beforeOrAt(pos, args.startPosition.row, args.startPosition.column) &&
    !(block && beforeOrAt(pos, block.row, block.column));
};

/** The nearest call, from `call` outwards, whose arguments the cursor is in.
 * A body in between (`private def tick`) starts over. */
const argumentOwner = (call: Node | null, pos: Pos): Node | null => {
  for (let node = call; node; node = node.parent) {
    if (/^(method|singleton_method|class|module)$/.test(node.type)) break;
    if (node.type === "call" && holdsCursor(node, pos)) return node;
  }
  return null;
};

/** True when the cursor is past the `)` that closes this call's arguments.
 * The call is finished: its signature is no longer the one being typed. */
const closedBefore = (call: Node, pos: Pos): boolean => {
  const args = call.childForFieldName("arguments");
  const close = args?.lastChild;
  return !!close && close.type === ")" && !close.isMissing &&
    beforeOrAt(pos, close.endPosition.row, close.endPosition.column);
};

/** True when the cursor is inside the block of a call written without
 * parentheses: what is typed there is no argument of that call. */
const inBlock = (call: Node, pos: Pos): boolean => {
  const args = call.childForFieldName("arguments");
  if (args?.firstChild?.type === "(") return false;
  const block = call.childForFieldName("block")?.startPosition;
  return !!block && (pos.line > block.row ||
    (pos.line === block.row && pos.character > block.column));
};

/** Stands in for the argument not typed yet. */
const PENDING = "__drenv_pending";

const offsetOf = (text: string, pos: Pos): number => {
  let start = 0;
  for (let line = 0; line < pos.line; line++) {
    const next = text.indexOf("\n", start);
    if (next < 0) return text.length;
    start = next + 1;
  }
  return Math.min(text.length, start + pos.character);
};

const within = (node: Node | null, type: string): Node | null => {
  for (let p = node; p; p = p.parent) if (p.type === type) return p;
  return null;
};

// The workspace tree is of repaired text, which may have lines longer than
// those typed: a closer added at the end of one, an endless method's body put
// in parentheses. Rows and columns still match, offsets below do not, so the
// tree is read by position and the text by offset.

const positionOf = (text: string, offset: number): Pos => {
  const lines = text.slice(0, offset).split("\n");
  return { line: lines.length - 1, character: lines.at(-1)!.length };
};

/** The token or node of the workspace tree over the character before this
 * offset of the text. */
const leafBefore = (tree: Tree, text: string, offset: number): Node | null => {
  const { line, character } = positionOf(text, offset);
  return tree.rootNode.descendantForPosition(
    { row: line, column: Math.max(0, character - 1) },
    { row: line, column: character },
  );
};

const endsAt = (node: Node, pos: Pos): boolean =>
  node.endPosition.row === pos.line &&
  node.endPosition.column === pos.character;

/** Where the code before the cursor ends: past blank space and, above the
 * cursor's line, comments. Null when the cursor is in a comment. */
const typedEnd = (tree: Tree, text: string, pos: Pos): number | null => {
  let end = offsetOf(text, pos);
  while (true) {
    end = text.slice(0, end).trimEnd().length;
    if (end === 0) return null;
    const comment = within(leafBefore(tree, text, end), "comment");
    if (!comment) return end;
    const { row, column } = comment.startPosition;
    if (row >= pos.line) return null;
    const start = offsetOf(text, { line: row, character: column });
    // Always backwards, so the search ends.
    end = Math.max(0, Math.min(end - 1, start));
  }
};

/** True when the character at `offset` is held as a space in the workspace
 * tree, which then says nothing of what was typed there. */
const blankedAt = (
  ctx: Ctx,
  uri: string,
  text: string,
  offset: number,
): boolean =>
  ctx.ws.fileRepairs(uri).some((r) =>
    r.kind === "blank" && offsetOf(text, r.start) <= offset &&
    offset < offsetOf(text, r.end)
  );

/** The token before the cursor that leaves a call waiting for an argument,
 * read from the text where the tree does not hold it. */
type Waiting = {
  kind: "comma" | "keyword" | "arrow" | "name" | "(";
  start: number;
  end: number;
  row: number;
};

const waitingText = (
  text: string,
  end: number,
  row: number,
): Waiting | null => {
  const head = text.slice(Math.max(0, end - 200), end);
  const at = (kind: Waiting["kind"], length: number): Waiting => ({
    kind,
    start: end - length,
    end,
    row,
  });
  if (head.endsWith(",")) return at("comma", 1);
  if (head.endsWith("(")) return at("(", 1);
  if (head.endsWith("=>")) return at("arrow", 2);
  if (/[\p{L}\p{N}_?!]:$/u.test(head)) return at("keyword", 1);
  const name = /(?<![:@$\p{L}\p{N}_])[\p{L}_][\p{L}\p{N}_]*[?!]?$/u.exec(head);
  return name && at("name", name[0].length);
};

/** The parenthesized call that `token`, a `(` or a comma of its argument
 * list, leaves open. */
const openCall = (token: Node): Node | null => {
  const list = token.parent;
  return (token.type === "(" || token.type === ",") &&
      list?.type === "argument_list" && list.firstChild?.type === "(" &&
      list.parent?.type === "call"
    ? list.parent
    : null;
};

/** CPU time in ms for parsing the buffer again. Whole code takes about 1.2 ms
 * per 1,000 characters; a long broken file can take seconds, and then there
 * is no answer. */
const asideTime = (text: string): number => 50 + text.length * 0.002;

const parseAside = (ctx: Ctx, text: string): Tree | null =>
  ctx.ws.parseWithin(text, asideTime(text));

/** The signature of this call, if it takes an argument. */
const signTaking = (ctx: Ctx, uri: string, call: Node, pos: Pos): unknown => {
  const help = signCall(ctx, uri, call, pos) as {
    signatures: { parameters: { label: string }[] }[];
  } | null;
  const takes = help?.signatures[0]?.parameters.some((p) =>
    !p.label.startsWith("&")
  );
  return takes ? help : null;
};

/** Nodes whose identifier children name something rather than call it. */
const NAMES_ONLY =
  /^(method|singleton_method|class|module|superclass|alias|undef|left_assignment_list|exception_variable)$|_parameters?$/;

/** The signature of the paren-less call that `token`, just before the cursor,
 * leaves waiting for an argument: a method name or `key:` and a space, or a
 * comma. Ruby's grammar has no node for an argument not written yet, so
 * `s.go |` is a call with none and a bare `go |` is a plain name. */
const waitingSignature = (
  ctx: Ctx,
  uri: string,
  token: Node,
  pos: Pos,
): unknown => {
  const parent = token.parent;
  if (!parent) return null;
  const callOf = (list: Node | null): Node | null =>
    list?.type === "argument_list" && list.firstChild?.type !== "(" &&
      list.parent?.type === "call"
      ? list.parent
      : null;
  if (token.type === ",") {
    const call = callOf(parent);
    return call && signTaking(ctx, uri, call, pos);
  }
  if (endsAt(token, pos) || token.endPosition.row !== pos.line) return null;
  if (token.type === ":") {
    const call = parent.type === "pair" ? callOf(parent.parent) : null;
    return call && signTaking(ctx, uri, call, pos);
  }
  if (!["identifier", "constant", "super"].includes(token.type)) return null;
  if (
    parent.type === "call" &&
    parent.childForFieldName("method")?.id === token.id
  ) {
    if (parent.childForFieldName("arguments")) return null;
    // `x = total ` reads a local. It is not waiting for an argument.
    if (
      !parent.childForFieldName("receiver") &&
      ctx.resolver.localsInScope(uri, pos).includes(token.text)
    ) return null;
    return signTaking(ctx, uri, parent, pos);
  }
  if (
    NAMES_ONLY.test(parent.type) ||
    ctx.resolver.localsInScope(uri, pos).includes(token.text)
  ) return null;
  return signTaking(ctx, uri, token, pos);
};

/** The text with the `(` of each call left open on a line above `row` blanked:
 * the repair closed it, which a plain parse of the typed text cannot, and then
 * the calls below are read as its arguments. */
const withoutOpenAbove = (
  tree: Tree,
  text: string,
  end: number,
  row: number,
): string => {
  const lines = text.split("\n");
  let out = text;
  for (
    let node = leafBefore(tree, text, end);
    node;
    node = node.parent
  ) {
    const open = node.type === "argument_list" ? node.firstChild : null;
    if (open?.type !== "(" || open.startPosition.row >= row) continue;
    const close = node.lastChild!;
    const { row: r, column } = close.startPosition;
    // A `)` past the end of the real line is not one that was typed.
    if (close.type === ")" && column < lines[r]!.trimEnd().length) continue;
    const at = offsetOf(text, {
      line: open.startPosition.row,
      character: open.startPosition.column,
    });
    out = out.slice(0, at) + " " + out.slice(at + 1);
  }
  return out;
};

/** The signature of the call that `token`, blanked in the workspace tree,
 * leaves waiting for an argument: the buffer is parsed again as typed, with a
 * name at the cursor, and `closers` after it. */
const pendingSignature = (
  ctx: Ctx,
  uri: string,
  tree: Tree,
  text: string,
  token: Waiting,
  pos: Pos,
  closers = "",
): unknown => {
  const offset = offsetOf(text, pos);
  const name = token.kind === "name";
  if (
    (name || token.kind === "keyword") &&
    (offset === token.end || token.row !== pos.line)
  ) return null;
  const after = text.slice(offset);
  const space = /^[\p{L}\p{N}_]/u.test(after) ? " " : "";
  const typed = withoutOpenAbove(tree, text, token.end, token.row);
  const patched = parseAside(
    ctx,
    typed.slice(0, offset) + PENDING + space + closers + typed.slice(offset),
  );
  if (!patched) return null;
  try {
    const stand = patched.rootNode.descendantForIndex(
      offset,
      offset + PENDING.length,
    );
    let list = stand?.text === PENDING ? stand.parent : null;
    if (list?.type === "pair") list = list.parent;
    const call = list?.type === "argument_list" ? list.parent : null;
    if (call?.type !== "call") return null;
    const method = call.childForFieldName("method");
    if (name) {
      if (method?.startIndex !== token.start) return null;
      // `x = total ` reads a local. It is not waiting for an argument.
      if (
        !call.childForFieldName("receiver") &&
        ctx.resolver.localsInScope(uri, pos).includes(
          text.slice(token.start, token.end),
        )
      ) return null;
    }
    return signTaking(ctx, uri, call, pos);
  } finally {
    patched.delete();
  }
};

/** The paren-less call whose written arguments end at `token`: `go 1 |`. */
const commandEndingAt = (token: Node): Node | null => {
  for (let node: Node | null = token; node; node = node.parent) {
    if (node.endIndex !== token.endIndex) return null;
    if (
      node.type === "argument_list" && node.firstChild?.type !== "(" &&
      node.parent?.type === "call"
    ) return node.parent;
  }
  return null;
};

/** What may follow the cursor when it waits for an argument of a paren-less
 * call. Anything else (`total |- 1`) is not that. */
const ENDS_ARGUMENT =
  /^[ \t]*(?:$|\r|\n|#|;|[)\]}]|(?:if|unless|while|until|rescue|then)\b)/;

/** Signature help for a paren-less call with the cursor past what is written:
 * the tree puts the cursor outside such a call. */
const commandSignature = (ctx: Ctx, uri: string, pos: Pos): unknown => {
  const tree = ctx.ws.fileTree(uri);
  const text = ctx.ws.fileText(uri);
  if (!tree || text === undefined) return null;
  const offset = offsetOf(text, pos);
  if (!ENDS_ARGUMENT.test(text.slice(offset))) return null;
  const end = typedEnd(tree, text, pos);
  if (end === null) return null;
  // The buffer as typed, for where the workspace tree cannot say. A request
  // takes this path at most once.
  const fromText = (): unknown => {
    const row = pos.line - (text.slice(end, offset).split("\n").length - 1);
    const typed = waitingText(text, end, row);
    return typed ? pendingSignature(ctx, uri, tree, text, typed, pos) : null;
  };
  // The workspace tree is of repaired text, where what was just typed, a
  // trailing comma most of all, may be blanked.
  if (blankedAt(ctx, uri, text, end - 1)) return fromText();
  const token = leafBefore(tree, text, end);
  if (!token || !endsAt(token, positionOf(text, end))) return null;
  // On a later line the tree may put the cursor outside an unclosed call.
  const open = token.endPosition.row < pos.line ? openCall(token) : null;
  if (open) return signCall(ctx, uri, open, pos);
  const waiting = waitingSignature(ctx, uri, token, pos);
  if (waiting) return waiting;
  // An error left unrepaired holds the token apart from its call.
  if (within(token, "ERROR")) return fromText();
  // Only blank space on this line separates the cursor from a written one.
  if (endsAt(token, pos) || token.endPosition.row !== pos.line) return null;
  const call = commandEndingAt(token);
  return call ? signCall(ctx, uri, call, pos) : null;
};

/** What closes the `#{` the line is left in, inside a string not closed yet:
 * the open brackets, the `}` and the quote. Null anywhere else. */
const openInterpolation = (line: string): string | null => {
  const open: string[] = [];
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    const top = open.at(-1);
    if (top === '"' || top === "'") {
      if (ch === "\\") i++;
      else if (ch === top) open.pop();
      else if (top === '"' && ch === "#" && line[i + 1] === "{") {
        open.push("}");
        i++;
      }
    } else if (ch === "#") return null;
    else if (ch === '"' || ch === "'") open.push(ch);
    else if ("([{".includes(ch)) open.push(")]}"["([{".indexOf(ch)]!);
    else if (ch === top) open.pop();
  }
  return open.includes("}") && open.includes('"')
    ? open.reverse().join("")
    : null;
};

/** Signature help inside `"#{…` before the string is closed: the tree holds
 * none of it, so the buffer is parsed again with it closed. Undefined where
 * the line leaves no `#{` open, and nothing is parsed. */
const stringSignature = (ctx: Ctx, uri: string, pos: Pos): unknown => {
  const tree = ctx.ws.fileTree(uri);
  const text = ctx.ws.fileText(uri);
  if (!tree || text === undefined) return undefined;
  const line = text.split("\n")[pos.line] ?? "";
  const closers = openInterpolation(line.slice(0, pos.character));
  if (!closers || line.slice(pos.character).trim()) return undefined;
  const offset = offsetOf(text, pos);
  const waiting = waitingText(
    text,
    text.slice(0, offset).trimEnd().length,
    pos.line,
  );
  const named = waiting?.kind === "name" || waiting?.kind === "keyword";
  if (waiting && !(named && waiting.end === offset)) {
    return pendingSignature(ctx, uri, tree, text, waiting, pos, closers);
  }
  const patched = parseAside(
    ctx,
    text.slice(0, offset) + closers + text.slice(offset),
  );
  if (!patched) return null;
  try {
    return enclosingSignature(ctx, uri, patched, pos);
  } finally {
    patched.delete();
  }
};

/** A writer or index call the cursor is giving an argument to: `x.hp = |`,
 * `x[|`, `x[1] = |`. `column` is where its receiver ends, `active` the
 * argument, `value` what is typed after the `[` or `=`. */
type Written = {
  method: string;
  column: number;
  active: number;
  value: string;
};

const writtenAt = (line: string): Written | null => {
  // Strings hold no brackets. A quote left over is the one the cursor is in.
  const code = line.replace(
    /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g,
    (s) => "s".repeat(s.length),
  );
  if (/["'#]|^\s*def\b/.test(code)) return null;
  /** The `[` that the text before `end` is left inside, and its commas. */
  const bracket = (end: number): { at: number; commas: number } | null => {
    let depth = 0;
    let commas = 0;
    for (let i = end - 1; i >= 0; i--) {
      const ch = code[i]!;
      if (")]}".includes(ch)) depth++;
      else if ("([{".includes(ch)) {
        if (depth-- === 0) return ch === "[" ? { at: i, commas } : null;
      } else if (ch === "," && depth === 0) commas++;
    }
    return null;
  };
  // `x[` reads an element. `puts [` is an array.
  const indexes = (at: number) => /[\p{L}\p{N}_)\]}]$/u.test(code.slice(0, at));
  let depth = 0;
  let commas = 0;
  for (let i = code.length - 1; i >= 0; i--) {
    const ch = code[i]!;
    const value = code.slice(i + 1);
    if (")]}".includes(ch)) depth++;
    else if ("([{".includes(ch)) {
      if (depth > 0) depth--;
      else if (ch === "[" && indexes(i)) {
        return { method: "[]", column: i, active: commas, value };
      } // `x.hp=(|`
      else if (ch !== "(" || !/=\s*$/.test(code.slice(0, i))) return null;
    } else if (depth > 0) continue;
    else if (ch === ",") commas++;
    else if (ch === ";") return null;
    else if (
      ch === "=" && !/[=<>!+\-*\/%|&^~]$/.test(code.slice(0, i)) &&
      !/^[=~>]/.test(value)
    ) {
      if (commas > 0) return null;
      const left = code.slice(0, i).trimEnd();
      const name = /(?:&\.|\.)([\p{L}_][\p{L}\p{N}_]*)$/u.exec(left);
      if (name) {
        return { method: `${name[1]}=`, column: name.index, active: 0, value };
      }
      const inner = left.endsWith("]") ? bracket(left.length - 1) : null;
      if (!inner || !indexes(inner.at)) return null;
      const empty = !left.slice(inner.at + 1, -1).trim();
      return {
        method: "[]=",
        column: inner.at,
        active: empty ? 0 : inner.commas + 1,
        value,
      };
    }
  }
  return null;
};

/** The expression of the tree that ends at this column. */
const endingAt = (tree: Tree, row: number, column: number): Node | null => {
  let node = tree.rootNode.descendantForPosition(
    { row, column: Math.max(0, column - 1) },
    { row, column },
  );
  const ends = (n: Node) =>
    n.endPosition.row === row && n.endPosition.column === column;
  if (!node || !ends(node)) return null;
  while (
    node.parent && ends(node.parent) &&
    /^(call|element_reference|scope_resolution|parenthesized_statements)$/
      .test(node.parent.type)
  ) node = node.parent;
  // The `)` or `]` that ends a call stands for the call.
  return node.isNamed ? node : node.parent;
};

const writtenSignature = (
  ctx: Ctx,
  uri: string,
  written: Written,
  pos: Pos,
): unknown => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;
  const recv = endingAt(tree, pos.line, written.column);
  if (!recv || engineChain(ctx, uri, recv)) return null;
  const def = memberDef(ctx, uri, recv, recv, written.method);
  return def
    ? renderUser(
      ctx,
      uri,
      def,
      recv,
      pos,
      `${recv.text}.${written.method}`,
      written.active,
    )
    : null;
};

/** The signature of the nearest call of the tree whose arguments hold the
 * cursor, else of the call just before it. */
const enclosingSignature = (
  ctx: Ctx,
  uri: string,
  tree: Tree,
  pos: Pos,
): unknown => {
  const at = (column: number): Node | null =>
    tree.rootNode.descendantForPosition({
      row: pos.line,
      column: Math.max(0, column),
    });
  const here = at(pos.character);
  const prev = at(pos.character - 1);
  let node = commaCall(here) ?? commaCall(prev) ?? callFrom(prev);
  // `go(1, pl.foo|)` is typing an argument of `go`. With no argument list
  // around the cursor, it is on a method name: sign that call.
  const owner = argumentOwner(node, pos);
  if (owner) node = owner;
  // `f.go(1, 2)|` and the block after it are past that call.
  while (node && (closedBefore(node, pos) || inBlock(node, pos))) {
    node = callFrom(node.parent);
  }
  return node ? signCall(ctx, uri, node, pos) : null;
};

export const signatureHelp = (ctx: Ctx, uri: string, pos: Pos): unknown => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;
  const line = ctx.ws.fileText(uri)?.split("\n")[pos.line] ?? "";
  const written = writtenAt(line.slice(0, pos.character));
  // `x.hp = take |` may be typing an argument of `take`, not of `hp=`.
  const command = !!written &&
    /[\p{L}\p{N}_?!][ \t]+(?![-=+*\/<>&|?:.,)\]}])/u.test(
      written.value.trimStart(),
    );
  const own = () => written && writtenSignature(ctx, uri, written, pos);
  const first = !command && own();
  if (first) return first;
  // One parse of the buffer a request: after that of a string not closed yet,
  // only the tree is read.
  const inString = stringSignature(ctx, uri, pos);
  return inString ||
    (inString === undefined && commandSignature(ctx, uri, pos)) ||
    enclosingSignature(ctx, uri, tree, pos) || own() || null;
};

/** The signature of this call, with the parameter being typed at `pos`. A
 * bare `go` or `super` stands for the call it is about to become. */
const signCall = (ctx: Ctx, uri: string, node: Node, pos: Pos): unknown => {
  const methodNode = node.type === "call"
    ? node.childForFieldName("method")
    : node;
  if (methodNode?.type === "super") {
    return superSignature(ctx, uri, node, pos);
  }

  const receiverNode = node.childForFieldName("receiver");
  const receiver = receiverNode?.text;
  let method = methodNode?.text;
  if (!method) return null;
  // `go(1, |)` is a call on `self`. The engine has no receiver-less entry.
  if (!receiverNode || !receiver) {
    const def = selfMethod(ctx, uri, node, method);
    return def ? renderUser(ctx, uri, def, node, pos, method) : null;
  }
  // Cursor on `mp` in `unit.mp=(1)` signs the writer. Cursor on `=` is outside
  // the method token, so it may still see the reader.
  if (
    isSetterAssign(node) && methodNode && onNode(methodNode, pos) &&
    !method.endsWith("=")
  ) {
    method = `${method}=`;
  }

  // Direct engine receiver (Geometry, args.*, …), else one-hop typed variable.
  // An engine entry wins unchanged: no YARD types and no arrow.
  // `(Geometry)` and `::Geometry` are that engine module, a project's
  // `Game::Geometry` is not. The label keeps the receiver text.
  const chain = engineChain(ctx, uri, receiverNode);
  // `module Geometry; def self.distance` in the project replaces the
  // engine's, as hover and diagnostics have it.
  if (chain && definedInWorkspace(ctx, chain, method)) {
    const def = settled(overriding(ctx, chain, method), uri);
    return def
      ? renderUser(ctx, uri, def, node, pos, `${receiver}.${method}`)
      : null;
  }
  let entry = chain ? entryFor(ctx, chain, method, true) : undefined;
  if (!entry && receiverNode) {
    const cls = ctx.resolver.receiverType(uri, receiverNode)?.class;
    if (cls) {
      const picked = entryFor(ctx, cls, method, false);
      // A typed variable is an instance. An engine singleton-only method must
      // not hide a user instance method of the same name. When the engine has
      // both, the instance wrapper (picked above) still wins.
      const userInstance = engineSingletonOnly(ctx, cls, method) &&
        !!ctx.resolver.nearestMethod(cls, method);
      if (picked && !userInstance) entry = picked;
    }
  }
  if (entry?.params?.length) {
    const active = activeParameter(
      entry.params.map((p) => p.label),
      node,
      pos,
      reads(ctx, uri, pos),
      arrowKey(ctx, uri, pos),
    );
    return {
      signatures: [{
        label: `${receiver}.${entry.signature}`,
        documentation: { kind: "markdown", value: entry.doc },
        parameters: entry.params.map((p) => ({ label: p.label })),
      }],
      activeSignature: 0,
      activeParameter: active,
    };
  }
  if (entry) return null;

  return userSignature(ctx, uri, node, receiver, receiverNode, method, pos);
};

/** Index of the argument the cursor is in or touching: the commas written
 * before it. Only a comma moves on, so `go(1|)` is still the first. */
const typedIndex = (call: Node, pos: Pos): number => {
  const args = call.childForFieldName("arguments");
  let n = 0;
  for (let i = 0; i < (args?.childCount ?? 0); i++) {
    const child = args!.child(i)!;
    if (
      child.type === "," &&
      beforeOrAt(pos, child.endPosition.row, child.endPosition.column)
    ) n++;
  }
  return n;
};

/** The written arguments, each with the number of commas before it. */
const argumentsOf = (call: Node): { node: Node; index: number }[] => {
  const args = call.childForFieldName("arguments");
  const out: { node: Node; index: number }[] = [];
  let index = 0;
  for (let i = 0; i < (args?.childCount ?? 0); i++) {
    const node = args!.child(i)!;
    if (node.type === ",") index++;
    else if (
      node.isNamed && node.text !== PENDING &&
      !["comment", "heredoc_body", "ERROR"].includes(node.type)
    ) out.push({ node, index });
  }
  return out;
};

/** The argument between the commas around the cursor, if written yet. */
const argumentAt = (call: Node, pos: Pos): Node | undefined => {
  const typed = typedIndex(call, pos);
  const node = argumentsOf(call).find((a) => a.index === typed)?.node;
  // A paren-less list ending in a comma runs on into the next line.
  const open = call.childForFieldName("arguments")?.firstChild;
  if (node && open?.type !== "(" && node.startPosition.row > pos.line) {
    return undefined;
  }
  return node;
};

const isHashArgument = (node: Node): boolean =>
  node.type === "pair" || node.type === "hash_splat_argument";

/** The keyword a `speed:`, `"speed":` or `:speed =>` argument names. */
const keywordOf = (pair: Node): string | undefined => {
  if (pair.type !== "pair") return undefined;
  const key = pair.childForFieldName("key");
  if (key?.type === "hash_key_symbol") return key.text;
  if (key?.type === "simple_symbol") return key.text.slice(1);
  if (key?.type === "string" && pair.child(1)?.type === ":") {
    return key.text.slice(1, -1);
  }
  return undefined;
};

type ParamKind = "positional" | "rest" | "keyword" | "keyrest" | "block";

/** `label` is the parameter as written: `x = 1`, `speed:`, `**opts`. */
const paramKind = (label: string): ParamKind => {
  if (label.startsWith("**")) return "keyrest";
  if (label.startsWith("*") || label === "...") return "rest";
  if (label.startsWith("&")) return "block";
  return /^[\p{L}_][\p{L}\p{N}_]*[?!]?:(?!:)/u.test(label)
    ? "keyword"
    : "positional";
};

/** True when a bare word at the cursor already reads something here: a local,
 * a method on `self` or at top level, or an `attr_gtk` reader. */
const reads = (ctx: Ctx, uri: string, pos: Pos) => (word: Node): boolean =>
  ctx.resolver.localsInScope(uri, pos).includes(word.text) ||
  ownMethods(ctx, word, word.text).length > 0 ||
  !!ctx.ws.defs.get(word.text)?.some(isTopLevel) ||
  !!engineChain(ctx, uri, word);

/** The parameters positional arguments fill, and the one the `n`th (from 0)
 * goes to, if any. */
const positionalSlot = (kinds: ParamKind[], n: number): number | undefined => {
  const slots = kinds.flatMap((k, i) =>
    k === "positional" || k === "rest" ? [i] : []
  );
  const rest = slots.findIndex((i) => kinds[i] === "rest");
  return slots[rest >= 0 ? Math.min(n, rest) : n];
};

/** The word the cursor is in or touching, standing as a whole argument: a
 * keyword half typed, or an expression. */
const wordAt = (call: Node, pos: Pos): Node | undefined => {
  const current = argumentAt(call, pos);
  return current?.type === "identifier" &&
      current.endPosition.row === pos.line &&
      pos.character <= current.endPosition.column
    ? current
    : undefined;
};

/** True when a positional argument may be left out here for a keyword. */
const skippable = (labels: string[], slot: number): boolean =>
  paramKind(labels[slot]!) === "rest" || labels[slot]!.includes("=");

/** The name of a `:name =>` key written just before the cursor with no value
 * yet. The tree holds no pair for it. */
const arrowKey = (ctx: Ctx, uri: string, pos: Pos): string | undefined => {
  const text = ctx.ws.fileText(uri) ?? "";
  const end = offsetOf(text, pos);
  return /(?<![\p{L}\p{N}_:]):([\p{L}_][\p{L}\p{N}_]*[?!]?)\s*=>\s*$/u
    .exec(text.slice(Math.max(0, end - 200), end))?.[1];
};

/** The parameter for the argument at the cursor, or `labels.length` when there
 * is none: a client highlights nothing for an index out of range. A keyword goes to the
 * parameter of that name wherever it is written, else to `**`. Positional
 * arguments count commas, and a `*` parameter takes all from its place on.
 * With no keyword parameters, trailing `k: v` pairs are one positional
 * hash. A word being typed where the positional may be left out is a keyword
 * it starts, unless `known` says the word reads something. */
const activeParameter = (
  labels: string[],
  call: Node,
  pos: Pos,
  known: (word: Node) => boolean,
  arrow?: string,
): number => {
  const typed = typedIndex(call, pos);
  const none = labels.length;
  const kinds = labels.map(paramKind);
  const positional = (n: number) => positionalSlot(kinds, n);

  const current = argumentAt(call, pos);
  if (current?.type === "block_argument" && kinds.includes("block")) {
    return kinds.indexOf("block");
  }
  const written = argumentsOf(call);
  const firstHash = written.find((a) => isHashArgument(a.node))?.index;
  const keyrest = kinds.indexOf("keyrest");
  if (keyrest < 0 && !kinds.includes("keyword")) {
    const n = Math.min(typed, firstHash ?? typed);
    return positional(n) ?? none;
  }

  const taken = new Set(
    written.filter((a) => a.index !== typed).map((a) => keywordOf(a.node)),
  );
  const open = labels.flatMap((label, index) => {
    const name = label.slice(0, label.indexOf(":"));
    return kinds[index] === "keyword" && !taken.has(name)
      ? [{ name, index }]
      : [];
  });
  const other = keyrest >= 0 ? keyrest : open[0]?.index ?? none;
  const startingWith = (text: string) =>
    open.find((k) => k.name.startsWith(text))?.index;

  const arrowed = arrow !== undefined &&
    (!current || current.text === `:${arrow}`);
  if (arrowed || (current && isHashArgument(current))) {
    const name = arrowed ? arrow : keywordOf(current!);
    if (name === undefined) return other;
    const exact = labels.findIndex((label, i) =>
      kinds[i] === "keyword" && label.startsWith(`${name}:`)
    );
    if (exact >= 0) return exact;
    return keyrest >= 0 ? keyrest : startingWith(name) ?? other;
  }
  // Nothing positional may follow a keyword.
  if (firstHash === undefined || firstHash >= typed) {
    const slot = positional(typed);
    if (slot !== undefined) {
      const word = skippable(labels, slot) ? wordAt(call, pos) : undefined;
      const keyword = word ? startingWith(word.text) : undefined;
      return keyword !== undefined && !known(word!) ? keyword : slot;
    }
  }
  // `go(1, spe|)` is a keyword half typed; after a comma, the next one due.
  if (current?.type === "identifier") {
    return startingWith(current.text) ?? other;
  }
  return current ? other : open[0]?.index ?? other;
};

/** The one of these copies of a method that runs. In this file, and within
 * any one file, a later def replaces an earlier one. Which other file loads
 * last is not known, so their parameters have to agree. */
export const settled = (defs: Def[], uri: string): Def | undefined => {
  const here = defs.filter((d) => d.uri === uri);
  if (here.length > 0) return here.at(-1);
  const last = new Map(defs.map((d) => [d.uri, d]));
  const written = (d: Def) =>
    JSON.stringify((d.rubyParams ?? []).map((p) => p.label));
  return new Set([...last.values()].map(written)).size === 1
    ? defs.at(-1)
    : undefined;
};

/** `settled`, when the copies are all of one class. */
const onlyOwner = (defs: Def[], uri: string): Def | undefined =>
  new Set(defs.map((d) => d.container)).size === 1
    ? settled(defs, uri)
    : undefined;

/** The enclosing class chain's copies of a method called on `self` at this
 * node, on the instance or singleton side, as `self` is here. */
const ownMethods = (ctx: Ctx, call: Node, method: string): Def[] => {
  const kind = selfKind(call);
  const ns = ctx.resolver.enclosingNamespace(call);
  return ns && kind !== "skip"
    ? ctx.resolver.nearestMethods(ns, method, kind === "singleton")
    : [];
};

/** The method a call on `self` reaches from this node: the enclosing class
 * chain, then a top-level def, which every object answers to. Several
 * top-level defs of one name in other files stay quiet. */
const selfMethod = (
  ctx: Ctx,
  uri: string,
  call: Node,
  method: string,
): Def | undefined => {
  if (selfKind(call) === "skip") return undefined;
  const ns = ctx.resolver.enclosingNamespace(call);
  const singleton = selfKind(call) === "singleton";
  if (ns && ctx.resolver.undefines(ns, method, singleton)) return undefined;
  // A class answers `new` itself, before any top-level def of that name.
  const made = constructors(ctx, uri, call);
  if (made) return settled(made, uri);
  const own = ownMethods(ctx, call, method);
  if (own.length > 0) return settled(own, uri);
  const added = reachable(
    ctx,
    ns || "Object",
    singleton,
    method,
  );
  if (added.length > 0) {
    return onlyOwner(
      added.filter((d) => d.container === added[0]!.container),
      uri,
    );
  }
  const top = (ctx.ws.defs.get(method) ?? []).filter(isTopLevel);
  const here = top.filter((d) => d.uri === uri);
  // A later def in the same file replaces an earlier one.
  if (here.length > 0) return here.at(-1);
  return top.length === 1 ? top[0] : undefined;
};

export const formatType = (type: string): string => typeArms(type).join(", ");

const arity = (sig: YardSig) => {
  const params = sig.params.filter((p) => !p.label.startsWith("&"));
  return {
    rest: params.some((p) => p.rest),
    required: params.filter((p) => !p.rest && !p.optional).length,
    optional: params.filter((p) => p.optional).length,
  };
};

const fits = (sig: YardSig, count: number): boolean => {
  const { rest, required, optional } = arity(sig);
  return count >= required && (rest || count <= required + optional);
};

/** True when the overload has a parameter for `count` arguments. */
const holds = (sig: YardSig, count: number): boolean => {
  const { rest, required, optional } = arity(sig);
  return rest || count <= required + optional;
};

/** How many arguments are written, and the index of the one being typed. An
 * overload with no keyword parameters takes trailing `k: v` pairs as one
 * hash. `&blk` fills no parameter. */
const argumentCounts = (sig: YardSig, call: Node, pos: Pos) => {
  const list = argumentsOf(call).filter((a) =>
    a.node.type !== "block_argument"
  );
  const keywords = sig.params.some((p) =>
    ["keyword", "keyrest"].includes(paramKind(p.label))
  );
  const hash = keywords
    ? undefined
    : list.find((a) => isHashArgument(a.node))?.index;
  const typed = typedIndex(call, pos);
  const onBlock = argumentAt(call, pos)?.type === "block_argument";
  return {
    written: hash === undefined ? list.length : hash + 1,
    typed: onBlock ? 0 : Math.min(typed, hash ?? typed),
  };
};

/** True when the word the cursor is on reads nothing and starts a keyword of
 * this overload, where a keyword may be written. */
const beginsKeyword = (
  sig: YardSig,
  call: Node,
  pos: Pos,
  known: (word: Node) => boolean,
): boolean => {
  const word = wordAt(call, pos);
  if (!word || known(word)) return false;
  const labels = sig.params.map((p) => p.label);
  const slot = positionalSlot(labels.map(paramKind), typedIndex(call, pos));
  if (slot !== undefined && !skippable(labels, slot)) return false;
  const written = argumentsOf(call).flatMap((a) => keywordOf(a.node) ?? []);
  return declaredKeywords(sig).some((k) =>
    k.startsWith(word.text) && !written.includes(k)
  );
};

const declaredKeywords = (sig: YardSig): string[] =>
  sig.params.flatMap((p) =>
    paramKind(p.label) === "keyword"
      ? [p.label.slice(0, p.label.indexOf(":"))]
      : []
  );

/** False when an overload with keywords has no parameter for one of the
 * positional arguments written: `move(1, |)` is not `move(point:, speed:)`. */
const takesPositionals = (
  sig: YardSig,
  call: Node,
  pos: Pos,
  known: (word: Node) => boolean,
): boolean => {
  const kinds = sig.params.map((p) => paramKind(p.label));
  if (!kinds.includes("keyword") && !kinds.includes("keyrest")) return true;
  const half = beginsKeyword(sig, call, pos, known) ? wordAt(call, pos) : null;
  return argumentsOf(call).every(({ node, index }) =>
    isHashArgument(node) || node.id === half?.id ||
    node.type === "block_argument" || node.type === "splat_argument" ||
    positionalSlot(kinds, index) !== undefined
  );
};

/** The overloads the written keywords point to: those declaring every name,
 * else those whose `**` takes the rest, else none. A half-typed keyword counts
 * as one. */
const namedBy = (
  overloads: YardSig[],
  call: Node,
  pos: Pos,
  known: (word: Node) => boolean,
): YardSig[] => {
  const names = argumentsOf(call).flatMap((a) => keywordOf(a.node) ?? []);
  const begun = overloads.filter((sig) => beginsKeyword(sig, call, pos, known));
  if (!names.length) return begun;
  const pool = begun.length ? begun : overloads;
  const all = pool.filter((sig) =>
    names.every((n) => declaredKeywords(sig).includes(n))
  );
  if (all.length) return all;
  const open = pool.filter((sig) =>
    sig.params.some((p) => paramKind(p.label) === "keyrest")
  );
  return open.length ? open : begun;
};

/** The overload for the argument being typed. `move(1, |)` is typing a second
 * argument, so `move(point)` is out even though one argument is written. A
 * cursor past the last comma needs an overload with room for one more: when
 * exactly one has it, that is the one. Otherwise the written arguments
 * decide, among the overloads with room. Zero or several stay quiet. Before
 * that, a keyword overload with no place for a positional argument written is
 * out, and one overload the written keywords point to is the one. */
const pickOverload = (
  overloads: YardSig[],
  call: Node,
  pos: Pos,
  known: (word: Node) => boolean,
): YardSig | null => {
  const able = overloads.filter((sig) =>
    takesPositionals(sig, call, pos, known)
  );
  const named = namedBy(able.length ? able : overloads, call, pos, known);
  if (named.length === 1) return named[0]!;
  const pool = named.length ? named : able.length ? able : overloads;
  const room = pool.map((sig) => {
    const { written, typed } = argumentCounts(sig, call, pos);
    const more = typed >= written && typed > 0;
    return { sig, written, more, needed: more ? typed + 1 : written };
  }).filter((o) => holds(o.sig, o.needed));
  // Alone with room: for the argument being typed, or because the others
  // cannot take a positional argument written here.
  const narrowed = able.length < overloads.length;
  if (room.length === 1 && (room[0]!.more || narrowed)) return room[0]!.sig;
  const fit = room.filter((o) => fits(o.sig, o.written));
  return fit.length === 1 ? fit[0]!.sig : null;
};

/** A parameter with its type, keeping the `*`, `**` or `&` it is written
 * with. */
const pieceOf = (
  name: string,
  label: string,
  type: string | undefined,
): string =>
  type
    ? `${/^[*&]*/.exec(label)![0]}${name.replace(/^[*&]+/, "")}: ${
      formatType(type)
    }`
    : label;

const renderUser = (
  ctx: Ctx,
  uri: string,
  target: Def,
  call: Node,
  pos: Pos,
  head: string,
  /** The argument being typed, where `call` has no argument list to say. */
  argument?: number,
): unknown => {
  const { resolver } = ctx;
  const overloads = target.tags?.overloads ?? [];
  let pieces: string[];
  // The parameters as written: a typed piece no longer shows `*` or `:`.
  let written: string[];
  let ret: string | undefined;
  if (overloads.length) {
    const sig = argument === undefined
      ? pickOverload(overloads, call, pos, reads(ctx, uri, pos))
      : overloads.length === 1
      ? overloads[0]!
      : null;
    if (!sig) return null;
    pieces = sig.params.map((p) => pieceOf(p.name, p.label, p.type));
    written = sig.params.map((p) => p.label);
    ret = sig.returns;
  } else {
    const ruby = target.rubyParams ?? [];
    pieces = ruby.map((p) =>
      pieceOf(p.name, p.label, resolver.paramType(target, p.name)?.type)
    );
    written = ruby.map((p) => p.label);
    ret = resolver.returnType(target)?.type;
  }
  // `new` returns the instance, whatever `initialize` does.
  if (target.name === "initialize" && head !== "super") ret = undefined;

  const active = argument === undefined
    ? activeParameter(
      written,
      call,
      pos,
      reads(ctx, uri, pos),
      arrowKey(ctx, uri, pos),
    )
    : positionalSlot(written.map(paramKind), argument) ?? written.length;
  const arrow = ret ? ` → ${formatType(ret)}` : "";
  const doc = target.doc
    ? {
      documentation: {
        kind: "markdown",
        value: ctx.yard.render(target.doc, target.container ?? ""),
      },
    }
    : {};
  return {
    signatures: [{
      label: `${head}(${pieces.join(", ")})${arrow}`,
      ...doc,
      parameters: pieces.map((label) => ({ label })),
    }],
    activeSignature: 0,
    activeParameter: active,
  };
};

/** The method `super` reaches from `name` in this namespace: the nearest
 * copy above the namespace itself. Nothing when the workspace holds none. */
const superMethod = (
  ctx: Ctx,
  uri: string,
  call: Node,
  name: string,
): Def | undefined => {
  const kind = selfKind(call);
  const ns = ctx.resolver.enclosingNamespace(call);
  if (!ns || kind === "skip") return undefined;
  const singleton = kind === "singleton";
  // Modules prepended to the namespace come before it, so `super` in the
  // namespace's own method never reaches them.
  const before = singleton ? [] : ctx.resolver.ancestors(ns);
  const skipped = new Set([ns, ...before.slice(0, before.indexOf(ns))]);
  const above = ctx.resolver.methodsOf(ns, { singleton }).filter((d) =>
    d.name === name && !skipped.has(d.container ?? "")
  );
  return settled(
    above.filter((d) => d.container === above[0]!.container),
    uri,
  );
};

const superSignature = (
  ctx: Ctx,
  uri: string,
  call: Node,
  pos: Pos,
): unknown => {
  const name = enclosingMethod(call)?.childForFieldName("name")?.text;
  const def = name ? superMethod(ctx, uri, call, name) : undefined;
  return def ? renderUser(ctx, uri, def, call, pos, "super") : null;
};

/** The project method that a call of `method` on `recv` at `call` runs. */
const memberDef = (
  ctx: Ctx,
  uri: string,
  call: Node,
  recv: Node,
  method: string,
): Def | undefined => {
  const { resolver } = ctx;
  const bare = unwrapParens(recv) ?? recv;
  // `(Game)::Host` and `(Foo::Bar)` name that class. `Game::(Host)` is a call.
  // `HERO = Player.new` is an instance.
  const at = resolver.receiverClass(uri, recv);
  if (bare.type === "self") return selfMethod(ctx, uri, call, method);
  const guess = at?.singleton ? null : resolver.receiverType(uri, recv);
  let own: Def | undefined;
  if (at?.singleton) {
    own = settled(
      constructors(ctx, uri, call) ??
        resolver.nearestMethods(at.cls, method, true),
      uri,
    );
  } else {
    const arms = guess?.classes ?? (guess?.class ? [guess.class] : []);
    const found: Def[] = [];
    for (const cls of arms) {
      if (!cls || CORE_CLASSES.has(cls)) continue;
      const copies = resolver.nearestMethods(cls, method);
      if (copies.length === 0) continue;
      const hit = settled(copies, uri);
      if (!hit) return undefined;
      found.push(hit);
    }
    if (new Set(found).size === 1) own = found[0];
  }
  const one = (resolver.receiverType(uri, recv)?.classes?.length ?? 1) === 1;
  if (own || !one || method === "new") return own;
  // What hover finds past the class itself: `K.include M`, `obj.extend(M)`.
  return onlyOwner(
    reached(ctx, uri, call.childForFieldName("method"), method) ?? [],
    uri,
  );
};

const userSignature = (
  ctx: Ctx,
  uri: string,
  call: Node,
  receiver: string,
  recv: Node,
  method: string,
  pos: Pos,
): unknown => {
  const def = memberDef(ctx, uri, call, recv, method);
  return def
    ? renderUser(ctx, uri, def, call, pos, `${receiver}.${method}`)
    : null;
};
