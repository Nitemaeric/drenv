// drenv lsp — production entry. Wires the src/ modules over stdio; all logic
// lives in those modules (behavior reference: git history of this file).
import { basename, fromFileUrl, resolve } from "@std/path";

import { Connection, readMessages, type RpcMessage } from "./src/protocol.ts";
import { Ruby } from "./src/ruby.ts";
import {
  detectProjectDirs,
  detectWorkspaceEngine,
  type RootAlias,
  rootAliases,
  Workspace,
  workspaceUri,
} from "./src/workspace.ts";
import { Resolver } from "./src/resolve.ts";
import { YardRenderer } from "./src/yard.ts";
import { EngineIndex } from "./src/engine.ts";
import type { Ctx } from "./src/handlers/ctx.ts";
import { completion } from "./src/handlers/completion.ts";
import { hover } from "./src/handlers/hover.ts";
import { definition, references } from "./src/handlers/navigation.ts";
import { signatureHelp } from "./src/handlers/signature.ts";
import { diagnostics } from "./src/handlers/diagnostics.ts";
import {
  manifestCompletion,
  manifestDiagnostics,
} from "./src/handlers/manifest.ts";
import { nodeRange } from "./src/analyze.ts";
import type { Loc, Pos } from "./src/types.ts";

/** How long the editor must be quiet before diagnostics follow an edit. */
const DEBOUNCE_MS = 150;

/** LSP `exit` status: 0 after `shutdown`, 1 if `exit` arrives first. */
export const exitStatus = (shutdownReceived: boolean): number =>
  shutdownReceived ? 0 : 1;

// Only `drenv.toml` gets the manifest service; every other `.toml` is ignored,
// and toml never enters the ruby index.
const isToml = (uri: string) => uri.endsWith(".toml");
// Only Ruby enters the Ruby index; a README or YAML buffer is left alone.
const isRuby = (uri: string, languageId: unknown) =>
  languageId === "ruby" || uri.endsWith(".rb");
// Only a file on disk is a manifest: `fromFileUrl` throws on `untitled:`.
const isManifest = (uri: string) =>
  uri.startsWith("file:") && basename(fromFileUrl(uri)) === "drenv.toml";

/** LSP ends a line at a bare `\r` too. The parser and the handlers end one at
 * `\n` only, and the swap moves no position. */
const newlines = (text: string): string => text.replace(/\r(?!\n)/g, "\n");

/** The requests this server answers. */
const REQUESTS = new Set(
  [
    "didOpen",
    "didChange",
    "didSave",
    "didClose",
    "completion",
    "signatureHelp",
    "hover",
    "definition",
    "references",
  ].map((name) => `textDocument/${name}`),
);

/** `locs` less the places that declare what was asked about: the binding of a
 * local, or else every def written there. */
const withoutDeclarations = (
  { ws, resolver }: Ctx,
  uri: string,
  pos: Pos,
  locs: Loc[],
): Loc[] => {
  const word = resolver.wordAt(uri, pos);
  const local = word ? resolver.resolveLocal(uri, pos, word) : null;
  const sites: Loc[] = local
    ? [{ uri, range: nodeRange(local.node) }]
    : [...ws.defs.values()].flat();
  const byLine = new Map<string, Loc[]>();
  for (const site of sites) {
    const key = `${site.range.start.line} ${site.uri}`;
    const line = byLine.get(key);
    if (line) line.push(site);
    else byLine.set(key, [site]);
  }
  return locs.filter((loc) =>
    !byLine.get(`${loc.range.start.line} ${loc.uri}`)?.some(({ range }) =>
      range.start.character <= loc.range.start.character &&
      range.end.character >= loc.range.end.character
    )
  );
};

// Apply LSP contentChanges to a plain string (manifest buffers stay out of the
// tree-sitter overlay). JS string indices are UTF-16 code units, matching the
// LSP position encoding we negotiate.
export /** Index of the next `\n` or `\r`. A column must not land past that break. */
const lineBreak = (text: string, from: number): number => {
  const nl = text.indexOf("\n", from);
  const cr = text.indexOf("\r", from);
  if (nl === -1) return cr;
  if (cr === -1) return nl;
  return Math.min(nl, cr);
};

export const offsetAt = (text: string, pos: Pos): number => {
  let offset = 0;
  for (let line = 0; line < pos.line; line++) {
    const br = lineBreak(text, offset);
    if (br === -1) return text.length;
    offset = text[br] === "\r" && text[br + 1] === "\n" ? br + 2 : br + 1;
  }
  const br = lineBreak(text, offset);
  const lineEnd = br === -1 ? text.length : br;
  return Math.min(offset + pos.character, lineEnd);
};

// deno-lint-ignore no-explicit-any
const applyTextChanges = (text: string, changes: any[]): string => {
  for (const change of changes) {
    if (change.range === undefined) {
      text = change.text;
      continue;
    }
    const start = offsetAt(text, change.range.start);
    const end = offsetAt(text, change.range.end);
    text = text.slice(0, start) + change.text + text.slice(end);
  }
  return text;
};

// A watch event can fire before the writer's bytes are flushed to a state a
// separate process reads, and heavy fd pressure makes an open transiently fail.
// Freshly created files can be transiently locked (Windows antivirus scans
// hold them for hundreds of ms) — back off up to ~1.5s before giving up.
// A file that is not there is not locked: it gets one short retry, since every
// request waits behind this read, and its deletion arrives as its own event.
const readWatchedFile = async (path: string): Promise<string> => {
  for (let attempt = 0;; attempt++) {
    try {
      return await Deno.readTextFile(path);
    } catch (error) {
      const gone = error instanceof Deno.errors.NotFound ||
        error instanceof Deno.errors.IsADirectory;
      if (attempt >= (gone ? 1 : 6)) throw error;
      await new Promise((r) => setTimeout(r, 25 * 2 ** attempt));
    }
  }
};

/** The directory a `file:` uri names, or null: other schemes have none. */
const folderPath = (uri: string): string | null => {
  try {
    return resolve(fromFileUrl(uri));
  } catch {
    return null;
  }
};

const folderPaths = (folders: { uri: string }[]): string[] =>
  folders.flatMap((f) => folderPath(f.uri) ?? []);

/** The directories the editor has open. `workspaceFolders` wins over the
 * deprecated `rootUri` and `rootPath`. */
// deno-lint-ignore no-explicit-any
const openedFolders = (params: any): string[] => {
  if (params.workspaceFolders?.length) {
    return folderPaths(params.workspaceFolders);
  }
  if (params.rootUri) return folderPaths([{ uri: params.rootUri }]);
  return [resolve(params.rootPath ?? Deno.cwd())];
};

export default async function lsp() {
  const ruby = await Ruby.init();
  const conn = new Connection(Deno.stdout);

  let ctx: Ctx | null = null;
  let dormant = false;
  // Whether the client takes `client/registerCapability` for watched files.
  let watches = false;
  let initialized = false;
  let shutdownReceived = false;
  let folders: string[] = [];
  let roots: string[] = [];
  let indexedRoots = new Set<string>();

  // Buffers the editor holds open: their in-memory overlay wins over disk, so
  // watched-file events must not clobber them.
  const openUris = new Set<string>();

  // Open `drenv.toml` buffers, held as raw text (never the ruby index).
  const tomlDocs = new Map<string, string>();

  // Every uri is held in `workspaceUri` form, the spelling the scan writes for
  // that file on disk. Replies about an open document use the spelling the
  // client opened it with.
  let aliases: RootAlias[] = [];
  // An open document keeps its key if the folders change under it.
  const openKeys = new Map<string, string>();
  const toKey = (uri: string) =>
    openKeys.get(uri) ?? workspaceUri(uri, aliases);
  const clientUris = new Map<string, string>();
  const toClient = (uri: string) => clientUris.get(uri) ?? uri;
  const locsToClient = (locs: { uri: string }[]) =>
    locs.map((loc) => ({ ...loc, uri: toClient(loc.uri) }));

  // What was last sent for each open Ruby buffer.
  const published = new Map<string, string>();
  // False until the workspace has been walked for the perf hints, which takes
  // a while in a large one. A file opened before then is answered without
  // them, and the publish that follows adds them.
  let walked = false;
  const publishDiagnostics = async (
    uri: string,
    { onlyIfChanged = false, hints = true } = {},
  ) => {
    const found = ctx ? diagnostics(ctx, uri, { hints }) : [];
    walked ||= hints;
    const sent = JSON.stringify(found);
    if (onlyIfChanged && published.get(uri) === sent) return;
    published.set(uri, sent);
    await conn.notify("textDocument/publishDiagnostics", {
      uri: toClient(uri),
      diagnostics: found,
    });
  };

  // Edited buffers waiting for the editor to be quiet. The next edit starts
  // the wait over.
  const edited = new Set<string>();
  let waiting: ReturnType<typeof setTimeout> | undefined;
  const publishEdited = async () => {
    const now = [...edited];
    edited.clear();
    for (const u of now) {
      if (openUris.has(u)) await publishDiagnostics(u);
    }
    for (const u of openUris) {
      if (!now.includes(u)) {
        await publishDiagnostics(u, { onlyIfChanged: true });
      }
    }
  };
  const publishSoon = (uri?: string) => {
    if (uri !== undefined) edited.add(uri);
    clearTimeout(waiting);
    // A timer is outside the dispatch loop's catch.
    waiting = setTimeout(
      () =>
        publishEdited().catch((e) =>
          console.error("drenv-lsp:", e instanceof Error ? e.stack : e)
        ),
      DEBOUNCE_MS,
    );
  };

  const publishManifest = (uri: string) =>
    conn.notify("textDocument/publishDiagnostics", {
      uri: toClient(uri),
      diagnostics: manifestDiagnostics(tomlDocs.get(uri) ?? ""),
    });

  /** The project directories in `folders`, and what follows from them. */
  const locateProjects = async () => {
    const found = await Promise.all(folders.map(detectProjectDirs));
    roots = [...new Set(found.flat())];
    indexedRoots = new Set([...folders, ...roots].map((p) => resolve(p)));
    aliases = rootAliases(indexedRoots);
  };

  /** Re-reads the workspace from disk. Open buffers keep their own text. */
  const rescan = async () => {
    if (!ctx) return;
    const overlays = new Map<string, string>();
    for (const u of openUris) {
      const t = ctx.ws.fileText(u);
      if (t !== undefined) overlays.set(u, t);
    }
    await ctx.ws.scan(roots, indexedRoots);
    for (const [u, t] of overlays) ctx.ws.indexFile(u, t);
  };

  const initialize = async (id: number | string, params: any) => {
    initialized = true;
    watches = params.capabilities?.workspace?.didChangeWatchedFiles
      ?.dynamicRegistration === true;
    folders = openedFolders(params);
    await locateProjects();
    if (roots.length === 0) {
      dormant = true;
      await conn.respond(id, {
        capabilities: {},
        serverInfo: { name: "drenv-lsp", version: "1.0 (dormant)" },
      });
      return;
    }

    const ws = new Workspace(ruby);
    // An engine unpacked in the workspace (docs/oss beside mygame/) wins over
    // drenv-managed versions: it's the version the project actually runs, and
    // works even when drenv manages no copy of it.
    let wsEngine: string | null = null;
    for (const folder of folders) {
      wsEngine ??= await detectWorkspaceEngine(folder, roots);
    }
    const engine = wsEngine
      ? await EngineIndex.build(ruby, { rootDir: wsEngine })
      : await EngineIndex.build(ruby);
    await ws.scan(roots, indexedRoots);

    const resolver = new Resolver(ws);
    ctx = { ws, resolver, yard: new YardRenderer(resolver), engine };

    const capabilities: Record<string, unknown> = {
      // `change: 2` is incremental.
      textDocumentSync: { openClose: true, change: 2, save: true },
      completionProvider: { triggerCharacters: [".", "@", ":"] },
      signatureHelpProvider: { triggerCharacters: ["(", ",", " "] },
      hoverProvider: true,
      definitionProvider: true,
      referencesProvider: true,
      workspace: {
        workspaceFolders: { supported: true, changeNotifications: true },
      },
    };
    // Our internals are UTF-16 already; only advertise it when the client asks.
    if (Array.isArray(params.capabilities?.general?.positionEncodings)) {
      capabilities.positionEncoding = "utf-16";
    }

    await conn.respond(id, {
      capabilities,
      serverInfo: { name: "drenv-lsp", version: "1.0" },
    });
  };

  // A live game project asks the client to watch the trees drenv owns, so
  // out-of-editor changes (bundle/add/update, generated files) stay indexed.
  const registerWatchers = () =>
    conn.request("client/registerCapability", {
      registrations: [{
        id: "drenv-watchers",
        method: "workspace/didChangeWatchedFiles",
        registerOptions: {
          watchers: [
            { globPattern: "**/*.rb" },
            { globPattern: "**/drenv.lock" },
            { globPattern: "**/drenv.toml" },
            // Deletions only: a deleted directory matches none of the above.
            { globPattern: "**/*", kind: 4 },
          ],
        },
      }],
    }).catch((e) => console.error("drenv-lsp: registerCapability failed:", e));

  const didChangeWatchedFiles = async (params: any) => {
    if (!ctx) return;
    let stale = false;
    for (const ev of params?.changes ?? []) {
      const uri = toKey(ev.uri);
      const type: number = ev.type; // 1 Created, 2 Changed, 3 Deleted
      // A deleted directory arrives as one event for the directory itself.
      if (type === 3) {
        const inside = uri.endsWith("/") ? uri : `${uri}/`;
        for (const u of [...ctx.ws.fileUris()]) {
          if (u.startsWith(inside) && !openUris.has(u)) ctx.ws.removeFile(u);
        }
      }
      if (uri.endsWith(".rb")) {
        // An open buffer's overlay is authoritative over disk; skip every watch
        // event for it, including deletes — dropping a live overlay would leave
        // hover/completion with empty content until the next didChange.
        if (openUris.has(uri)) continue;
        // A file the scan would not index (a vendored twin, a file outside
        // the scanned trees) stays out, as it would after a restart.
        if (
          type === 3 || !await ctx.ws.wouldScan(uri, roots, indexedRoots)
        ) {
          ctx.ws.removeFile(uri);
        } else {
          try {
            ctx.ws.indexFromDisk(
              uri,
              await readWatchedFile(fromFileUrl(uri)),
            );
          } catch {
            ctx.ws.removeFile(uri);
          }
        }
      } else if (uri.endsWith("drenv.lock")) {
        stale = true;
      } else if (isManifest(uri)) {
        // A manifest change may alter the dependency graph (re-scan), and — for
        // a drenv.toml with no open buffer — refreshes its manifest diagnostics
        // from disk. Open buffers keep their overlay and refresh via didChange.
        stale = true;
        if (!tomlDocs.has(uri)) {
          const diagnostics = await Deno.readTextFile(fromFileUrl(uri))
            .then((t) => manifestDiagnostics(t))
            .catch(() => []);
          await conn.notify("textDocument/publishDiagnostics", {
            uri: ev.uri,
            diagnostics,
          });
        }
      }
    }

    if (stale) await rescan();

    for (const u of openUris) await publishDiagnostics(u);
  };

  // The engine stays the one chosen at `initialize`.
  // deno-lint-ignore no-explicit-any
  const didChangeWorkspaceFolders = async (params: any) => {
    if (!ctx) return;
    const removed = new Set(folderPaths(params.event.removed));
    folders = [
      ...new Set([
        ...folders.filter((f) => !removed.has(f)),
        ...folderPaths(params.event.added),
      ]),
    ];
    await locateProjects();
    await rescan();
    // A scan drops what is gone from disk, not what is no longer open here.
    for (const u of [...ctx.ws.fileUris()]) {
      if (openUris.has(u)) continue;
      if (!await ctx.ws.wouldScan(u, roots, indexedRoots)) {
        ctx.ws.removeFile(u);
      }
    }
    for (const u of openUris) await publishDiagnostics(u);
  };

  // Closing a buffer the scan would index re-reads it from disk (dropping the
  // unsaved overlay); any other buffer is removed entirely — references scans
  // every fileText entry, and a vendored twin must not come back.
  const didClose = async (uri: string) => {
    openUris.delete(uri);
    clientUris.delete(uri);
    if (!ctx) return;
    if (!await ctx.ws.wouldScan(uri, roots, indexedRoots)) {
      ctx.ws.removeFile(uri);
      return;
    }
    try {
      const text = await Deno.readTextFile(fromFileUrl(uri));
      ctx.ws.indexFromDisk(uri, text);
    } catch {
      ctx.ws.removeFile(uri);
    }
  };

  // deno-lint-ignore no-explicit-any
  const dispatch = async (msg: RpcMessage & { params?: any }) => {
    const { id, method, params } = msg;

    if (method === "$/cancelRequest") {
      // The dispatch loop is fully serialized (`for await ... await dispatch`),
      // so by the time a $/cancelRequest is read its target has already been
      // handled and answered — there is nothing in flight left to cancel. Drop
      // it rather than tracking ids that would never be matched (an unbounded
      // leak on cancel-heavy clients).
      return;
    }

    if (method === "exit") Deno.exit(exitStatus(shutdownReceived));

    if (method === "shutdown" && !shutdownReceived) {
      shutdownReceived = true;
      return conn.respond(id!, null);
    }

    // After shutdown the server must not keep serving other requests.
    if (shutdownReceived) {
      if (id !== undefined) {
        await conn.error(id, -32600, "server shutting down");
      }
      return;
    }

    // LSP: a request before `initialize` is ServerNotInitialized (-32002).
    // A notification (no id) is dropped. `exit` and `shutdown` are handled above.
    if (!initialized && method !== "initialize") {
      if (id !== undefined) {
        await conn.error(id, -32002, "server not initialized");
      }
      return;
    }

    if (method === "initialize" && initialized) {
      if (id !== undefined) {
        await conn.error(id, -32600, "server already initialized");
      }
      return;
    }

    const notFound = () =>
      conn.error(id!, -32601, `method not found: ${method}`);

    if (dormant) {
      if (id === undefined) return;
      return REQUESTS.has(method!) ? conn.respond(id, null) : notFound();
    }

    const sentUri = params?.textDocument?.uri;
    if (typeof sentUri === "string") {
      params.textDocument.uri = toKey(sentUri);
    }

    switch (method) {
      case "initialize":
        return initialize(id!, params);

      case "initialized":
        // Fire-and-forget: the reply routes back through handleResponse, so
        // awaiting it here would deadlock the single dispatch loop.
        if (ctx && watches) registerWatchers();
        return;

      case "textDocument/didOpen": {
        const uri = params.textDocument.uri;
        clientUris.set(uri, sentUri);
        openKeys.set(sentUri, uri);
        if (isToml(uri)) {
          if (isManifest(uri)) {
            tomlDocs.set(uri, params.textDocument.text);
            await publishManifest(uri);
          }
        } else if (isRuby(uri, params.textDocument.languageId)) {
          openUris.add(uri);
          ctx?.ws.indexFile(uri, newlines(params.textDocument.text));
          await publishDiagnostics(uri, { hints: walked });
          publishSoon();
        }
        // These are notifications. A client that sends an id still needs a reply.
        if (id !== undefined) await conn.respond(id, null);
        return;
      }

      case "textDocument/didChange": {
        const uri = params.textDocument.uri;
        const changes = params.contentChanges.map(
          // deno-lint-ignore no-explicit-any
          (c: any) => ({ ...c, text: newlines(c.text) }),
        );
        if (isToml(uri)) {
          if (isManifest(uri)) {
            tomlDocs.set(
              uri,
              applyTextChanges(tomlDocs.get(uri) ?? "", changes),
            );
            await publishManifest(uri);
          }
        } else if (ctx && openUris.has(uri)) {
          if (changes.length === 1 && changes[0].range === undefined) {
            ctx.ws.indexFile(uri, changes[0].text); // full-text fallback
          } else {
            ctx.ws.applyEdits(uri, changes);
          }
          publishSoon(uri);
        }
        if (id !== undefined) await conn.respond(id, null);
        return;
      }

      case "textDocument/didSave": {
        // A saved line is finished: report what was held back while typing.
        const uri = params.textDocument.uri;
        if (ctx && openUris.has(uri) && ctx.ws.typing?.uri === uri) {
          ctx.ws.typing = null;
          await publishDiagnostics(uri);
        }
        if (id !== undefined) await conn.respond(id, null);
        return;
      }

      case "textDocument/didClose": {
        const uri = params.textDocument.uri;
        openKeys.delete(sentUri!);
        if (isToml(uri)) {
          if (tomlDocs.delete(uri)) {
            await conn.notify("textDocument/publishDiagnostics", {
              uri: sentUri,
              diagnostics: [],
            });
          }
          clientUris.delete(uri);
        } else {
          const wasOpen = openUris.has(uri);
          await didClose(uri);
          // Nothing republishes a closed file, so what it was told would stay.
          if (wasOpen) {
            published.delete(uri);
            await conn.notify("textDocument/publishDiagnostics", {
              uri: sentUri,
              diagnostics: [],
            });
            // An edit can change what another open file is told: which
            // methods a module has, and whether a method runs from `tick`.
            publishSoon();
          }
        }
        if (id !== undefined) await conn.respond(id, null);
        return;
      }

      case "workspace/didChangeWatchedFiles":
        return didChangeWatchedFiles(params);

      case "workspace/didChangeWorkspaceFolders":
        return didChangeWorkspaceFolders(params);

      case "textDocument/completion": {
        const uri = params.textDocument.uri;
        if (isToml(uri)) {
          return conn.respond(
            id!,
            isManifest(uri)
              ? manifestCompletion(tomlDocs.get(uri) ?? "", params.position)
              : [],
          );
        }
        // `:` opens the menu in `Game::` and `h[:`, not after a label (`x:`).
        const { line, character } = params.position;
        const opens = params.context?.triggerCharacter !== ":" ||
          /(?:\S::|[^\s[(,]\[\s*:)$/.test(
            (ctx?.ws.fileText(uri) ?? "").split("\n")[line]
              ?.slice(0, character) ?? "",
          );
        return conn.respond(
          id!,
          ctx && opens ? completion(ctx, uri, params.position) : [],
        );
      }

      case "textDocument/signatureHelp":
        return conn.respond(
          id!,
          ctx
            ? signatureHelp(ctx, params.textDocument.uri, params.position)
            : null,
        );

      case "textDocument/hover":
        return conn.respond(
          id!,
          ctx ? hover(ctx, params.textDocument.uri, params.position) : null,
        );

      case "textDocument/definition":
        return conn.respond(
          id!,
          ctx
            ? locsToClient(
              definition(ctx, params.textDocument.uri, params.position),
            )
            : [],
        );

      case "textDocument/references": {
        if (!ctx) return conn.respond(id!, []);
        const { uri } = params.textDocument;
        let found = references(ctx, uri, params.position);
        if (params.context?.includeDeclaration === false) {
          found = withoutDeclarations(ctx, uri, params.position, found);
        }
        return conn.respond(id!, locsToClient(found));
      }

      default:
        if (id !== undefined) await notFound();
    }
  };

  const messages = readMessages(
    Deno.stdin.readable,
    () => conn.error(null, -32700, "parse error").catch(() => {}),
  );
  for await (const msg of messages) {
    // `null`, a batch, or an object that is neither a request nor a response.
    if (msg?.method === undefined && msg?.id === undefined) {
      await conn.error(null, -32600, "invalid request").catch(() => {});
      continue;
    }
    // A response (id, no method) settles a server→client request; never dispatch.
    if (msg.method === undefined && msg.id !== undefined) {
      conn.handleResponse(msg);
      continue;
    }
    try {
      await dispatch(msg);
    } catch (error) {
      console.error("drenv-lsp:", error instanceof Error ? error.stack : error);
      // A handler crash must never kill the server; requests still get a reply.
      if (msg.id !== undefined) {
        await conn.error(msg.id, -32603, String(error)).catch(() => {});
      }
    }
  }
  clearTimeout(waiting);
}
