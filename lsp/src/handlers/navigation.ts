import { nodeRange } from "../analyze.ts";
import { constantPath, unwrapParens } from "../resolve.ts";
import type { Def, Loc, Pos } from "../types.ts";
import type { Ctx } from "./ctx.ts";

export const definition = (ctx: Ctx, uri: string, pos: Pos): Loc[] => {
  const { ws, resolver } = ctx;
  const word = resolver.wordAt(uri, pos);
  if (!word) return [];
  const local = resolver.resolveLocal(uri, pos, word);
  if (local) return [{ uri, range: nodeRange(local.node) }];

  // A bare constant jumps only where Ruby's lexical lookup would reach it
  // (enclosing namespaces, then top-level) — not an unrelated namespace that
  // shares the name.
  const node = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  if (node?.type === "constant") {
    const parent = node.parent;
    // `A::QUX` and the `Bar` of `class Foo::Bar` (stored under `Foo::Bar`)
    // resolve as the whole path. A bare constant stays lexical. The left-hand
    // scope of a path keeps the old homonym lookup.
    if (
      parent?.type === "scope_resolution" &&
      parent.childForFieldName("name")?.id === node.id
    ) {
      // `Game::(Host)::Player` is a call in the path, not `Game::Host::Player`.
      const path = constantPath(parent);
      if (!path) return [];
      const def = resolver.resolveConst(
        path,
        resolver.enclosingNamespace(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
    if (parent?.type !== "scope_resolution") {
      const def = resolver.resolveConst(
        word,
        resolver.enclosingNamespace(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
  }

  const found = ws.defs.get(word) ?? [];

  let narrowed = found;
  if (found.length > 1) {
    // A one-hop inferred receiver type filters candidates to that class chain,
    // ahead of the enclosing-class/superclass/same-file tiers.
    const typed = receiverNarrow(ctx, uri, pos, found);
    narrowed = typed ?? resolver.contextCandidates(uri, pos, found) ?? found;
  }
  return narrowed.map(({ uri, range }) => ({ uri, range }));
};

// When `word` is the method of a call `recv.word`, type `recv` one hop and keep
// only candidates defined on that class or its superclass chain. methodsOf
// returns the same Def references stored in the index, so an identity test is
// exact. null when nothing types or the filter is empty (fall through).
const receiverNarrow = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  found: Def[],
): Def[] | null => {
  const { ws, resolver } = ctx;
  const node = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  const call = node?.parent?.type === "call" &&
      node.parent.childForFieldName("method")?.id === node.id
    ? node.parent
    : null;
  const recv = call?.childForFieldName("receiver");
  if (!recv) return null;
  // `Foo::Bar.baz` and `(Foo::Bar).baz` — receiverType does not type a scope
  // path. A bare `Factory.build` stays unresolved here so an ambiguous name
  // is unchanged.
  const bare = unwrapParens(recv) ?? recv;
  const scopeRecv = bare.type === "scope_resolution";
  let cls = resolver.receiverType(uri, recv)?.class;
  if (!cls && scopeRecv) {
    const path = constantPath(bare);
    cls = path
      ? resolver.resolveConstName(path, resolver.enclosingNamespace(bare)) ??
        undefined
      : undefined;
  }
  if (!cls) return null;
  // A constant path is the class; an ivar typed by `.new` is an instance.
  // An empty side falls back, so a lone method stays visible.
  const wantSingleton = scopeRecv;
  const preferred = new Set(
    resolver.methodsOf(cls, wantSingleton ? { singleton: true } : {}),
  );
  let inChain = found.filter((f) => preferred.has(f));
  if (inChain.length === 0) {
    const both = new Set([
      ...resolver.methodsOf(cls),
      ...resolver.methodsOf(cls, { singleton: true }),
    ]);
    inChain = found.filter((f) => both.has(f));
  }
  return inChain.length > 0 ? inChain : null;
};

export const references = (ctx: Ctx, uri: string, pos: Pos): Loc[] => {
  const { ws, resolver } = ctx;
  const word = resolver.wordAt(uri, pos);
  if (!word) return [];

  // A local's references live inside its method, not across the workspace.
  const local = resolver.resolveLocal(uri, pos, word);
  const scope = local
    ? {
      uri,
      from: local.method.startPosition.row,
      to: local.method.endPosition.row,
    }
    : null;

  const out: Loc[] = [];
  // `\b` never matches after `?`, `!`, or `=`.
  const pattern = new RegExp(
    `(?<![\\w])${word.replace(/[?!]/g, "\\$&")}(?![\\w])`,
    "g",
  );
  for (const fileUri of ws.fileUris()) {
    if (scope && fileUri !== scope.uri) continue;
    const lines = (ws.fileText(fileUri) ?? "").split("\n");
    for (let line = 0; line < lines.length; line++) {
      if (scope && (line < scope.from || line > scope.to)) continue;
      for (const match of lines[line].matchAll(pattern)) {
        const start = match.index!;
        out.push({
          uri: fileUri,
          range: {
            start: { line, character: start },
            end: { line, character: start + word.length },
          },
        });
      }
    }
  }
  return out;
};
