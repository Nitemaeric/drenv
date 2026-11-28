import { CORE_CLASSES } from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { ApiEntry, Def, Pos, YardSig } from "../types.ts";
import { typeArms } from "../yard.ts";
import type { Ctx } from "./ctx.ts";

const entryFor = (
  ctx: Ctx,
  receiver: string,
  method: string,
  preferSingleton: boolean,
): ApiEntry | undefined => {
  const matches = ctx.engine.api.get(receiver)?.filter((e) =>
    e.label === method
  );
  // A constant call runs the eigenclass def. A typed variable is an instance,
  // so it keeps the wrapper pushed first.
  if (preferSingleton) return matches?.find((e) => e.singleton) ?? matches?.[0];
  return matches?.find((e) => !e.singleton) ?? matches?.[0];
};

const beforeOrAt = (a: Pos, row: number, column: number): boolean =>
  row < a.line || (row === a.line && column <= a.character);

export const signatureHelp = (ctx: Ctx, uri: string, pos: Pos): unknown => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;

  let node: Node | null = tree.rootNode.descendantForPosition({
    row: pos.line,
    column: Math.max(0, pos.character - 1),
  });
  while (node && node.type !== "call") node = node.parent;
  if (!node) return null;

  const receiverNode = node.childForFieldName("receiver");
  const receiver = receiverNode?.text;
  const method = node.childForFieldName("method")?.text;
  if (!receiverNode || !receiver || !method) return null;

  // Direct engine receiver (Geometry, args.*, …), else one-hop typed variable.
  // An engine entry wins unchanged: no YARD types and no arrow.
  let entry = entryFor(ctx, receiver, method, true);
  if (!entry && receiverNode) {
    const cls = ctx.resolver.receiverType(uri, receiverNode)?.class;
    if (cls) entry = entryFor(ctx, cls, method, false);
  }
  if (entry?.params?.length) {
    const active = activeIndex(node, pos);
    return {
      signatures: [{
        label: `${receiver}.${entry.signature}`,
        documentation: { kind: "markdown", value: entry.doc },
        parameters: entry.params.map((p) => ({ label: p.label })),
      }],
      activeSignature: 0,
      activeParameter: Math.min(active, entry.params.length - 1),
    };
  }
  if (entry) return null;

  return userSignature(ctx, uri, node, receiver, receiverNode, method, pos);
};

const activeIndex = (call: Node, pos: Pos): number => {
  let active = 0;
  const argsNode = call.childForFieldName("arguments");
  if (!argsNode) return 0;
  for (let i = 0; i < argsNode.namedChildCount; i++) {
    const child = argsNode.namedChild(i)!;
    if (beforeOrAt(pos, child.endPosition.row, child.endPosition.column)) {
      active = i + 1;
    } else {
      active = i;
      break;
    }
  }
  return active;
};

const argCount = (call: Node): number => {
  const args = call.childForFieldName("arguments");
  if (!args) return 0;
  let n = 0;
  for (let i = 0; i < args.namedChildCount; i++) {
    const t = args.namedChild(i)!.type;
    if (t === "block" || t === "do_block" || t === "block_argument") continue;
    n++;
  }
  return n;
};

const formatType = (type: string): string => typeArms(type).join(", ");

const fits = (sig: YardSig, count: number): boolean => {
  const params = sig.params.filter((p) => !p.label.startsWith("&"));
  const rest = params.some((p) => p.rest);
  const required = params.filter((p) => !p.rest && !p.optional).length;
  const optional = params.filter((p) => p.optional).length;
  return count >= required && (rest || count <= required + optional);
};

const pieceOf = (
  name: string,
  label: string,
  type: string | undefined,
): string => type ? `${name}: ${formatType(type)}` : label;

const userSignature = (
  ctx: Ctx,
  uri: string,
  call: Node,
  receiver: string,
  recv: Node,
  method: string,
  pos: Pos,
): unknown => {
  const { resolver } = ctx;
  let def: Def | undefined;
  if (recv.type === "constant" || recv.type === "scope_resolution") {
    const q = resolver.resolveConstName(
      recv.text,
      resolver.enclosingNamespace(recv),
    );
    def = q ? resolver.nearestMethod(q, method, true) : undefined;
  } else {
    const guess = resolver.receiverType(uri, recv);
    const arms = guess?.classes ?? (guess?.class ? [guess.class] : []);
    const found: Def[] = [];
    for (const cls of arms) {
      if (!cls || CORE_CLASSES.has(cls)) continue;
      const hit = resolver.nearestMethod(cls, method);
      if (hit) found.push(hit);
    }
    if (new Set(found).size === 1) def = found[0];
  }
  if (!def) return null;
  const target = def;

  const overloads = target.tags?.overloads ?? [];
  let pieces: string[];
  let ret: string | undefined;
  if (overloads.length) {
    const fit = overloads.filter((s) => fits(s, argCount(call)));
    if (fit.length !== 1) return null;
    const sig = fit[0]!;
    pieces = sig.params.map((p) => pieceOf(p.name, p.label, p.type));
    ret = sig.returns;
    if (!ret && !sig.params.some((p) => p.type)) return null;
  } else {
    const ruby = target.rubyParams ?? [];
    pieces = ruby.map((p) =>
      pieceOf(p.name, p.label, resolver.paramType(target, p.name)?.type)
    );
    ret = resolver.returnType(target)?.type;
    const typed = !!ret || ruby.some((p, i) => pieces[i] !== p.label);
    if (!typed) return null;
  }

  const active = activeIndex(call, pos);
  const arrow = ret ? ` → ${formatType(ret)}` : "";
  const doc = target.doc
    ? {
      documentation: {
        kind: "markdown",
        value: ctx.yard.render(target.doc, target.container ?? ""),
      },
    }
    : {};
  return {
    signatures: [{
      label: `${receiver}.${method}(${pieces.join(", ")})${arrow}`,
      ...doc,
      parameters: pieces.map((label) => ({ label })),
    }],
    activeSignature: 0,
    activeParameter: pieces.length === 0
      ? 0
      : Math.min(active, pieces.length - 1),
  };
};
