import { nodeRange } from "../analyze.ts";
import { constantPath } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Def, Loc, Pos, Range } from "../types.ts";
import type { Ctx } from "./ctx.ts";
import { knownMissing } from "./reach.ts";

export const definition = (ctx: Ctx, uri: string, pos: Pos): Loc[] => {
  const { ws, resolver } = ctx;
  const word = resolver.wordAt(uri, pos);
  if (!word) return [];
  const local = resolver.resolveLocal(uri, pos, word);
  if (local) return [{ uri, range: nodeRange(local.node) }];

  // A bare constant jumps only where Ruby's lexical lookup would reach it
  // (enclosing namespaces, then top-level) — not an unrelated namespace that
  // shares the name.
  const node = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  if (node?.type === "constant") {
    const parent = node.parent;
    // `A::QUX` and the `Bar` of `class Foo::Bar` (stored under `Foo::Bar`)
    // resolve as the whole path. A bare constant stays lexical. The left-hand
    // scope of a path keeps the old homonym lookup.
    if (
      parent?.type === "scope_resolution" &&
      parent.childForFieldName("name")?.id === node.id
    ) {
      // `Game::(Host)::Player` is a call in the path, not `Game::Host::Player`.
      const path = constantPath(parent);
      if (!path) return [];
      const def = resolver.resolveConst(
        path,
        resolver.lexicalScopes(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
    if (parent?.type !== "scope_resolution") {
      const def = resolver.resolveConst(
        word,
        resolver.lexicalScopes(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
  }

  // `recv.word` where recv's whole chain is visible and lacks `word`: no
  // same-named method elsewhere stands in (hover agrees).
  const call = node?.parent?.type === "call" &&
      node.parent.childForFieldName("method")?.id === node.id
    ? node.parent
    : null;
  const recv = call?.childForFieldName("receiver");
  if (recv && knownMissing(ctx, uri, recv, word)) return [];

  const found = (ws.defs.get(word) ?? []).filter((d) =>
    !resolver.outOfReach(uri, node, d)
  );

  let narrowed = found;
  if (found.length > 1) {
    // A one-hop inferred receiver type filters candidates to that class chain,
    // ahead of the enclosing-class/superclass/same-file tiers.
    const typed = receiverNarrow(ctx, uri, pos, word);
    narrowed = typed ?? resolver.contextCandidates(uri, pos, found) ?? found;
  }
  return uniquePlaces(narrowed).map(({ uri, range }) => ({ uri, range }));
};

/** The defs less any at the place of an earlier one: `module_function :a`
 * makes a second method of the one `def a`. */
export const uniquePlaces = (defs: Def[]): Def[] => {
  const seen = new Set<string>();
  return defs.filter(({ uri, range: { start } }) => {
    const at = `${start.line}:${start.character}:${uri}`;
    return !seen.has(at) && !!seen.add(at);
  });
};

// When `word` is the method of a call `recv.word`, type `recv` one hop and keep
// the defs Ruby dispatches to: `callTargets`, the same path hover reads, so the
// two agree. null when nothing types (fall through to the context tiers).
const receiverNarrow = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  word: string,
): Def[] | null => {
  const { ws, resolver } = ctx;
  const node = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  const call = node?.parent?.type === "call" &&
      node.parent.childForFieldName("method")?.id === node.id
    ? node.parent
    : null;
  const recv = call?.childForFieldName("receiver");
  if (!recv) return null;
  const targets = resolver.callTargets(uri, recv, word);
  return targets.length > 0 ? targets : null;
};

export const references = (ctx: Ctx, uri: string, pos: Pos): Loc[] => {
  const { ws, resolver } = ctx;
  const cursor = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  const word = resolver.wordAt(uri, pos) ?? operatorToken(cursor);
  if (!word) return [];
  const global = word.startsWith("$");

  // An operator's text is everywhere (`|` of block parameters), so its
  // references come from the tree: definitions and the syntax that calls it.
  if (!global && !/\w/.test(word)) {
    return operatorReferences(ws, operatorAtCursor(cursor, word));
  }
  const name = global ? word : nameAtCursor(cursor, word);
  if (!global && name.endsWith("=")) return setterReferences(ws, name);

  // A local's references live inside its method, not across the workspace.
  const local = resolver.resolveLocal(uri, pos, name);
  const scope = local
    ? {
      uri,
      from: local.method.startPosition.row,
      to: local.method.endPosition.row,
    }
    : null;

  const out: Loc[] = [];
  // `?` and `!` are part of a name, except the `!` of `a!=b`. A global ends at
  // its last word character; `$!` is complete as written. `\b` never matches
  // after `?` or `!`.
  const after = global
    ? /\w$/.test(name) ? "(?!\\w)" : ""
    : name.endsWith("!")
    ? "(?!=(?!=))"
    : name.endsWith("?")
    ? ""
    : "(?![\\w?]|!(?!=))";
  const pattern = new RegExp(
    `${global ? "" : "(?<!\\w)"}${escapeRegExp(name)}${after}`,
    "g",
  );
  for (const fileUri of ws.fileUris()) {
    if (scope && fileUri !== scope.uri) continue;
    const root = ws.fileTree(fileUri)?.rootNode;
    const lines = (ws.fileText(fileUri) ?? "").split("\n");
    for (let line = 0; line < lines.length; line++) {
      if (scope && (line < scope.from || line > scope.to)) continue;
      for (const match of lines[line].matchAll(pattern)) {
        const start = match.index!;
        // `recv.name = v`, `def name=` and `:name=` are the setter `name=`.
        if (!global && /\w$/.test(name)) {
          const node = root?.descendantForPosition({
            row: line,
            column: start,
          });
          if (node && writesOnly(node, name)) continue;
        }
        out.push({
          uri: fileUri,
          range: {
            start: { line, character: start },
            end: { line, character: start + name.length },
          },
        });
      }
    }
  }
  return out;
};

const escapeRegExp = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `node` is the method of `recv.name = v` or `recv.name, x = v`. */
const isWriteTarget = (node: Node): boolean => {
  const call = node.parent;
  if (
    call?.type !== "call" ||
    call.childForFieldName("method")?.id !== node.id ||
    call.childForFieldName("arguments")
  ) {
    return false;
  }
  const parent = call.parent;
  return parent?.type === "left_assignment_list" ||
    (parent?.type === "assignment" &&
      parent.childForFieldName("left")?.id === call.id);
};

/** This occurrence of `name` names `name=` and never reads `name`. */
const writesOnly = (node: Node, name: string): boolean =>
  node.parent?.type === "setter" ||
  (node.type === "simple_symbol" && node.text === `:${name}=`) ||
  isWriteTarget(node);

/** `wordAt` reads characters. Where the tree splits the name differently —
 * `def name=`, `:name=`, `a.name, b = v` — follow the tree. */
const nameAtCursor = (node: Node | null | undefined, word: string): string => {
  if (!node) return word;
  if (node.parent?.type === "setter") return node.parent.text;
  if (node.type === "simple_symbol" && node.text === `:${word}=`) {
    return `${word}=`;
  }
  if (!word.endsWith("=") && isWriteTarget(node)) return `${word}=`;
  return word;
};

/** `:name` handed to `attr_writer` or `attr_accessor`, which defines `name=`. */
const declaresWriter = (symbol: Node): boolean => {
  const list = symbol.parent;
  const method = list?.type === "argument_list"
    ? list.parent?.childForFieldName("method")?.text
    : undefined;
  return method === "attr_writer" || method === "attr_accessor";
};

/** Definitions of `name=`, `recv.name = v`, and `recv.name += v`, which both
 * reads and writes. */
const setterReferences = (ws: Ctx["ws"], name: string): Loc[] => {
  const base = name.slice(0, -1);
  const out: Loc[] = [];
  for (const uri of ws.fileUris()) {
    const root = ws.fileTree(uri)?.rootNode;
    if (!root) continue;
    for (
      const n of root.descendantsOfType(["setter", "simple_symbol", "call"])
    ) {
      if (!n) continue;
      if (n.type === "setter") {
        if (n.text === name) out.push({ uri, range: nodeRange(n) });
      } else if (n.type === "simple_symbol") {
        if (
          n.text === `:${name}` || (n.text === `:${base}` && declaresWriter(n))
        ) {
          out.push({ uri, range: afterColon(n) });
        }
      } else {
        const method = n.childForFieldName("method");
        if (method?.text !== base) continue;
        const compound = n.parent?.type === "operator_assignment" &&
          n.parent.childForFieldName("left")?.id === n.id;
        if (compound || isWriteTarget(method)) {
          out.push({ uri, range: nodeRange(method) });
        }
      }
    }
  }
  return out;
};

const afterColon = (symbol: Node): Range => {
  const { start, end } = nodeRange(symbol);
  return { start: { ...start, character: start.character + 1 }, end };
};

/** `~@` and `!@` are other spellings of `~` and `!`. */
const operatorName = (written: string): string =>
  written === "~@" || written === "!@" ? written[0] : written;

const UNARY: Record<string, string> = {
  "-": "-@",
  "+": "+@",
  "!": "!",
  "not": "!",
  "~": "~",
};

// Control flow, not methods.
const NOT_METHODS = new Set(["&&", "||", "and", "or"]);

/** The method an operator under the cursor names. `-x` calls `-@`. */
const operatorAtCursor = (
  node: Node | null | undefined,
  word: string,
): string => {
  const parent = node?.parent;
  if (node?.type === "operator") return operatorName(node.text);
  if (parent?.type === "operator") return operatorName(parent.text);
  if (parent?.type === "unary") return UNARY[word] ?? word;
  return word;
};

/** The operator method a token names where `wordAt` reads no word: the `+=`
 * of `a += 1` (and `a[2] += 1`) calls `+`, and `&:+` names `+`. */
const operatorToken = (node: Node | null | undefined): string | null => {
  if (!node) return null;
  const parent = node.parent;
  if (
    parent?.type === "operator_assignment" &&
    parent.childForFieldName("operator")?.id === node.id
  ) {
    const name = node.text.slice(0, -1);
    return name && !NOT_METHODS.has(name) ? name : null;
  }
  if (node.type === "simple_symbol" && /^:[^\w"'@$]+$/.test(node.text)) {
    return operatorName(node.text.slice(1));
  }
  return null;
};

/** Operator methods this node defines, names, or calls. */
const operatorSites = (node: Node): { name: string; range: Range }[] => {
  const site = (name: string, range = nodeRange(node)) => [{ name, range }];
  switch (node.type) {
    case "operator":
      return site(operatorName(node.text));
    case "simple_symbol":
      return site(operatorName(node.text.slice(1)), afterColon(node));
    case "binary": {
      const op = node.childForFieldName("operator");
      return op && !NOT_METHODS.has(op.text)
        ? site(op.text, nodeRange(op))
        : [];
    }
    case "unary": {
      const op = node.child(0);
      const name = op && UNARY[op.text];
      const operand = node.childForFieldName("operand")?.type;
      // `-1` is a literal.
      const literal = (name === "-@" || name === "+@") &&
        (operand === "integer" || operand === "float");
      return op && name && !literal ? site(name, nodeRange(op)) : [];
    }
    case "operator_assignment": {
      const op = node.childForFieldName("operator");
      const name = op?.text.slice(0, -1);
      if (!op || !name || NOT_METHODS.has(name)) return [];
      const { start, end } = nodeRange(op);
      return site(name, {
        start,
        end: { ...end, character: end.character - 1 },
      });
    }
    case "element_reference": {
      let open: Node | null = null;
      for (let i = 0; i < node.childCount && !open; i++) {
        if (node.child(i)!.type === "[") open = node.child(i);
      }
      if (!open) return [];
      const range = { start: nodeRange(open).start, end: nodeRange(node).end };
      const parent = node.parent;
      const isLeft = parent?.childForFieldName("left")?.id === node.id;
      if (parent?.type === "operator_assignment" && isLeft) {
        return [{ name: "[]", range }, { name: "[]=", range }];
      }
      const written = parent?.type === "left_assignment_list" ||
        (parent?.type === "assignment" && isLeft);
      return site(written ? "[]=" : "[]", range);
    }
    default:
      return [];
  }
};

const operatorReferences = (ws: Ctx["ws"], name: string): Loc[] => {
  const out: Loc[] = [];
  for (const uri of ws.fileUris()) {
    const root = ws.fileTree(uri)?.rootNode;
    if (!root) continue;
    const nodes = root.descendantsOfType([
      "operator",
      "simple_symbol",
      "binary",
      "unary",
      "operator_assignment",
      "element_reference",
    ]);
    for (const node of nodes) {
      if (!node) continue;
      for (const site of operatorSites(node)) {
        if (site.name === name) out.push({ uri, range: site.range });
      }
    }
  }
  return out.sort((a, b) =>
    a.uri === b.uri
      ? a.range.start.line - b.range.start.line ||
        a.range.start.character - b.range.start.character
      : 0
  );
};
