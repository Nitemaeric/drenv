import {
  CORE_CLASSES,
  hashLiteralKeys,
  literalCoreClass,
  unwrapParens,
} from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Pos } from "../types.ts";
import type { Ctx } from "./ctx.ts";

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

  const chain = prefix.match(
    /([A-Za-z_][\w.]*)(?:&\.|\.)\s*[\p{L}\p{N}_?!]*$/u,
  )?.[1];
  if (chain) {
    const entries = engine.api.get(chain);
    if (entries) {
      return entries.map((e) => ({
        label: e.label,
        kind: 2, // Method
        detail: e.signature,
        documentation: { kind: "markdown", value: e.doc },
      }));
    }
  }

  const cls = engine.literalClass(prefix);
  if (cls) return completeCore(cls);

  // One-hop typed receiver: `enemies = []` → `enemies.` completes Array;
  // `@anim = Klass.new` → `@anim.` completes the class's methods (inherited too);
  // `h = { f: 1 }` → `h.` completes the hash's keys (DragonRuby dot-access) too.
  const rawRecv = receiverNode(ctx, uri, pos, prefix);
  const recv = rawRecv && expressionOf(rawRecv);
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
      const q = resolver.resolveConstName(
        recv.text,
        resolver.enclosingNamespace(recv),
      );
      return q ? methodCompletions(ctx, q, true) : [];
    }
    // A member access on a receiver we can't type gets no completions — never
    // the bare-identifier list below (every class/method name), which is
    // meaningless after a dot.
    return [];
  }

  // Bare identifier (no receiver): only what Ruby could actually reach here —
  // locals in scope, methods on `self` (the enclosing class chain) or defined
  // at top level, and constants. NOT every method name in the workspace: a
  // bare call can't reach an unrelated class's method.
  const node = here;
  const selfChain = node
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
    const reachableMethod = locs.some((l) =>
      l.kind === "method" && !l.singleton &&
      (!l.container || selfChain.has(l.container))
    );
    if (!isConst && !reachableMethod) continue;

    const docs = [...new Set(locs.map((l) => l.doc).filter(Boolean))];
    const documented = locs.find((l) => l.doc);
    items.push({
      label: name,
      kind: isConst ? 7 : 3, // Class : Function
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
  for (const mod of ["Geometry", "Easing"]) {
    if (engine.api.has(mod)) items.push({ label: mod, kind: 9 }); // Module
  }
  return items;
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
  const dot = prefix.match(/(?:&\.|\.)\s*[\p{L}\p{N}_?!]*$/u);
  if (!dot) return null;
  const dotCol = pos.character - dot[0].length;
  if (dotCol < 0) return null;

  // A receiver on the previous line (`<<EOF` / `EOF` / `.each`) does not end
  // on this line. The call that owns the method after this dot does.
  if (dotCol === 0) {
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
    return null;
  }

  let node: Node | null = tree.rootNode.descendantForPosition({
    row: pos.line,
    column: dotCol - 1,
  });
  // Climb to the whole receiver when it ends exactly at the dot
  // (`camera.ui.` → the call, `%w[a].` → the array, `(Klass).` → the parens).
  // The completion call itself ends after the dot, so it is not climbed.
  while (
    node?.parent &&
    node.parent.endPosition.row === pos.line &&
    node.parent.endPosition.column === dotCol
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

type SelfKind = "instance" | "singleton" | "skip";

/** Whether `self` at this node is the instance or the class. Mirrors the
 * indexer's mode walk: a `class << self` inside an instance method, and
 * `def self` inside `class << self`, are not the enclosing class. */
const selfKind = (selfNode: Node): SelfKind => {
  const chain: Node[] = [];
  for (let p = selfNode.parent; p; p = p.parent) chain.push(p);
  chain.reverse();
  let mode: "instance" | "singleton" | "body" | "skip" = "instance";
  let kind: SelfKind = "instance";
  for (const n of chain) {
    if (
      (n.type === "class" || n.type === "module") &&
      n.childForFieldName("name")
    ) {
      mode = "instance";
      kind = "singleton";
    } else if (n.type === "singleton_class") {
      const value = unwrapParens(
        n.childForFieldName("value") ?? n.namedChild(0),
      );
      mode = value?.type === "self" && mode === "instance"
        ? "singleton"
        : "skip";
      kind = mode === "singleton" ? "singleton" : "skip";
    } else if (n.type === "method") {
      kind = mode === "singleton"
        ? "singleton"
        : mode === "instance" || mode === "body"
        ? "instance"
        : "skip";
      mode = mode === "singleton"
        ? "instance"
        : mode === "instance" || mode === "body"
        ? "body"
        : "skip";
    } else if (n.type === "singleton_method") {
      // `def ((self)).m` is the same class method as `def self.m`.
      const classMethod =
        unwrapParens(n.childForFieldName("object"))?.type === "self" &&
        mode === "instance";
      kind = classMethod ? "singleton" : "skip";
    }
  }
  return kind;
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
