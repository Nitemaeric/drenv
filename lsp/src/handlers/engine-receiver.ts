import {
  chainPath,
  dotEndsLine,
  topConstant as engineConstant,
} from "../chain.ts";
import type { Node } from "../ruby.ts";
import type { Ctx } from "./ctx.ts";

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

/** The engine API chain (a key of `engine.api`) that `receiver` is, or null.
 * One test for hover, completion and signature help, so they cannot disagree.
 *
 * Roots: `args` (not `*args`, nor a local or block parameter of the project's),
 * `$args`, `@args`, `self.args`, `$gtk` (`args.gtk`), `$gtk.args`, `game.args`
 * (unless the project writes a `def args`), `Geometry` / `::Geometry`, and in a
 * class with `attr_gtk` the bare readers (`outputs`, `inputs`, `gtk`, …).
 * Each further link is a bare name with no arguments or block. A user method
 * or `my_outputs` is not. A local (`outputs = args.outputs`) or a constant
 * (`Geo = Geometry`) is the chain it was assigned. */
export const engineChain = (
  ctx: Ctx,
  uri: string,
  receiver: Node | null | undefined,
): string | null => {
  if (!receiver) return null;
  const key = chainPath(ctx, uri, receiver, (name) => ctx.engine.api.has(name));
  return key && ctx.engine.api.has(key) ? key : null;
};

export { dotEndsLine, engineConstant };

/** A receiver climbed across a line-ending dot (`[1, 2].` above `Array.`
 * is the call `[1, 2].Array`): a constant there starts the next statement,
 * so it, not the chain, is the receiver being completed. */
export const ownStatement = (node: Node): Node => {
  if (node.type !== "call" || !dotEndsLine(node)) return node;
  const method = node.childForFieldName("method");
  return method?.type === "constant" ? method : node;
};
