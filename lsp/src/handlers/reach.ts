import {
  classCall,
  CORE_CLASSES,
  coreOwners,
  isBlockNode,
  isDeclared,
  NAMES_METHOD,
  sideAt,
  unwrapParens,
} from "../resolve.ts";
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

/** Every opening of the qualified namespace `ns`: `class`, `module`, and
 * `ns = Struct.new(…)`. */
const openingsOf = (ctx: Ctx, ns: string): Def[] => {
  const short = ns.split("::").pop()!;
  return (ctx.ws.defs.get(short) ?? []).filter((d) =>
    (d.kind === "class" || d.kind === "module" || d.made) &&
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
      for (
        const mod of [...def.extends ?? [], ...def.singletonPrepends ?? []]
      ) {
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
        // `class K < make(:a)` has a superclass that is not a name.
      } else if (
        !def.made && openingNode(ctx, def)?.childForFieldName("superclass")
      ) {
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
  return (ctx.ws.defs.get(word) ?? []).filter(isTopLevel);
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
    (def.kind === "class" || def.made === "Class") && ns !== cls && below(ns)
      ? resolver.nearestMethods(ns, word)
      : []
  );
  return [...new Set(found)];
};

/** `reachOf` for a value of a core class. */
const corePlaces = (cls: string): Set<string> =>
  new Set([...coreOwners(cls), ...ROOTS].map((c) => place("instance", c)));

/** The project's methods on `cls` (or, not `singleton`, on its instances) that
 * `reachedOn` finds, nearest first: its own and inherited ones, what code outside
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
  return [...new Set([...own, ...defs, ...roots, ...common])].filter((d) =>
    (word === null || d.name === word) &&
    (core || own.includes(d) || !resolver.undefines(cls, d.name!, singleton))
  );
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
const reachedOn = (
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
  if (!core && resolver.undefines(at.cls, word, at.singleton)) return [];

  const added = additions(ctx, places, word);
  if (added.defs.length > 0) return added.defs;
  if (!at.singleton && (isDeclared(guess) || at.cls === "Exception")) {
    const below = inSubclasses(ctx, at.cls, word);
    if (below.length > 0) return below;
  }
  // The class of `x.class` may be a subclass.
  if (open || classCall(unwrapParens(recv) ?? recv)) return null;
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

/** Whether the block `node` is in, if any, may run with another `self`. */
const inBlock = (node: Node): boolean => {
  for (let p = node.parent; p; p = p.parent) {
    if (isBlockNode(p)) return true;
    if (/^((singleton_)?(method|class)|module)$/.test(p.type)) return false;
  }
  return false;
};

/** The project's defs a bare `word` or `self.word` at `node` reaches, in
 * Ruby's order: the class around it on the side `self` is on, what code outside
 * its body adds to that, then what every object has, a top-level `def` too.
 * After those, what its subclasses have: a base class may call what they
 * define. Empty and null as for `reachedOn`; in a module, whose includers are not
 * all known, and in a block a miss is never certain. */
const reachedFromSelf = (
  ctx: Ctx,
  node: Node,
  word: string,
): Def[] | null => {
  const { resolver } = ctx;
  const side = sideAt(node);
  if (side === "skip") return null;
  const ns = resolver.enclosingNamespace(node);
  const cls = ns || "Object";
  const singleton = side === "singleton";
  // Outside every class `self` is the main object: `def self.x` is there too.
  const own = ns
    ? resolver.nearestMethods(ns, word, singleton)
    : (ctx.ws.defs.get(word) ?? []).filter((d) =>
      d.kind === "method" && d.singleton && !d.container
    );
  if (own.length > 0) return own;
  if (ns && resolver.undefines(ns, word, singleton)) return [];
  const { places, open } = reachOf(ctx, cls, singleton);
  const added = additions(ctx, places, word);
  if (added.defs.length > 0) return added.defs;
  const common = [...onEveryObject(ctx, word, singleton), ...added.common];
  if (common.length > 0) return common;
  const below = ns && !singleton ? inSubclasses(ctx, ns, word) : [];
  if (below.length > 0) return below;
  const certain = !inBlock(node) && !added.open && added.loose.length === 0 &&
    (!ns ||
      (!open && resolver.namespaceIndex().get(ns)?.kind === "class"));
  return certain ? [] : null;
};

/** The methods unary operators call. */
export const UNARY: Record<string, string> = {
  "-": "-@",
  "+": "+@",
  "!": "!",
  "not": "!",
  "~": "~",
};

/** Control flow, not methods. */
export const NOT_METHODS = new Set(["&&", "||", "and", "or"]);

/** The call the operator token `node` makes: `v + w` calls `+` on `v`, `-v`
 * calls `-@`, `v[0]` calls `[]` and `v[0] = 1` calls `[]=`. `names` is what Ruby
 * tries in turn: `!=` is `==` where a class has none of its own. `tight`: the
 * token is hard to tell from the word before it, or reads as an assignment, so
 * only a method that is found counts. */
const operatorCall = (
  node: Node,
): { recv: Node | null; names: string[]; tight: boolean } | null => {
  const parent = node.parent;
  if (!parent || node.isNamed) return null;
  const op = node.text;
  const field = (name: string) => parent.childForFieldName(name);
  if (parent.type === "binary") {
    if (field("operator")?.id !== node.id || NOT_METHODS.has(op)) return null;
    const names = op === "!=" ? [op, "=="] : op === "!~" ? [op, "=~"] : [op];
    return { recv: field("left"), names, tight: false };
  }
  if (parent.type === "unary") {
    const recv = field("operand");
    const name = Object.hasOwn(UNARY, op) ? UNARY[op] : null;
    return name ? { recv, names: [name], tight: false } : null;
  }
  if (parent.type === "operator_assignment") {
    const name = op.slice(0, -1);
    return field("operator")?.id === node.id && !NOT_METHODS.has(name)
      ? { recv: field("left"), names: [name], tight: true }
      : null;
  }
  if (parent.type !== "element_reference" || !/^[[\]]$/.test(op)) return null;
  const up = parent.parent;
  const set = up?.type === "left_assignment_list" ||
    (up?.type === "assignment" &&
      up.childForFieldName("left")?.id === parent.id);
  return { recv: field("object"), names: [set ? "[]=" : "[]"], tight: true };
};

/** The method the operator `node` names, and the defs it reaches as `reached`
 * has them. Null when `node` is no operator, or `tight` and nothing is found. */
export const reachedByOperator = (
  ctx: Ctx,
  uri: string,
  node: Node | null | undefined,
): { name: string; defs: Def[] | null } | null => {
  const call = node && operatorCall(node);
  if (!call?.recv) return null;
  const on = unwrapParens(call.recv) ?? call.recv;
  let defs: Def[] | null = null;
  for (const name of call.names) {
    defs = on.type === "self"
      ? reachedFromSelf(ctx, on, name)
      : reachedOn(ctx, uri, call.recv, name);
    if (defs?.length) return { name, defs };
  }
  return call.tight ? null : { name: call.names[0], defs };
};

/** The defs the call of `word` whose method name is `node` reaches, on its
 * receiver (`reachedOn`) or on `self`. Null for a node that is no call. */
export const reached = (
  ctx: Ctx,
  uri: string,
  node: Node | null | undefined,
  word: string,
): Def[] | null => {
  const parent = node?.parent;
  if (!node || !parent) return null;
  const call = parent.type === "call" &&
      parent.childForFieldName("method")?.id === node.id
    ? parent
    : null;
  const recv = call?.childForFieldName("receiver") ?? null;
  if (recv && unwrapParens(recv)?.type !== "self") {
    return reachedOn(ctx, uri, recv, word);
  }
  return node.type === "identifier" && !NAMES_METHOD.has(parent.type)
    ? reachedFromSelf(ctx, node, word)
    : null;
};
