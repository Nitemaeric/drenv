import { CORE_CLASSES } from "../resolve.ts";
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

/** True when the call `recv.word` is known to have no target: `recv` types to
 * one workspace class whose whole chain the index sees (`closedChain`), no
 * class in it defines `word` on either side, and the project does not define
 * `word` on `Object` / `Kernel`. Hover and definition then answer nothing
 * rather than a same-named method of an unrelated class. False whenever the
 * receiver does not type, so the match-by-name fallback still runs. */
export const knownMissing = (
  ctx: Ctx,
  uri: string,
  recv: Node,
  word: string,
): boolean => {
  const { resolver, ws } = ctx;
  const guess = resolver.receiverType(uri, recv);
  if (guess && "classes" in guess && (guess.classes?.length ?? 0) > 1) {
    return false;
  }
  const at = resolver.receiverClass(uri, recv);
  if (!at || CORE_CLASSES.has(at.cls)) return false;
  if (resolver.callTargets(uri, recv, word).length > 0) return false;
  if (
    (ws.defs.get(word) ?? []).some((d) =>
      d.kind === "method" && ROOTS.has(d.container ?? "")
    )
  ) {
    return false;
  }
  return closedChain(ctx, at.cls);
};
