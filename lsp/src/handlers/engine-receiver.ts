import { selfKind, unwrapParens } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Ctx } from "./ctx.ts";

/** `Geometry`, `(Geometry)` and `::Geometry`: the top-level constant a
 * receiver names. `Foo::Geometry` is not. Cheap: no workspace lookup, so
 * diagnostics can run it on every call. */
export const engineConstant = (receiver: Node | null): string | null => {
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

/** True when the workspace defines `name` on the top-level module `module`:
 * a singleton method reachable on it (`def self.x`, `class << self`,
 * `extend`), or a def written directly in its body, which an engine module
 * that extends itself also answers to. */
export const definedInWorkspace = (
  ctx: Ctx,
  module: string,
  name: string,
): boolean =>
  (ctx.ws.defs.get(name) ?? []).some((d) =>
    d.kind === "method" && d.container === module
  ) || ctx.resolver.nearestMethod(module, name, true) !== undefined;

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
const hasAttrGtk = (ctx: Ctx, ns: string): boolean => {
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
  ctx: Ctx,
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

/** The engine API chain (a key of `engine.api`) that `receiver` is, or null.
 * One test for hover, completion and signature help, so they cannot disagree.
 *
 * Roots: `args`, `$args`, `@args`, `self.args`, `$gtk` (`args.gtk`), any
 * `x.args` (`$gtk.args`, `game.args`), `Geometry` / `::Geometry`, and in a
 * class with `attr_gtk` the bare readers (`outputs`, `inputs`, `gtk`, …).
 * Each further link is a bare name with no arguments or block. A user method
 * or `my_outputs` is not. A local (`outputs = args.outputs`) or a constant
 * (`Geo = Geometry`) is the chain it was assigned. */
export const engineChain = (
  ctx: Ctx,
  uri: string,
  receiver: Node | null | undefined,
): string | null => {
  // Constants can be assigned in a circle (`A = B.x`, `B = A.x`).
  const followed = new Set<string>();
  // `at` is the file `node` is in: a constant's value can be in another.
  const path = (node: Node, at: string): string | null => {
    const bare = unwrapParens(node) ?? node;
    switch (bare.type) {
      case "constant":
      case "scope_resolution": {
        const name = engineConstant(bare);
        if (name && ctx.engine.api.has(name)) return name;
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
        return bare.text === "$args"
          ? "args"
          : bare.text === "$gtk"
          ? "args.gtk"
          : null;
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
      case "call": {
        if (
          bare.childForFieldName("arguments") ||
          bare.childForFieldName("block")
        ) {
          return null;
        }
        const method = bare.childForFieldName("method");
        if (method?.type !== "identifier") return null;
        const recv = bare.childForFieldName("receiver");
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
  if (!receiver) return null;
  const key = path(receiver, uri);
  return key && ctx.engine.api.has(key) ? key : null;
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

/** A receiver climbed across a line-ending dot (`[1, 2].` above `Array.`
 * is the call `[1, 2].Array`): a constant there starts the next statement,
 * so it, not the chain, is the receiver being completed. */
export const ownStatement = (node: Node): Node => {
  if (node.type !== "call" || !dotEndsLine(node)) return node;
  const method = node.childForFieldName("method");
  return method?.type === "constant" ? method : node;
};
