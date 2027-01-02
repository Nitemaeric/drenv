import { CORE_CLASSES, coreOwners, isDeclared } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Def } from "../types.ts";
import {
  additions,
  CORE_MODULES,
  isTopLevel,
  place,
  ROOTS,
  type Side,
} from "./additions.ts";
import type { Ctx } from "./ctx.ts";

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

/** Where a call on `cls` finds its methods (`place`): the class or its
 * instances, up the superclasses, with what every opening mixes in, and the
 * roots every object has. `open` when the index does not see all of it: an
 * engine or core superclass, or a name that does not resolve. */
const reachOf = (
  ctx: Ctx,
  cls: string,
  singleton: boolean,
): { places: Set<string>; open: boolean } => {
  const { resolver } = ctx;
  const places = new Set<string>();
  for (const root of ROOTS) {
    places.add(place("instance", root)).add(place("macro", root));
    if (singleton) places.add(place("class", root));
  }
  for (const root of ["Module", "Class"]) {
    places.add(place("macro", root));
    if (singleton) places.add(place("instance", root));
  }
  let open = false;
  const work: [Side, string][] = [[singleton ? "class" : "instance", cls]];
  const follow = (
    side: Side,
    path: string,
    scopes: string | readonly string[],
  ) => {
    const q = resolver.resolveConstName(path, scopes);
    if (q) work.push([side, q]);
    else {
      const name = path.replace(/^::/, "");
      if (!ROOTS.has(name) && !CORE_MODULES.has(name)) open = true;
    }
  };
  while (work.length > 0) {
    const [side, ns] = work.pop()!;
    const key = place(side, ns);
    if (places.has(key)) continue;
    places.add(key);
    if (side === "hooked") continue;
    const openings = openingsOf(ctx, ns);
    if (CORE_CLASSES.has(ns) || openings.length === 0) open = true;
    for (const def of openings) {
      const scopes = [ns, ...(def.cref ?? nested(def.container ?? ""))];
      for (const mod of def.extends ?? []) {
        // `define_method` in a method of `mod` runs on this class.
        if (side === "class") follow("instance", mod, scopes);
        if (side === "instance") follow("macro", mod, scopes);
      }
      for (const mod of [...def.includes ?? [], ...def.prepends ?? []]) {
        if (side !== "class") follow(side, mod, scopes);
        else {
          // `def self.included(base)` of `mod` runs on this class.
          const q = resolver.resolveConstName(mod, scopes);
          if (q) work.push(["hooked", q]);
        }
      }
      if (def.superclass) {
        follow(
          side,
          def.superclass,
          def.superclassCref ?? nested(def.container ?? ""),
        );
        // `class K < Struct.new(:a)` has a superclass that is not a name.
      } else if (openingNode(ctx, def)?.childForFieldName("superclass")) {
        open = true;
      }
    }
  }
  return { places, open };
};

/** The project's defs of `word` on every object: on `Object` or `Kernel`, on
 * `Class` or `Module` for a call on a class, or at top level. */
const onEveryObject = (ctx: Ctx, word: string, singleton: boolean): Def[] => {
  const roots = [...(singleton ? ["Class", "Module"] : []), ...ROOTS];
  for (const root of roots) {
    const own = ctx.resolver.nearestMethods(root, word);
    if (own.length > 0) return own;
  }
  return (ctx.ws.defs.get(word) ?? []).filter((d) => isTopLevel(ctx, d));
};

/** The defs of `word` on the project's classes below `cls`. */
const inSubclasses = (ctx: Ctx, cls: string, word: string): Def[] => {
  const { resolver, ws } = ctx;
  if (!ws.defs.has(word)) return [];
  const index = resolver.namespaceIndex();
  const below = (ns: string) =>
    cls === "Exception"
      ? resolver.isException(ns)
      : resolver.ancestors(ns).some((up) =>
        up === cls || index.get(up)?.superclass?.replace(/^::/, "") === cls
      );
  const found = [...index].flatMap(([ns, def]) =>
    def.kind === "class" && ns !== cls && below(ns)
      ? resolver.nearestMethods(ns, word)
      : []
  );
  return [...new Set(found)];
};

/** `reachOf` for a value of a core class. */
const corePlaces = (cls: string): Set<string> =>
  new Set([...coreOwners(cls), ...ROOTS].map((c) => place("instance", c)));

/** The project's methods on `cls` (or, not `singleton`, on its instances) that
 * `reached` finds, nearest first: its own and inherited ones, what code outside
 * its body adds (`additions`), and what is on every object. Left out is what
 * only may be there: an addition to a receiver that does not type, and a
 * top-level `def`, which is not written after a dot. `word` picks one name. */
export const reachable = (
  ctx: Ctx,
  cls: string,
  singleton: boolean,
  word: string | null = null,
): Def[] => {
  const { resolver } = ctx;
  const core = CORE_CLASSES.has(cls) && !singleton;
  const places = core ? corePlaces(cls) : reachOf(ctx, cls, singleton).places;
  const own = core
    ? coreOwners(cls).flatMap((c) => resolver.methodsOf(c))
    : resolver.methodsOf(cls, { singleton });
  const { defs, common } = additions(ctx, places, word);
  const roots = [...(singleton ? ["Class", "Module"] : []), ...ROOTS]
    .flatMap((root) => resolver.methodsOf(root));
  return [...new Set([...own, ...defs, ...roots, ...common])]
    .filter((d) => word === null || d.name === word);
};

/** The project's defs the call `recv.word` dispatches to, for hover and
 * definition. Empty when it is known to reach none: `recv` is a core value or
 * of a workspace class whose whole chain the index sees (`reachOf`), and
 * nothing in the project can give it `word` (`additions`). A class that a tag
 * declares may be the base of the value's own: then the subclasses' methods
 * count, as they do for a rescued error. Null when that is
 * not known, so the match by name may stand in: the receiver does not type,
 * is `nil` (where a variable starts) or one of several classes, or something
 * may add methods whose names are not written. */
export const reached = (
  ctx: Ctx,
  uri: string,
  recv: Node,
  word: string,
): Def[] | null => {
  const { resolver } = ctx;
  const at = resolver.receiverClass(uri, recv);
  if (!at) return null;
  const guess = resolver.receiverType(uri, recv);
  const union = (guess?.classes?.length ?? 1) > 1;
  const core = CORE_CLASSES.has(at.cls) && !at.singleton;
  if (core && (union || at.cls === "NilClass")) return null;

  const { places, open } = core
    ? { places: corePlaces(at.cls), open: false }
    : reachOf(ctx, at.cls, at.singleton);
  const targets = core
    ? coreOwners(at.cls).map((cls) => resolver.nearestMethods(cls, word))
      .find((defs) => defs.length > 0) ?? []
    : resolver.callTargets(uri, recv, word);
  if (targets.length > 0) return targets;
  if (union) return null;

  const added = additions(ctx, places, word);
  if (added.defs.length > 0) return added.defs;
  if (!at.singleton && (isDeclared(guess) || at.cls === "Exception")) {
    const below = inSubclasses(ctx, at.cls, word);
    if (below.length > 0) return below;
  }
  if (open) return null;
  const common = [
    ...onEveryObject(ctx, word, at.singleton),
    ...added.common,
    ...added.loose,
  ];
  if (common.length > 0) return common;
  // What a core class has of its own is known, whatever else is added.
  const builtin = core && ctx.engine.coreMethods(at.cls)?.includes(word);
  return added.open && !builtin ? null : [];
};
