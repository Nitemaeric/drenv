import {
  constantPath,
  CORE_CLASSES,
  enclosingMethod,
  unwrapParens,
} from "../resolve.ts";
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
  const node = commaCall(here) ?? commaCall(prev) ?? callFrom(prev);
  if (!node) return null;

  const methodNode = node.childForFieldName("method");
  if (methodNode?.type === "super") {
    return superSignature(ctx, uri, node, pos);
  }

  const receiverNode = node.childForFieldName("receiver");
  const receiver = receiverNode?.text;
  let method = methodNode?.text;
  if (!receiverNode || !receiver || !method) return null;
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
    engineReceiverKey(receiverNode) ?? receiver,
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
  if (bare.type === "constant" || bare.type === "scope_resolution") {
    // `(Game)::Host` and `(Foo::Bar)` name that class. `Game::(Host)` is a call.
    const path = constantPath(bare);
    const q = path
      ? resolver.resolveConstName(path, resolver.enclosingNamespace(bare))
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
