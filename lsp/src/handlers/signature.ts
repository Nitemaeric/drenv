import {
  constantPath,
  CORE_CLASSES,
  enclosingMethod,
  selfKind,
  unwrapParens,
} from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { ApiEntry, Def, Pos, YardSig } from "../types.ts";
import { typeArms } from "../yard.ts";
import type { Ctx } from "./ctx.ts";
import { engineChain } from "./engine-receiver.ts";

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

const callFrom = (start: Node | null): Node | null => {
  let node = start;
  while (node && node.type !== "call") node = node.parent;
  return node;
};

// The comma between arguments belongs to the call that owns that argument
// list. `p.foo(p.bar(1, 2),| 3)` is `foo`, not the inner `bar`.
const commaCall = (start: Node | null): Node | null =>
  start?.type === "," ? callFrom(start) : null;

/** `recv.name = …` / `recv.name=(…)` is the writer `name=`. */
const isSetterAssign = (call: Node): boolean => {
  const parent = call.parent;
  if (parent?.type !== "assignment") return false;
  if (parent.childForFieldName("left")?.id !== call.id) return false;
  for (let i = 0; i < parent.childCount; i++) {
    if (parent.child(i)!.text === "=") return true;
  }
  return false;
};

const onNode = (node: Node, pos: Pos): boolean =>
  node.startPosition.row === pos.line &&
  pos.character >= node.startPosition.column &&
  pos.character < node.endPosition.column;

/** `Geometry`, `(Geometry)`, and `::Geometry`. `Foo::Geometry` is not.
 * `:: Geometry` is still Geometry. The label keeps the source text. */
const engineReceiverKey = (receiver: Node): string | null => {
  const bare = unwrapParens(receiver) ?? receiver;
  if (bare.type === "constant") return bare.text;
  if (bare.type === "scope_resolution" && !bare.childForFieldName("scope")) {
    const name = bare.childForFieldName("name");
    if (
      name?.type === "constant" && /^[A-Z]\w*$/.test(name.text) &&
      bare.text.trimStart().startsWith("::")
    ) return name.text;
  }
  return null;
};

const engineSingletonOnly = (
  ctx: Ctx,
  receiver: string,
  method: string,
): boolean => {
  const matches = ctx.engine.api.get(receiver)?.filter((e) =>
    e.label === method
  );
  return !!matches?.length && matches.every((e) => e.singleton);
};

/** True when the cursor is past the `)` that closes this call's arguments.
 * The call is finished: its signature is no longer the one being typed. */
const closedBefore = (call: Node, pos: Pos): boolean => {
  const args = call.childForFieldName("arguments");
  const close = args?.lastChild;
  return !!close && close.type === ")" && !close.isMissing &&
    beforeOrAt(pos, close.endPosition.row, close.endPosition.column);
};

export const signatureHelp = (ctx: Ctx, uri: string, pos: Pos): unknown => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;

  const at = (column: number): Node | null =>
    tree.rootNode.descendantForPosition({
      row: pos.line,
      column: Math.max(0, column),
    });
  const here = at(pos.character);
  const prev = at(pos.character - 1);
  let node = commaCall(here) ?? commaCall(prev) ?? callFrom(prev);
  // `f.go(1, 2)|` and the block after it belong to the enclosing call, if any.
  while (node && closedBefore(node, pos)) node = callFrom(node.parent);
  if (!node) return null;

  const methodNode = node.childForFieldName("method");
  if (methodNode?.type === "super") {
    return superSignature(ctx, uri, node, pos);
  }

  const receiverNode = node.childForFieldName("receiver");
  const receiver = receiverNode?.text;
  let method = methodNode?.text;
  if (!method) return null;
  // `go(1, |)` is a call on `self`. The engine has no receiver-less entry.
  if (!receiverNode || !receiver) {
    const def = selfMethod(ctx, uri, node, method);
    return def ? renderUser(ctx, def, node, pos, method, true) : null;
  }
  // Cursor on `mp` in `unit.mp=(1)` signs the writer. Cursor on `=` is outside
  // the method token, so it may still see the reader.
  if (
    isSetterAssign(node) && methodNode && onNode(methodNode, pos) &&
    !method.endsWith("=")
  ) {
    method = `${method}=`;
  }

  // Direct engine receiver (Geometry, args.*, …), else one-hop typed variable.
  // An engine entry wins unchanged: no YARD types and no arrow.
  // `(Geometry)` and `::Geometry` are that engine module. The label keeps
  // the receiver text the cursor is on.
  let entry = entryFor(
    ctx,
    engineChain(ctx, uri, receiverNode) ?? engineReceiverKey(receiverNode) ??
      receiver,
    method,
    true,
  );
  if (!entry && receiverNode) {
    const cls = ctx.resolver.receiverType(uri, receiverNode)?.class;
    if (cls) {
      const picked = entryFor(ctx, cls, method, false);
      // A typed variable is an instance. An engine singleton-only method must
      // not hide a user instance method of the same name. When the engine has
      // both, the instance wrapper (picked above) still wins.
      const userInstance = engineSingletonOnly(ctx, cls, method) &&
        !!ctx.resolver.nearestMethod(cls, method);
      if (picked && !userInstance) entry = picked;
    }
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

/** Index of the argument the cursor is in: the commas written before it. */
const typedIndex = (call: Node, pos: Pos): number => {
  const args = call.childForFieldName("arguments");
  let n = 0;
  for (let i = 0; i < (args?.childCount ?? 0); i++) {
    const child = args!.child(i)!;
    if (
      child.type === "," &&
      beforeOrAt(pos, child.endPosition.row, child.endPosition.column)
    ) n++;
  }
  return n;
};

/** The method a call on `self` reaches from this node: the enclosing class
 * chain (instance or singleton side, as `self` is here), then a top-level
 * def, which every object answers to. Several top-level defs of one name in
 * other files stay quiet. */
const selfMethod = (
  ctx: Ctx,
  uri: string,
  call: Node,
  method: string,
): Def | undefined => {
  const kind = selfKind(call);
  if (kind === "skip") return undefined;
  const ns = ctx.resolver.enclosingNamespace(call);
  const own = ns
    ? ctx.resolver.nearestMethod(ns, method, kind === "singleton")
    : undefined;
  if (own) return own;
  const top = (ctx.ws.defs.get(method) ?? []).filter((d) =>
    d.kind === "method" && !d.container && !d.singleton
  );
  const here = top.filter((d) => d.uri === uri);
  // A later def in the same file replaces an earlier one.
  if (here.length > 0) return here.at(-1);
  return top.length === 1 ? top[0] : undefined;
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

const arity = (sig: YardSig) => {
  const params = sig.params.filter((p) => !p.label.startsWith("&"));
  return {
    rest: params.some((p) => p.rest),
    required: params.filter((p) => !p.rest && !p.optional).length,
    optional: params.filter((p) => p.optional).length,
  };
};

const fits = (sig: YardSig, count: number): boolean => {
  const { rest, required, optional } = arity(sig);
  return count >= required && (rest || count <= required + optional);
};

/** True when the overload has a parameter for `count` arguments. */
const holds = (sig: YardSig, count: number): boolean => {
  const { rest, required, optional } = arity(sig);
  return rest || count <= required + optional;
};

/** The overload for the argument being typed. `move(1, |)` is typing a second
 * argument, so `move(point)` is out even though one argument is written. A
 * cursor past the last comma needs an overload with room for one more: when
 * exactly one has it, that is the one. Otherwise the written arguments
 * decide, among the overloads with room. Zero or several stay quiet. */
const pickOverload = (
  overloads: YardSig[],
  call: Node,
  pos: Pos,
): YardSig | null => {
  const written = argCount(call);
  const typed = typedIndex(call, pos);
  const needed = typed >= written && typed > 0 ? typed + 1 : written;
  const room = overloads.filter((s) => holds(s, needed));
  if (needed > written && room.length === 1) return room[0]!;
  const fit = room.filter((s) => fits(s, written));
  return fit.length === 1 ? fit[0]! : null;
};

const pieceOf = (
  name: string,
  label: string,
  type: string | undefined,
): string => type ? `${name}: ${formatType(type)}` : label;

const renderUser = (
  ctx: Ctx,
  target: Def,
  call: Node,
  pos: Pos,
  head: string,
  requireTypes: boolean,
): unknown => {
  const { resolver } = ctx;
  const overloads = target.tags?.overloads ?? [];
  let pieces: string[];
  let ret: string | undefined;
  if (overloads.length) {
    const sig = pickOverload(overloads, call, pos);
    if (!sig) return null;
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
    if (requireTypes && !typed) return null;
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
      label: `${head}(${pieces.join(", ")})${arrow}`,
      ...doc,
      parameters: pieces.map((label) => ({ label })),
    }],
    activeSignature: 0,
    activeParameter: pieces.length === 0
      ? 0
      : Math.min(active, pieces.length - 1),
  };
};

const superSignature = (
  ctx: Ctx,
  uri: string,
  call: Node,
  pos: Pos,
): unknown => {
  const method = enclosingMethod(call);
  const nameNode = method?.childForFieldName("name");
  if (!method || !nameNode) return null;
  const def = (ctx.ws.defs.get(nameNode.text) ?? []).find((d) =>
    d.uri === uri && d.kind === "method" &&
    d.range.start.line === nameNode.startPosition.row &&
    d.range.start.character === nameNode.startPosition.column
  );
  if (!def) return null;
  // `super` forwards to the method we're in, typed or not.
  return renderUser(ctx, def, call, pos, "super", false);
};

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
  const bare = unwrapParens(recv) ?? recv;
  if (bare.type === "self") {
    def = selfMethod(ctx, uri, call, method);
  } else if (bare.type === "constant" || bare.type === "scope_resolution") {
    // `(Game)::Host` and `(Foo::Bar)` name that class. `Game::(Host)` is a call.
    const path = constantPath(bare);
    const q = path
      ? resolver.resolveConstName(path, resolver.lexicalScopes(bare))
      : null;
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
  return renderUser(ctx, def, call, pos, `${receiver}.${method}`, true);
};
