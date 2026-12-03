import { nodeRange } from "../analyze.ts";
import { constantPath } from "../resolve.ts";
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
        resolver.lexicalScopes(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
    if (parent?.type !== "scope_resolution") {
      const def = resolver.resolveConst(
        word,
        resolver.lexicalScopes(node),
      );
      return def ? [{ uri: def.uri, range: def.range }] : [];
    }
  }

  const found = ws.defs.get(word) ?? [];

  let narrowed = found;
  if (found.length > 1) {
    // A one-hop inferred receiver type filters candidates to that class chain,
    // ahead of the enclosing-class/superclass/same-file tiers.
    const typed = receiverNarrow(ctx, uri, pos, word);
    narrowed = typed ?? resolver.contextCandidates(uri, pos, found) ?? found;
  }
  return narrowed.map(({ uri, range }) => ({ uri, range }));
};

// When `word` is the method of a call `recv.word`, type `recv` one hop and keep
// the defs Ruby dispatches to: `callTargets`, the same path hover reads, so the
// two agree. null when nothing types (fall through to the context tiers).
const receiverNarrow = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  word: string,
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
  const targets = resolver.callTargets(uri, recv, word);
  return targets.length > 0 ? targets : null;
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
