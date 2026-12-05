import {
  constantPath,
  CORE_CLASSES,
  hashLiteralKeys,
  literalCoreClass,
  selfKind,
  unwrapParens,
} from "../resolve.ts";
import type { Node, Tree } from "../ruby.ts";
import type { Pos } from "../types.ts";
import type { Ctx } from "./ctx.ts";
import { engineChain, ownStatement } from "./engine-receiver.ts";

export const completion = (ctx: Ctx, uri: string, pos: Pos): unknown[] => {
  const { ws, resolver, yard, engine } = ctx;
  const line = (ws.fileText(uri) ?? "").split("\n")[pos.line] ?? "";
  const prefix = line.slice(0, pos.character);
  const here = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  // Comments and string bodies are not code. `#{enemies.}` is.
  if (here && inLiteralOrComment(here)) return [];

  const completeCore = (cls: string): unknown[] => {
    const docs = engine.methodDocs(cls);
    const labels = new Set(engine.coreMethods(cls) ?? []);
    for (const name of docs?.keys() ?? []) labels.add(name);
    return [...labels].map((label) => ({
      label,
      kind: 2, // Method
      documentation: {
        kind: "markdown",
        value: docs?.get(label) ?? `mruby \`${cls}#${label}\``,
      },
    }));
  };

  // `@`/`@@` sigil: instance or class variables of the enclosing class chain.
  // The edit range spans the sigil so clients whose word pattern stops at `@`
  // still filter and replace the whole name.
  // `$@` is a global. The `@` is not an ivar sigil.
  const sigil = prefix.match(/(?<![\w@$])(@@?)\w*$/);
  if (sigil) {
    const start = pos.character - sigil[0].length;
    const kind = sigil[1] === "@@" ? "class_variable" : "instance_variable";
    return resolver.variablesInScope(uri, pos, kind).map((name) => ({
      label: name,
      kind: 6, // Variable
      filterText: name,
      textEdit: {
        range: { start: { line: pos.line, character: start }, end: pos },
        newText: name,
      },
    }));
  }

  // Engine receiver (`args.outputs.`, `$args.`, `@args.inputs.`, `Geometry.`,
  // `attr_gtk`'s `outputs.`): the same test hover uses, on the receiver node.
  const rawRecv = receiverNode(ctx, uri, pos, prefix);
  const recv = rawRecv && ownStatement(expressionOf(rawRecv));
  const chain = recv ? engineChain(ctx, uri, recv) : null;
  const entries = chain ? engine.api.get(chain) : undefined;
  if (chain && entries) {
    const items: unknown[] = entries.map((e) => ({
      label: e.label,
      kind: 2, // Method
      detail: e.signature,
      documentation: { kind: "markdown", value: e.doc },
    }));
    // The project can reopen an engine module (`module Geometry; def
    // self.my_helper`). Those methods are on the same receiver.
    if (/^[A-Z]\w*$/.test(chain)) {
      const seen = new Set(entries.map((e) => e.label));
      for (const item of methodCompletions(ctx, chain, true)) {
        if (!seen.has((item as { label: string }).label)) items.push(item);
      }
    }
    return items;
  }

  const cls = engine.literalClass(prefix);
  if (cls) return completeCore(cls);

  // One-hop typed receiver: `enemies = []` → `enemies.` completes Array;
  // `@anim = Klass.new` → `@anim.` completes the class's methods (inherited too);
  // `h = { f: 1 }` → `h.` completes the hash's keys (DragonRuby dot-access) too.
  if (recv) {
    const lit = literalCoreClass(recv);
    const guess = lit
      ? { class: lit, keys: recv.type === "hash" ? hashLiteralKeys(recv) : [] }
      : resolver.receiverType(uri, recv);
    if (guess?.class) {
      const keyItems = (guess.keys ?? []).map((key) => ({
        label: key,
        kind: 5, // Field
        detail: "hash key",
      }));
      // A comma union completes every arm. One label per name. Core arms
      // (`Array<T>`, `Hash{K => V}`) use the core table, not the parameter.
      if ("classes" in guess && guess.classes && guess.classes.length > 1) {
        const seen = new Set<string>();
        const items: unknown[] = [...keyItems];
        for (const cls of guess.classes) {
          const part = CORE_CLASSES.has(cls)
            ? completeCore(cls)
            : methodCompletions(ctx, cls, false);
          for (const item of part as { label: string }[]) {
            if (seen.has(item.label)) continue;
            seen.add(item.label);
            items.push(item);
          }
        }
        return items;
      }
      if (CORE_CLASSES.has(guess.class)) {
        return [...keyItems, ...completeCore(guess.class)];
      }
      const typed = methodCompletions(ctx, guess.class, false);
      if (keyItems.length > 0 || typed.length > 0) {
        return [...keyItems, ...typed];
      }
    }
    // `self` in an instance method is the instance. In a class method,
    // `class << self` method, or the class body it is the class.
    if (recv.type === "self") return completeSelf(ctx, recv);
    // `Factory.` / `Game::Player.` / `(Klass).` — singleton methods.
    // The same def bit as `factory.`; there is not a second list.
    if (recv.type === "constant" || recv.type === "scope_resolution") {
      const path = constantPath(recv);
      const q = path
        ? resolver.resolveConstName(path, resolver.lexicalScopes(recv))
        : null;
      return q ? methodCompletions(ctx, q, true) : [];
    }
    // A member access on a receiver we can't type gets no completions — never
    // the bare-identifier list below (every class/method name), which is
    // meaningless after a dot.
    return [];
  }

  // After a dot with nothing before it (a blank line ends the statement).
  if (AFTER_DOT.test(prefix)) return [];

  // Bare identifier (no receiver): only what Ruby could actually reach here —
  // locals in scope, methods on `self` (the enclosing class chain) or defined
  // at top level, and constants. NOT every method name in the workspace: a
  // bare call can't reach an unrelated class's method.
  const node = here;
  // Class methods, the eigenclass, and the class body call singleton methods.
  // Instance methods keep the instance list. `class << other` reaches neither.
  const kind = node ? selfKind(node) : "instance";
  const selfChain = node && kind === "instance"
    ? new Set(resolver.ancestors(resolver.enclosingNamespace(node)))
    : new Set<string>();

  const items: unknown[] = resolver.localsInScope(uri, pos).map((name) => ({
    label: name,
    kind: 6, // Variable
  }));

  for (const [name, locs] of ws.defs) {
    // Classes/modules are referenceable by name; methods only when reachable
    // on self or from the top level (container-less), and never singletons
    // (those are called as `Class.x`).
    const isConst = locs.some((l) => l.kind === "class" || l.kind === "module");
    const isValue = locs.some((l) => l.kind === "constant");
    const reachableMethod = kind === "instance" &&
      locs.some((l) =>
        l.kind === "method" && !l.singleton &&
        (!l.container || selfChain.has(l.container))
      );
    if (!isConst && !isValue && !reachableMethod) continue;

    const docs = [...new Set(locs.map((l) => l.doc).filter(Boolean))];
    const documented = locs.find((l) => l.doc);
    items.push({
      label: name,
      kind: isConst ? 7 : isValue ? 21 : 3, // Class : Constant : Function
      ...(docs.length === 1
        ? {
          documentation: {
            kind: "markdown",
            value: yard.render(docs[0]!, documented?.container ?? ""),
          },
        }
        : {}),
    });
  }
  if (node && kind === "singleton") {
    const ns = resolver.enclosingNamespace(node);
    // `extend` publishes the module's instance methods on this list.
    if (ns) items.push(...methodCompletions(ctx, ns, true));
  }
  for (const mod of ["Geometry", "Easing"]) {
    if (engine.api.has(mod)) items.push({ label: mod, kind: 9 }); // Module
  }
  return items;
};

/** Without the dot in the tree (blanked as dangling, or left in an ERROR),
 * the receiver's parents end at the dot too (`y = k.` is the assignment
 * `y = k`, `{ a: k. }` holds the pair `a: k`). A dot binds tighter than all of
 * them, so only a closing token, a chain link and a constant path are
 * climbed. */
const bindsToDot = (child: Node, parent: Node): boolean => {
  if (!child.isNamed) return true; // `)` `]` `}` `"` close their parent
  if (parent.type === "scope_resolution") return true;
  if (parent.type === "lambda") return child.type.endsWith("block");
  if (parent.type === "yield") return child.text.endsWith(")");
  if (parent.type !== "call") return false;
  if (parent.childForFieldName("method")?.id === child.id) return true;
  if (child.type === "argument_list") return child.text.endsWith(")");
  return child.type === "block" || child.type === "do_block";
};

/** A completion dot and the part of the method name typed after it. */
const AFTER_DOT = /(?:&\.|\.)\s*[\p{L}\p{N}_?!]*$/u;

/** Anonymous tokens an expression can end with. */
const CLOSER = /^(?:[)\]}"'`/]|end)$/;

/** The last token of the receiver of a dot at `row`, `column`. Ruby lets blank
 * space come between them, and, before a dot that starts its line, the line
 * above and any comment lines. A blank line ends the statement. Space follows
 * only what ends an expression: `x = .` has no receiver. */
const receiverTail = (
  tree: Tree,
  lines: string[],
  row: number,
  column: number,
): { node: Node; row: number; column: number } | null => {
  const at = (r: number, c: number) =>
    tree.rootNode.descendantForPosition({ row: r, column: c });
  let line = row;
  let end = lines[row]!.slice(0, column).trimEnd().length;
  while (end === 0) {
    const above = lines[--line]?.trimEnd();
    if (!above) return null;
    const last = at(line, above.length - 1);
    end = last?.type === "comment"
      ? above.slice(0, last.startPosition.column).trimEnd().length
      : above.length;
  }
  const node = at(line, end - 1);
  if (!node) return null;
  const spaced = line !== row || end !== column;
  if (spaced && !node.isNamed && !CLOSER.test(node.type)) return null;
  return { node, row: line, column: end };
};

// The receiver expression immediately before the completion dot. Returns the
// full call node for a chained receiver (`camera.ui`), else the identifier/ivar.
const receiverNode = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  prefix: string,
): Node | null => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;
  const dot = prefix.match(AFTER_DOT);
  if (!dot) return null;
  const dotCol = pos.character - dot[0].length;
  if (dotCol < 0) return null;

  // A receiver on an earlier line (`<<EOF` / `EOF` / `.each`) need not end
  // just above. The call that owns the method after this dot has it.
  if (!prefix.slice(0, dotCol).trim()) {
    let call: Node | null = tree.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    while (call) {
      if (call.type === "call") {
        const method = call.childForFieldName("method");
        const recv = call.childForFieldName("receiver");
        if (
          recv && method &&
          method.startPosition.row === pos.line &&
          method.startPosition.column >= dotCol &&
          method.startPosition.column <= pos.character
        ) {
          return recv;
        }
      }
      call = call.parent;
    }
  }

  const lines = (ctx.ws.fileText(uri) ?? "").split("\n");
  const tail = receiverTail(tree, lines, pos.line, dotCol);
  if (!tail) return null;
  let node = tail.node;
  // Climb to the whole receiver when it ends exactly at the dot
  // (`camera.ui.` → the call, `%w[a].` → the array, `(Klass).` → the parens).
  // The completion call itself ends after the dot, so it is not climbed. Nor
  // is anything looser than the dot: a blanked or unparsed dot (`{ a: k. }`)
  // leaves the pair, splat or brace block around `k` ending here too.
  while (
    node.parent &&
    bindsToDot(node, node.parent) &&
    node.parent.endPosition.row === tail.row &&
    node.parent.endPosition.column === tail.column
  ) {
    node = node.parent;
  }
  return node;
};

/** `(expr)` is the inner expression. A cursor on `)` is that list. */
const expressionOf = (node: Node): Node => {
  let cur = node;
  if (!cur.isNamed && cur.parent?.type === "parenthesized_statements") {
    cur = cur.parent;
  }
  return unwrapParens(cur) ?? cur;
};

/** True inside a comment or string, unless this node is interpolation code. */
const inLiteralOrComment = (node: Node): boolean => {
  for (let p: Node | null = node; p; p = p.parent) {
    if (p.type === "interpolation") return false;
    if (
      p.type === "comment" ||
      p.type === "string" ||
      p.type === "string_content" ||
      p.type === "heredoc_content" ||
      p.type === "heredoc_body"
    ) return true;
  }
  return false;
};

const completeSelf = (ctx: Ctx, selfNode: Node): unknown[] => {
  const kind = selfKind(selfNode);
  if (kind === "skip") return [];
  const ns = ctx.resolver.enclosingNamespace(selfNode);
  if (!ns) return [];
  return methodCompletions(ctx, ns, kind === "singleton");
};

// Instance (`singleton` false) or class methods of a workspace class, nearest
// ancestor first, including `include` / `extend`. `methodsOf` yields the same
// Def objects the index stores, so membership is the filter — one list.
const methodCompletions = (
  ctx: Ctx,
  qualified: string,
  singleton: boolean,
): unknown[] => {
  const { ws, yard } = ctx;
  const wanted = new Set(
    ctx.resolver.methodsOf(qualified, singleton ? { singleton: true } : {}),
  );
  const items: unknown[] = [];
  for (const [name, locs] of ws.defs) {
    const methods = locs.filter((l) => wanted.has(l));
    if (methods.length === 0) continue;
    const docs = [...new Set(methods.map((l) => l.doc).filter(Boolean))];
    const documented = methods.find((l) => l.doc);
    items.push({
      label: name,
      kind: 2, // Method
      ...(docs.length === 1
        ? {
          documentation: {
            kind: "markdown",
            value: yard.render(docs[0]!, documented?.container ?? ""),
          },
        }
        : {}),
    });
  }
  return items;
};
