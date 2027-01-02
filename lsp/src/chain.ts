// What an engine receiver is: `args.outputs`, `state` in a class with
// `attr_gtk`, a local that holds one. Read by the handlers (`engineChain`) and
// by the resolver (`args.state` fields), so both follow the same rules.
import {
  enclosingMethod,
  isBlockNode,
  literalCoreClass,
  localScope,
  parametersOf,
  selfKind,
  unwrapParens,
} from "./resolve.ts";
import type { Resolver } from "./resolve.ts";
import type { Node } from "./ruby.ts";
import type { Workspace } from "./workspace.ts";

export type Project = { ws: Workspace; resolver: Resolver };

/** `Geometry`, `(Geometry)` and `::Geometry`: the top-level constant a
 * receiver names. `Foo::Geometry` is not. Cheap: no workspace lookup, so
 * diagnostics can run it on every call. */
export const topConstant = (receiver: Node | null): string | null => {
  if (!receiver) return null;
  const bare = unwrapParens(receiver) ?? receiver;
  if (bare.type === "constant") return bare.text;
  if (bare.type === "scope_resolution" && !bare.childForFieldName("scope")) {
    const name = bare.childForFieldName("name");
    if (name?.type === "constant" && /^[A-Z]\w*$/.test(name.text)) {
      return name.text;
    }
  }
  return null;
};

// `attr_gtk` / `attr_dr` include AttrDR: readers that delegate to `args`.
const ATTR_DR_READERS: Record<string, string> = {
  args: "args",
  keyboard: "args.inputs.keyboard",
  grid: "args.grid",
  state: "args.state",
  inputs: "args.inputs",
  outputs: "args.outputs",
  gtk: "args.gtk",
  passes: "args.passes",
  geometry: "args.geometry",
  layout: "args.layout",
  easing: "args.easing",
  audio: "args.audio",
  events: "args.events",
  cvars: "args.cvars",
  temp_state: "args.temp_state",
  pixel_arrays: "args.pixel_arrays",
  tick_count: "Kernel.tick_count",
  global_tick_count: "Kernel.global_tick_count",
};

/** What else AttrDR defines (`docs/oss/dragon/attr_dr.rb`), and where it
 * delegates to. */
const ATTR_DR_METHODS: Record<string, string> = {
  new_entity: "args.state.new_entity",
  new_entity_strict: "args.state.new_entity_strict",
};

// The engine's globals (`docs/oss/dragon/runtime.rb` and `args.rb`).
export const GLOBALS: Record<string, string> = {
  $args: "args",
  $gtk: "args.gtk",
  $state: "args.state",
  $inputs: "args.inputs",
  $outputs: "args.outputs",
  $grid: "args.grid",
  $geometry: "args.geometry",
  $layout: "args.layout",
  $audio: "args.audio",
  $cvars: "args.cvars",
};

const ATTR_DR_MODULES = new Set(["AttrGTK", "AttrDR", "::AttrGTK", "::AttrDR"]);

/** The body of `class`/`module` `node` calls `attr_gtk` / `attr_dr`. */
const bodyCallsAttrGtk = (node: Node): boolean => {
  const body = node.childForFieldName("body") ?? node;
  for (let i = 0; i < body.namedChildCount; i++) {
    const stmt = body.namedChild(i)!;
    const name = stmt.type === "identifier"
      ? stmt.text
      : stmt.type === "call" &&
          (!stmt.childForFieldName("receiver") ||
            stmt.childForFieldName("receiver")?.type === "self")
      ? stmt.childForFieldName("method")?.text
      : undefined;
    if (name === "attr_gtk" || name === "attr_dr") return true;
  }
  return false;
};

/** `ns` or one of its ancestors calls `attr_gtk` / `attr_dr` or includes
 * `AttrGTK` / `AttrDR` in any of its openings. */
const hasAttrGtk = (ctx: Project, ns: string): boolean => {
  if (!ns) return false;
  for (const anc of ctx.resolver.ancestors(ns)) {
    const short = anc.split("::").pop()!;
    for (const def of ctx.ws.defs.get(short) ?? []) {
      if (def.kind !== "class" && def.kind !== "module") continue;
      const q = def.container ? `${def.container}::${short}` : short;
      if (q !== anc) continue;
      if (def.includes?.some((m) => ATTR_DR_MODULES.has(m))) return true;
      let node: Node | null = ctx.ws.fileTree(def.uri)?.rootNode
        .descendantForPosition({
          row: def.range.start.line,
          column: def.range.start.character,
        }) ?? null;
      while (node && node.type !== "class" && node.type !== "module") {
        node = node.parent;
      }
      if (node && bodyCallsAttrGtk(node)) return true;
    }
  }
  return false;
};

/** A receiver-less `name` (or `self.name`) at `node` that is an AttrDR reader:
 * not a local, not a method the class itself defines, inside an instance
 * method of a class that has `attr_gtk`. */
const attrGtkReader = (
  ctx: Project,
  uri: string,
  node: Node,
  name: string,
): string | null => {
  const chain = ATTR_DR_READERS[name];
  if (!chain) return null;
  if (selfKind(node) !== "instance") return null;
  if (
    node.type === "identifier" &&
    ctx.resolver.resolveLocal(uri, {
      line: node.startPosition.row,
      character: node.startPosition.column,
    }, name)
  ) {
    return null;
  }
  const ns = ctx.resolver.enclosingNamespace(node);
  if (!ns || ctx.resolver.nearestMethod(ns, name)) return null;
  return hasAttrGtk(ctx, ns) ? chain : null;
};

/** The project writes `def args` in `ns`, or anywhere for null: a method of
 * its own, not an `attr_accessor` that is handed the engine's. */
const definesArgs = (ctx: Project, ns: string | null): boolean => {
  const defs = ns === null
    ? ctx.ws.defs.get("args") ?? []
    : ctx.resolver.nearestMethods(ns, "args");
  return defs.some((def) =>
    def.kind === "method" &&
    ctx.ws.fileTree(def.uri)?.rootNode.descendantForPosition({
        row: def.range.start.line,
        column: def.range.start.character,
      })?.parent?.type === "method"
  );
};

/** `path` is in `args.gtk`, the runtime. */
const isRuntime = (path: string | null): boolean =>
  /^(args\.gtk|GTK|DR)(\.|$)/.test(path ?? "");

/** Whether the parameter `args` at `node` is the engine's `args`. That is what
 * the name means in DragonRuby, so it is unless something says otherwise: a
 * block that is not given to the runtime yields it, `*args` collects it, its default is another value, its
 * `@param` is of another class, or the project only calls the method with
 * literals. `isArgs` tells whether an argument is the engine's. */
const isEngineParam = (
  ctx: Project,
  uri: string,
  node: Node,
  isArgs: (argument: Node, uri: string) => boolean,
  ofRuntime: (receiver: Node, uri: string) => boolean,
): boolean => {
  const method = enclosingMethod(node);
  const scope = localScope(node, "args");
  if (scope && isBlockNode(scope)) {
    // `GTK.on_replay do |args|`. The project's own lists yield elements.
    const on = scope.parent?.childForFieldName("receiver");
    return !!on && ofRuntime(on, uri);
  }
  const params = method && parametersOf(method);
  if (!method || scope?.id !== method.id || !params) return false;
  const list = params.namedChildren.filter((p) => p && p.type !== "comment");
  const place = list.findIndex((p) =>
    (p!.type === "identifier" ? p : p!.childForFieldName("name"))?.text ===
      "args"
  );
  const param = list[place];
  if (!param) return false;
  const named = param.type === "keyword_parameter";
  if (param.type !== "identifier") {
    if (!named && param.type !== "optional_parameter") return false;
    const value = param.childForFieldName("value");
    if (value && value.type !== "nil" && !isArgs(value, uri)) return false;
  }
  const typed = ctx.resolver.paramClass(uri, param);
  if (typed) return /(^|::)Args$/.test(typed);

  const name = method.childForFieldName("name")?.text ?? "";
  if (name === "tick" && !ctx.resolver.enclosingNamespace(method)) return true;
  // Which of several methods a call reaches is not known here.
  const same = ctx.ws.defs.get(name)?.filter((d) => d.kind === "method");
  if (same?.length !== 1) return true;
  const passed = ctx.resolver.callsOf(name).flatMap(({ uri, call }) => {
    const given = call.childForFieldName("arguments")!.namedChildren
      .filter((a) => a && a.type !== "comment");
    if (given.some((a) => a!.type === "splat_argument")) return [];
    const argument = named
      ? given.find((a) => a!.childForFieldName("key")?.text === "args")
        ?.childForFieldName("value")
      : given[place];
    return argument ? [{ uri, argument }] : [];
  });
  return passed.length === 0 ||
    passed.some(({ uri, argument }) =>
      argument.type !== "pair" && !literalCoreClass(argument) ||
      isArgs(argument, uri)
    );
};

/** The methods `attr_gtk` / `attr_dr` gives code at `node`, by name, with what
 * each one reads. Empty where `self` is not an instance of such a class. */
export const attrGtkMethods = (
  ctx: Project,
  node: Node,
): [name: string, reads: string][] => {
  return selfKind(node) === "instance"
    ? attrGtkOf(ctx, ctx.resolver.enclosingNamespace(node))
    : [];
};

/** What the path of `bare` depends on: the receiver of a call that can be a link
 * of an engine chain, or the list of `list[:x]`. */
const linkedTo = (bare: Node): Node | null => {
  if (bare.type === "element_reference") {
    return bare.childForFieldName("object");
  }
  if (bare.type !== "call") return null;
  const on = bare.childForFieldName("receiver");
  const method = bare.childForFieldName("method");
  if (!on || method?.type !== "identifier") return null;
  if (bare.childForFieldName("arguments") || bare.childForFieldName("block")) {
    return method.text === "render_target" ? on : null;
  }
  return unwrapParens(on)?.type === "self" ? null : on;
};

/** The same for an instance of the class `ns`. */
export const attrGtkOf = (
  ctx: Project,
  ns: string,
): [name: string, reads: string][] =>
  hasAttrGtk(ctx, ns)
    ? Object.entries({ ...ATTR_DR_READERS, ...ATTR_DR_METHODS })
    : [];

/** The dotted path `receiver` is, from the engine's roots, whether or not the
 * engine documents it (`args.state.player`), or null.
 *
 * Roots: `args` (`isEngineParam`), `@args` unless it is assigned something
 * else, `self.args`, the globals (`$gtk` is
 * `args.gtk`), `$gtk.args`, `game.args` unless the project writes a `def args`,
 * a constant `isEngine` accepts, and in a
 * class with `attr_gtk` the bare readers (`outputs`, `inputs`, `gtk`, …).
 * Each further link is a bare name with no arguments or block, or
 * `args.outputs[:hud]`. A local
 * (`outputs = args.outputs`) or a constant is what it was assigned, when each
 * assignment that can have run last says the same. */
export const chainPath = (
  ctx: Project,
  uri: string,
  receiver: Node,
  isEngine: (name: string) => boolean = () => false,
  /** The answer for a node asked about before, if there is one. */
  known: (node: Node, uri: string) => string | null | undefined = () =>
    undefined,
): string | null => {
  // Values can name each other in a circle: constants (`A = B.x`, `B = A.x`),
  // and locals and arguments in a loop. Null while one is being followed.
  const followed = new Map<string, string | null>();
  const follow = (value: Node, at: string): string | null => {
    const key = `${at}:${value.startIndex}:${value.endIndex}`;
    const known = followed.get(key);
    if (known !== undefined) return known;
    followed.set(key, null);
    const found = path(value, at);
    followed.set(key, found);
    return found;
  };
  // `at` is the file `node` is in: a constant's value can be in another. A
  // chain is as long as the text makes it, so its links are not followed by a
  // function that calls itself.
  const path = (node: Node, at: string): string | null => {
    const links: Node[] = [];
    let left: string | null = null;
    for (let next: Node | null = node; next; next = linkedTo(links.at(-1)!)) {
      const bare = unwrapParens(next) ?? next;
      const before = known(bare, at);
      if (before !== undefined) {
        left = before;
        break;
      }
      links.push(bare);
    }
    for (const link of links.reverse()) left = read(link, at, left);
    return left;
  };
  /** The path `bare` is when what it is called on (`linkedTo`) is `left`. */
  const read = (bare: Node, at: string, left: string | null): string | null => {
    switch (bare.type) {
      case "constant":
      case "scope_resolution": {
        const name = topConstant(bare);
        // `Grid` in `module Game` with a `class Grid` is that class.
        if (
          name && isEngine(name) &&
          !ctx.resolver.resolveConstName(
            name,
            ctx.resolver.lexicalScopes(bare),
          )?.includes("::")
        ) return name;
        const target = ctx.resolver.constantTarget(bare);
        if (!target) return null;
        if ("name" in target) return target.name;
        const [write] = target.writes;
        if (target.writes.length !== 1 || !write?.value) return null;
        return follow(write.value, write.uri);
      }
      case "global_variable":
        return GLOBALS[bare.text] ?? null;
      case "instance_variable":
        // What the name means, unless a write says it is something else.
        return bare.text === "@args" &&
            ctx.resolver.ivarValues(at, bare).every(({ uri, value }) =>
              value.type === "nil" || follow(value, uri) === "args" ||
              !literalCoreClass(value) &&
                !(value.type === "identifier" &&
                  ctx.resolver.isLocal(uri, value))
            )
          ? "args"
          : null;
      case "identifier": {
        const reader = attrGtkReader(ctx, at, bare, bare.text);
        if (reader) return reader;
        const isArgs = bare.text === "args";
        const held = ctx.resolver.localValues(at, bare);
        if (!held) {
          // No local: `attr_accessor :args`, or half-typed code that lost its
          // `def tick args`.
          return isArgs && !ctx.resolver.isLocal(at, bare) &&
              !definesArgs(ctx, ctx.resolver.enclosingNamespace(bare))
            ? "args"
            : null;
        }
        const first = held.param
          ? isArgs && isEngineParam(
              ctx,
              at,
              bare,
              (argument, uri) => follow(argument, uri) === "args",
              (receiver, uri) => isRuntime(follow(receiver, uri)),
            )
            ? "args"
            : null
          : held.values[0]
          ? follow(held.values[0], at)
          : null;
        return first && held.values.every((v) => follow(v, at) === first)
          ? first
          : null;
      }
      case "element_reference": {
        // `args.outputs[:hud]`: a render target has the same methods.
        return left === "args.outputs" ? "args.outputs" : null;
      }
      case "call": {
        const method = bare.childForFieldName("method");
        const recv = bare.childForFieldName("receiver");
        if (
          bare.childForFieldName("arguments") ||
          bare.childForFieldName("block")
        ) {
          // `args.render_target(:hud)` is `args.outputs[:hud]`.
          return left === "args" || left === "args.outputs"
            ? "args.outputs"
            : null;
        }
        if (method?.type !== "identifier") return null;
        const name = method.text;
        if (!recv || unwrapParens(recv)?.type === "self") {
          const reader = attrGtkReader(ctx, at, bare, name);
          return reader ??
            (name === "args" &&
                !definesArgs(ctx, ctx.resolver.enclosingNamespace(bare))
              ? "args"
              : null);
        }
        // `$gtk.args`, `game.args`: the tick's `args` however it was reached.
        if (
          name === "args" &&
          (isRuntime(left) || !definesArgs(ctx, null))
        ) return "args";
        return left ? `${left}.${name}` : null;
      }
      default:
        return null;
    }
  };
  return path(receiver, uri);
};

/** The `.` / `&.` token of `call`, if any. */
const dotOf = (call: Node): Node | null => {
  for (let i = 0; i < call.childCount; i++) {
    const child = call.child(i)!;
    if (child.type === "." || child.type === "&.") return child;
  }
  return null;
};

/** True when `call`'s method name starts on a later line than its dot:
 * `Geometry.` typed above `Geometry.x(1)` parses as the one chain
 * `Geometry.Geometry.x(1)`. Valid Ruby, but almost always a half-typed line
 * followed by the next statement, so the name is not checked against the
 * receiver. */
export const dotEndsLine = (call: Node): boolean => {
  const dot = dotOf(call);
  const method = call.childForFieldName("method");
  return !!dot && !!method &&
    method.startPosition.row > dot.endPosition.row;
};
