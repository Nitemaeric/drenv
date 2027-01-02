import { CORE_CLASSES, coreOwners } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Def } from "../types.ts";
import type { Ctx } from "./ctx.ts";

// Ruby's implicit roots. A method the project defines on one of these is on
// every object, so it is never "missing".
const ROOTS = new Set(["Object", "Kernel", "BasicObject"]);

// Body text that can add methods the index does not see.
const DYNAMIC =
  /\b(?:method_missing|respond_to_missing|define_method|define_singleton_method|alias_method|alias|attr_gtk|attr_dr|class_eval|module_eval|instance_eval|class_exec|module_exec|def_delegators?|delegate|included|extended|inherited|prepended|prepend)\b/;

/** `A::B::C` read as nested block scopes: `A::B::C`, `A::B`, `A`, top. */
const nested = (container: string): string[] => {
  const parts = container ? container.split("::") : [];
  const out: string[] = [];
  for (let i = parts.length; i > 0; i--) out.push(parts.slice(0, i).join("::"));
  return out;
};

/** Every `class` / `module` opening of the qualified namespace `ns`. */
const openingsOf = (ctx: Ctx, ns: string): Def[] => {
  const short = ns.split("::").pop()!;
  return (ctx.ws.defs.get(short) ?? []).filter((d) =>
    (d.kind === "class" || d.kind === "module") &&
    (d.container ? `${d.container}::${short}` : short) === ns
  );
};

/** The `class` / `module` node a namespace def names. */
const openingNode = (ctx: Ctx, def: Def): Node | null => {
  let node: Node | null = ctx.ws.fileTree(def.uri)?.rootNode
    .descendantForPosition({
      row: def.range.start.line,
      column: def.range.start.character,
    }) ?? null;
  while (node && node.type !== "class" && node.type !== "module") {
    node = node.parent;
  }
  return node;
};

/** True when every class and module `cls` can reach — superclasses, `include`
 * and `extend`, on every opening — is a workspace namespace the index fully
 * sees: none is an engine or core class, every name resolves, and no body
 * uses `method_missing`, `define_method`, `attr_gtk`, `prepend` and the like.
 */
const closedChain = (ctx: Ctx, cls: string): boolean => {
  const { resolver } = ctx;
  const seen = new Set<string>();
  const work = [cls];
  while (work.length > 0) {
    const ns = work.pop()!;
    if (seen.has(ns)) continue;
    seen.add(ns);
    if (CORE_CLASSES.has(ns) || ROOTS.has(ns)) return false;
    const openings = openingsOf(ctx, ns);
    if (openings.length === 0) return false;
    for (const def of openings) {
      const node = openingNode(ctx, def);
      if (!node || DYNAMIC.test(node.text)) return false;
      const scopes = [ns, ...(def.cref ?? nested(def.container ?? ""))];
      for (const mod of [...def.includes ?? [], ...def.extends ?? []]) {
        const q = resolver.resolveConstName(mod, scopes);
        if (!q) return false;
        work.push(q);
      }
      // `class K < Struct.new(:a)` has a superclass that is not a name.
      const superNode = node.childForFieldName("superclass");
      if (superNode && !def.superclass) return false;
      if (def.superclass) {
        const q = resolver.resolveConstName(
          def.superclass,
          def.superclassCref ?? nested(def.container ?? ""),
        );
        if (!q) return false;
        work.push(q);
      }
    }
  }
  return true;
};

/** The project's defs of `word` on a core class: reopened (`class Hash`), on
 * a module it mixes in, or on every object. */
const onCoreClass = (ctx: Ctx, cls: string, word: string): Def[] => {
  for (const owner of [...coreOwners(cls), "Object", "Kernel"]) {
    const own = ctx.resolver.nearestMethods(owner, word);
    if (own.length > 0) return own;
  }
  return (ctx.ws.defs.get(word) ?? []).filter((d) =>
    d.kind === "method" && !d.singleton && !d.container
  );
};

/** The project's defs the call `recv.word` dispatches to, for hover and
 * definition. Empty when it is known to reach none: `recv` is a core value
 * and the project does not add `word` to its class, or a workspace class
 * whose whole chain the index sees (`closedChain`), without `word` on either
 * side or on `Object` / `Kernel`. Null when that is not known, so the match by
 * name may stand in: the receiver does not type, is `nil` (where a variable
 * starts) or one of several classes, or its chain is open. */
export const reached = (
  ctx: Ctx,
  uri: string,
  recv: Node,
  word: string,
): Def[] | null => {
  const { resolver, ws } = ctx;
  const at = resolver.receiverClass(uri, recv);
  if (!at) return null;
  const union = (resolver.receiverType(uri, recv)?.classes?.length ?? 1) > 1;
  if (CORE_CLASSES.has(at.cls) && !at.singleton) {
    return union || at.cls === "NilClass"
      ? null
      : onCoreClass(ctx, at.cls, word);
  }
  const targets = resolver.callTargets(uri, recv, word);
  if (targets.length > 0) return targets;
  if (union || CORE_CLASSES.has(at.cls)) return null;
  if (
    (ws.defs.get(word) ?? []).some((d) =>
      d.kind === "method" && ROOTS.has(d.container ?? "")
    )
  ) {
    return null;
  }
  return closedChain(ctx, at.cls) ? [] : null;
};
