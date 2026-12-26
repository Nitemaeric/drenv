import { selfKind, unwrapParens } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Def } from "../types.ts";
import type { Ctx } from "./ctx.ts";

/** What a call of `new` on a project class runs: the class's own `def
 * self.new`, else the nearest `initialize`, inherited ones included. Every
 * copy in that owner. Null when `call` is not `new` on a class: an instance,
 * a module, or a receiver that does not resolve. */
export const constructors = (
  ctx: Ctx,
  uri: string,
  call: Node,
): Def[] | null => {
  if (call.childForFieldName("method")?.text !== "new") return null;
  const { resolver } = ctx;
  const recv = unwrapParens(call.childForFieldName("receiver"));
  let cls: string;
  if (!recv || recv.type === "self") {
    if (selfKind(call) !== "singleton") return null;
    cls = resolver.enclosingNamespace(call);
  } else {
    const at = resolver.receiverClass(uri, recv);
    if (!at?.singleton) return null;
    cls = at.cls;
  }
  if (!cls || resolver.namespaceIndex().get(cls)?.kind === "module") {
    return null;
  }
  const own = resolver.nearestMethods(cls, "new", true);
  return own.length > 0 ? own : resolver.nearestMethods(cls, "initialize");
};
