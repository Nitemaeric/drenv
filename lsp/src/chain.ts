// What an engine receiver is: `args.outputs`, `state` in a class with
// `attr_gtk`, a local that holds one. Read by the handlers (`engineChain`) and
// by the resolver (`args.state` fields), so both follow the same rules.
import { selfKind, unwrapParens } from "./resolve.ts";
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
const GLOBALS: Record<string, string> = {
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

/** The methods `attr_gtk` / `attr_dr` gives code at `node`, by name, with what
 * each one reads. Empty where `self` is not an instance of such a class. */
export const attrGtkMethods = (
  ctx: Project,
  node: Node,
): [name: string, reads: string][] => {
  if (selfKind(node) !== "instance") return [];
  return hasAttrGtk(ctx, ctx.resolver.enclosingNamespace(node))
    ? Object.entries({ ...ATTR_DR_READERS, ...ATTR_DR_METHODS })
    : [];
};

/** The dotted path `receiver` is, from the engine's roots, whether or not the
 * engine documents it (`args.state.player`), or null.
 *
 * Roots: `args`, `@args`, `self.args`, the globals (`$gtk` is `args.gtk`), any
 * `x.args` (`$gtk.args`, `game.args`), a constant `isEngine` accepts, and in a
 * class with `attr_gtk` the bare readers (`outputs`, `inputs`, `gtk`, …).
 * Each further link is a bare name with no arguments or block, or
 * `args.outputs[:hud]`. A local
 * (`outputs = args.outputs`) or a constant is what it was assigned. */
export const chainPath = (
  ctx: Project,
  uri: string,
  receiver: Node,
  isEngine: (name: string) => boolean = () => false,
): string | null => {
  // Constants can be assigned in a circle (`A = B.x`, `B = A.x`).
  const followed = new Set<string>();
  // `at` is the file `node` is in: a constant's value can be in another.
  const path = (node: Node, at: string): string | null => {
    const bare = unwrapParens(node) ?? node;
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
        const key = `${write.uri}:${write.value.startIndex}`;
        if (followed.has(key)) return null;
        followed.add(key);
        return path(write.value, write.uri);
      }
      case "global_variable":
        return GLOBALS[bare.text] ?? null;
      case "instance_variable":
        return bare.text === "@args" ? "args" : null;
      case "identifier": {
        if (bare.text === "args") return "args";
        const reader = attrGtkReader(ctx, at, bare, bare.text);
        if (reader) return reader;
        // Ends: each value is written before the local that reads it.
        const value = ctx.resolver.localValue(at, bare);
        return value ? path(value, at) : null;
      }
      case "element_reference": {
        // `args.outputs[:hud]`: a render target has the same methods.
        const on = bare.childForFieldName("object");
        return on && path(on, at) === "args.outputs" ? "args.outputs" : null;
      }
      case "call": {
        const method = bare.childForFieldName("method");
        const recv = bare.childForFieldName("receiver");
        if (
          bare.childForFieldName("arguments") ||
          bare.childForFieldName("block")
        ) {
          // `args.render_target(:hud)` is `args.outputs[:hud]`.
          const on = method?.text === "render_target" && recv
            ? path(recv, at)
            : null;
          return on === "args" || on === "args.outputs" ? "args.outputs" : null;
        }
        if (method?.type !== "identifier") return null;
        const name = method.text;
        if (!recv || unwrapParens(recv)?.type === "self") {
          return name === "args" ? "args" : attrGtkReader(ctx, at, bare, name);
        }
        const left = path(recv, at);
        // `$gtk.args`, `game.args`: the tick's `args` however it was reached.
        if (name === "args") return "args";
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
