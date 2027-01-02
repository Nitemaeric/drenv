// server.ts is a stdio dispatch loop over closures, so it's exercised the way
// an editor would: spawn the entry as a subprocess and drive the LSP protocol.
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { dirname, join, toFileUrl } from "@std/path";

import { exitStatus, offsetAt } from "./server.ts";
import { Editor } from "./src/testing/client.ts";

Deno.test("exit status is 1 before shutdown and 0 after", () => {
  assertEquals(exitStatus(false), 1);
  assertEquals(exitStatus(true), 0);
});

Deno.test("offsetAt clamps a column to the end of its line", () => {
  assertEquals(offsetAt("hello\nworld", { line: 0, character: 100 }), 5);
  assertEquals(offsetAt("hello\nworld", { line: 0, character: 2 }), 2);
  assertEquals(offsetAt("ab\ncd\nef", { line: 1, character: 50 }), 5);
  // Past the line stays before the break, including CR and CRLF.
  assertEquals(offsetAt("ab\r\ncd", { line: 0, character: 100 }), 2);
  assertEquals(offsetAt("ab\r\ncd", { line: 1, character: 0 }), 4);
  assertEquals(offsetAt("ab\rcd", { line: 0, character: 100 }), 2);
  assertEquals(offsetAt("ab\rcd", { line: 1, character: 1 }), 4);
});

const MAIN_TS = join(import.meta.dirname!, "..", "main.ts");

type Session = {
  // deno-lint-ignore no-explicit-any
  request: (method: string, params: unknown) => Promise<any>;
  // deno-lint-ignore no-explicit-any
  requestBody: (method: string, params: unknown, rid?: number) => Promise<any>;
  notify: (method: string, params: unknown) => Promise<void>;
  // deno-lint-ignore no-explicit-any
  responses: () => any[];
  // deno-lint-ignore no-explicit-any
  inbound: () => any[];
  /** One frame with `body` as it is. */
  raw: (body: string) => Promise<void>;
  close: () => Promise<void>;
};

const openSession = (cwd: string): Session => {
  const proc = new Deno.Command(Deno.execPath(), {
    args: ["run", "-A", "--unstable-kv", MAIN_TS, "lsp"],
    cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "null",
  }).spawn();

  const w = proc.stdin.getWriter();
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  let id = 1;
  let buf = new Uint8Array(0);
  // deno-lint-ignore no-explicit-any
  const inbound: any[] = [];
  // deno-lint-ignore no-explicit-any
  const waiting = new Map<number, (r: any) => void>();

  // One write per frame: the pump replies to server->client requests without
  // awaiting, and split header/body writes from concurrent sends interleave on
  // the pipe, corrupting frames (the Windows CI flake).
  const send = async (message: unknown) => {
    const body = encoder.encode(JSON.stringify(message));
    const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
    const frame = new Uint8Array(header.length + body.length);
    frame.set(header);
    frame.set(body, header.length);
    await w.write(frame);
  };

  const pump = (async () => {
    for await (const chunk of proc.stdout) {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf);
      merged.set(chunk, buf.length);
      buf = merged;
      while (true) {
        const text = decoder.decode(buf);
        const headerEnd = text.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const length = Number(text.match(/Content-Length: (\d+)/i)?.[1] ?? 0);
        const bodyStart = encoder.encode(text.slice(0, headerEnd + 4)).length;
        if (buf.length < bodyStart + length) break;
        const body = JSON.parse(
          decoder.decode(buf.slice(bodyStart, bodyStart + length)),
        );
        buf = buf.slice(bodyStart + length);
        inbound.push(body);
        if (body.id !== undefined && body.method) {
          // Server→client request (registerCapability): a good client replies.
          send({ jsonrpc: "2.0", id: body.id, result: null });
        } else if (body.id !== undefined && waiting.has(body.id)) {
          waiting.get(body.id)!(body);
          waiting.delete(body.id);
        }
      }
    }
  })();

  // deno-lint-ignore no-explicit-any
  const requestBody = (
    method: string,
    params: unknown,
    rid = id++,
  ): Promise<any> => {
    // deno-lint-ignore no-explicit-any
    const promise = new Promise<any>((resolve, reject) => {
      waiting.set(rid, resolve);
      setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
    });
    send({ jsonrpc: "2.0", id: rid, method, params });
    return promise;
  };

  return {
    requestBody,
    request: (method, params) =>
      requestBody(method, params).then((body) => body.result),
    notify: (method, params) => send({ jsonrpc: "2.0", method, params }),
    responses: () =>
      inbound.filter((m) => m.id !== undefined && m.method === undefined),
    inbound: () => inbound,
    raw: async (body) => {
      const bytes = encoder.encode(body);
      await w.write(
        encoder.encode(`Content-Length: ${bytes.length}\r\n\r\n${body}`),
      );
    },
    close: async () => {
      await send({ jsonrpc: "2.0", method: "exit", params: null });
      try {
        w.releaseLock();
        proc.stdin.close();
      } catch { /* already closed */ }
      await proc.status;
      await pump.catch(() => {});
    },
  };
};

const beat = () => new Promise((r) => setTimeout(r, 400));

Deno.test("a buffer the parser throws on still gets diagnostics and recovers", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    await Deno.writeTextFile(mainPath, "def ok; end\n");
    const mainUri = toFileUrl(mainPath).href;

    const sess = openSession(root);
    await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    await sess.notify("textDocument/didOpen", {
      textDocument: {
        uri: mainUri,
        languageId: "ruby",
        version: 1,
        text: "def ok; end\n",
      },
    });
    // deno-lint-ignore no-explicit-any
    const published = (): any[] =>
      // deno-lint-ignore no-explicit-any
      sess.inbound().filter((m: any) =>
        m.method === "textDocument/publishDiagnostics" &&
        m.params.uri === mainUri
      );
    await beat();
    const clean = published().length;

    // The parser throws on a heredoc identifier this long.
    const id = "A".repeat(300);
    await sess.notify("textDocument/didChange", {
      textDocument: { uri: mainUri, version: 2 },
      contentChanges: [{ text: `X = <<~${id}\n  hi\n${id}\n` }],
    });
    await beat();
    const bad = published();
    assertEquals(bad.length, clean + 1, "the edit must still publish");
    assertEquals(bad.at(-1).params.diagnostics.length, 1);
    assert(bad.at(-1).params.diagnostics[0].message.includes("parser"));

    await sess.notify("textDocument/didChange", {
      textDocument: { uri: mainUri, version: 3 },
      contentChanges: [{ text: "def back; end\nback\n" }],
    });
    // deno-lint-ignore no-explicit-any
    const def: any = await sess.request("textDocument/definition", {
      textDocument: { uri: mainUri },
      position: { line: 1, character: 1 },
    });
    assertEquals(def?.length, 1);
    // Diagnostics follow an edit once the editor is quiet.
    await beat();
    assertEquals(published().at(-1).params.diagnostics, []);

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

// Creating a symlink on Windows needs a privilege CI may not have.
Deno.test({
  name: "one file on disk is one index entry, however the client spells it",
  ignore: Deno.build.os === "windows",
  fn: async () => {
    const tmp = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
    try {
      const real = join(tmp, "proj");
      const link = join(tmp, "link");
      await ensureDir(join(real, "mygame", "app"));
      const MAIN = "def tick args\n  helper_one\nend\n";
      const UTIL = "def helper_one\nend\n";
      await Deno.writeTextFile(join(real, "mygame", "app", "main.rb"), MAIN);
      await Deno.writeTextFile(join(real, "mygame", "app", "util.rb"), UTIL);
      await Deno.symlink(real, link);
      const mainUri = toFileUrl(join(link, "mygame", "app", "main.rb")).href;
      const realUtil = toFileUrl(join(real, "mygame", "app", "util.rb")).href;

      // The workspace is opened through the symlink.
      const sess = openSession(link);
      await sess.request("initialize", {
        processId: null,
        rootUri: toFileUrl(link).href,
        capabilities: {},
      });
      await sess.notify("textDocument/didOpen", {
        textDocument: {
          uri: mainUri,
          languageId: "ruby",
          version: 1,
          text: MAIN,
        },
      });
      const targets = async () =>
        ((await sess.request("textDocument/definition", {
          textDocument: { uri: mainUri },
          position: { line: 1, character: 4 },
        })) as { uri: string }[]).map((loc) => loc.uri);
      const linkUtil = toFileUrl(join(link, "mygame", "app", "util.rb")).href;
      assertEquals(await targets(), [linkUtil]);
      for (
        const sent of [
          realUtil, // the editor resolved the symlink
          linkUtil.replace("/app/", "/app//"),
          realUtil.replace("/app/", "/lib/../app/"),
        ]
      ) {
        await sess.notify("textDocument/didOpen", {
          textDocument: {
            uri: sent,
            languageId: "ruby",
            version: 1,
            text: UTIL,
          },
        });
        // While open, the reply uses the spelling the client opened.
        assertEquals(await targets(), [sent], `open ${sent}`);
        await sess.notify("textDocument/didClose", {
          textDocument: { uri: sent },
        });
        assertEquals(await targets(), [linkUtil], `closed ${sent}`);
      }
      await sess.close();
    } finally {
      await Deno.remove(tmp, { recursive: true }).catch(() => {});
    }
  },
});

Deno.test("a document that is not Ruby stays out of the Ruby index", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    const MAIN = "def tick args\n  readme_only\nend\n";
    await Deno.writeTextFile(mainPath, MAIN);
    const mainUri = toFileUrl(mainPath).href;
    const readmeUri = toFileUrl(join(root, "README.md")).href;

    const sess = openSession(root);
    await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    await sess.notify("textDocument/didOpen", {
      textDocument: {
        uri: readmeUri,
        languageId: "markdown",
        version: 1,
        text: "# Title\n\ndef readme_only\nend\n\nSome `code`: def (\n",
      },
    });
    await sess.notify("textDocument/didChange", {
      textDocument: { uri: readmeUri, version: 2 },
      contentChanges: [{ text: "def readme_only\nend\n(\n" }],
    });
    await sess.notify("textDocument/didOpen", {
      textDocument: {
        uri: mainUri,
        languageId: "ruby",
        version: 1,
        text: MAIN,
      },
    });
    // deno-lint-ignore no-explicit-any
    const def: any = await sess.request("textDocument/definition", {
      textDocument: { uri: mainUri },
      position: { line: 1, character: 4 },
    });
    assertEquals(def, []);
    const readmeDiagnostics = sess.inbound().filter((m) =>
      m.method === "textDocument/publishDiagnostics" &&
      m.params.uri === readmeUri && m.params.diagnostics.length > 0
    );
    assertEquals(readmeDiagnostics, []);

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("a .toml buffer that is not a file is not a manifest and does not throw", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const sess = openSession(root);
    await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    const uri = "untitled:/scratch/drenv.toml";
    await sess.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "toml", version: 1, text: "[x]\n" },
    });
    // A throwing handler still answers, with null. A non-manifest toml is [].
    assertEquals(
      await sess.request("textDocument/completion", {
        textDocument: { uri },
        position: { line: 0, character: 1 },
      }),
      [],
    );
    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("didChangeWatchedFiles Deleted preserves an open buffer's overlay", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    // On disk: no `overlay_only` def. It exists only in the unsaved overlay.
    await Deno.writeTextFile(mainPath, "def tick args\nend\n");
    const mainUri = toFileUrl(mainPath).href;

    const sess = openSession(root);
    // deno-lint-ignore no-explicit-any
    const init: any = await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    assert(
      init?.capabilities?.completionProvider,
      "fixture should activate the server, not go dormant",
    );
    await sess.notify("initialized", {});

    const OVERLAY =
      "def tick args\n  overlay_only args\nend\n\ndef overlay_only args\nend\n";
    await sess.notify("textDocument/didOpen", {
      textDocument: {
        uri: mainUri,
        languageId: "ruby",
        version: 1,
        text: OVERLAY,
      },
    });
    await beat();

    const callSite = {
      textDocument: { uri: mainUri },
      position: { line: 1, character: 4 },
    };
    // deno-lint-ignore no-explicit-any
    const before: any = await sess.request("textDocument/definition", callSite);
    assert(
      Array.isArray(before) && before.length === 1 &&
        before[0].range.start.line === 4,
      `overlay def should be indexed before the delete event (got ${
        JSON.stringify(before)
      })`,
    );

    // The file is deleted on disk while the buffer stays open. The overlay is
    // authoritative and must survive the watch event.
    await sess.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: mainUri, type: 3 }], // 3 = Deleted
    });
    await beat();

    // deno-lint-ignore no-explicit-any
    const after: any = await sess.request("textDocument/definition", callSite);
    assert(
      Array.isArray(after) && after.length === 1 &&
        after[0].range.start.line === 4,
      `open overlay must survive a watch delete (got ${JSON.stringify(after)})`,
    );

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("didChangeWatchedFiles Deleted still drops a file with no open buffer", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    await Deno.writeTextFile(
      join(root, "mygame", "app", "main.rb"),
      "def tick args\nend\n",
    );
    const extraPath = join(root, "mygame", "app", "extra.rb");
    const extraUri = toFileUrl(extraPath).href;

    const sess = openSession(root);
    // deno-lint-ignore no-explicit-any
    const init: any = await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    assert(init?.capabilities?.completionProvider);
    await sess.notify("initialized", {});

    await Deno.writeTextFile(extraPath, "def freshly_added args\nend\n");
    await sess.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: extraUri, type: 1 }], // 1 = Created
    });
    await beat();

    const defAt = {
      textDocument: { uri: extraUri },
      position: { line: 0, character: 6 },
    };
    // deno-lint-ignore no-explicit-any
    const created: any = await sess.request("textDocument/definition", defAt);
    assert(
      Array.isArray(created) && created.length === 1,
      `created file's defs should be navigable (got ${
        JSON.stringify(created)
      })`,
    );

    // Not open in any buffer: a delete event must remove it.
    await Deno.remove(extraPath).catch(() => {});
    await sess.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: extraUri, type: 3 }], // 3 = Deleted
    });
    await beat();

    // deno-lint-ignore no-explicit-any
    const deleted: any = await sess.request("textDocument/definition", defAt);
    assertEquals(deleted, [], "deleted non-open file's defs should be gone");

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("$/cancelRequest is a no-op that never wedges the request stream", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-server-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    await Deno.writeTextFile(mainPath, "def tick args\nend\n");
    const mainUri = toFileUrl(mainPath).href;

    const sess = openSession(root);
    // deno-lint-ignore no-explicit-any
    const init: any = await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    assert(init?.capabilities?.completionProvider);
    await sess.notify("initialized", {});

    // The serialized dispatch loop means a cancel is always read after its
    // target has been answered, so it can only ever be a no-op. It must not
    // emit a reply of its own nor break the stream for later requests.
    await sess.notify("$/cancelRequest", { id: 987654 });

    // deno-lint-ignore no-explicit-any
    const def: any = await sess.request("textDocument/definition", {
      textDocument: { uri: mainUri },
      position: { line: 0, character: 4 }, // on `tick`
    });
    assert(
      Array.isArray(def) && def.length === 1,
      `request after a cancel is still answered (got ${JSON.stringify(def)})`,
    );

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("indexes a DragonRuby engine unpacked in the workspace", async () => {
  // A raw DragonRuby unzip: the engine's docs sit at the workspace root beside
  // mygame/, and drenv manages no copy of this version. The server must index
  // the in-workspace engine, not fall back to an empty index.
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-wsengine-" });
  try {
    await Deno.writeTextFile(join(root, "dragonruby"), ""); // project marker
    await ensureDir(join(root, "docs", "oss", "dragon"));
    // A distinctively-named method proves THIS engine was indexed (not any
    // drenv-managed version that may exist on the test machine).
    await Deno.writeTextFile(
      join(root, "docs", "oss", "dragon", "geometry.rb"),
      "module Geometry\n  def zorp_special(a, b)\n    a.x\n  end\nend\n",
    );
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    const text = "def tick args\n  Geometry.\nend\n";
    await Deno.writeTextFile(mainPath, text);
    const uri = toFileUrl(mainPath).href;

    const sess = openSession(root);
    // deno-lint-ignore no-explicit-any
    const init: any = await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    assert(init?.capabilities?.completionProvider);
    await sess.notify("initialized", {});
    await sess.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "ruby", version: 1, text },
    });
    await beat();

    // deno-lint-ignore no-explicit-any
    const items: any[] = await sess.request("textDocument/completion", {
      textDocument: { uri },
      position: { line: 1, character: 11 }, // after `Geometry.`
    });
    const labels = (items ?? []).map((i) => i.label);
    assert(
      labels.includes("zorp_special"),
      `in-workspace engine methods should complete (got ${
        labels.slice(0, 8).join(", ")
      })`,
    );

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("replies to requests and to notifications that carry an id", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-protocol-" });
  try {
    await ensureDir(join(root, "mygame", "app"));
    const mainPath = join(root, "mygame", "app", "main.rb");
    await Deno.writeTextFile(mainPath, "def tick args\nend\n");
    const uri = toFileUrl(mainPath).href;
    const doc = {
      textDocument: {
        uri,
        languageId: "ruby",
        version: 1,
        text: "def tick args\nend\n",
      },
    };
    const hover = {
      textDocument: { uri },
      position: { line: 0, character: 0 },
    };

    const sess = openSession(root);
    const early = await sess.requestBody("textDocument/hover", hover, 0);
    assertEquals(early.error?.code, -32002);
    assertEquals(early.error?.message, "server not initialized");

    const before = sess.responses().length;
    await sess.notify("textDocument/didOpen", doc);
    await beat();
    assertEquals(sess.responses().length, before);

    await sess.request("initialize", {
      processId: null,
      rootUri: toFileUrl(root).href,
      capabilities: {},
    });
    await sess.notify("initialized", {});

    assertEquals(await sess.request("textDocument/didOpen", doc), null);
    assertEquals(
      await sess.request("textDocument/didChange", {
        textDocument: { uri, version: 2 },
        contentChanges: [{ text: "def tick args\n  x = 1\nend\n" }],
      }),
      null,
    );
    assertEquals(
      await sess.request("textDocument/didClose", { textDocument: { uri } }),
      null,
    );

    const quiet = sess.responses().length;
    await sess.notify("textDocument/didOpen", doc);
    await beat();
    assertEquals(sess.responses().length, quiet);

    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

const severities = async (
  editor: Editor,
  uri: string,
  want: number[],
): Promise<void> => {
  let last: unknown;
  for (let i = 0; i < 150; i++) {
    const sent = editor.inbound.findLast((m) =>
      m.method === "textDocument/publishDiagnostics" && m.params.uri === uri
    );
    last = sent?.params.diagnostics.map((d: { severity: number }) =>
      d.severity
    );
    if (JSON.stringify(last) === JSON.stringify(want)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assertEquals(last, want, uri);
};

const withProject = async (
  files: Record<string, string>,
  run: (editor: Editor, uri: (path: string) => string) => Promise<void>,
) => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "drenv-lsp-server-" }),
  );
  try {
    for (const [path, text] of Object.entries(files)) {
      await ensureDir(dirname(join(root, path)));
      await Deno.writeTextFile(join(root, path), text);
    }
    const editor = new Editor(root);
    await editor.start(toFileUrl(root).href);
    await run(editor, (path) => toFileUrl(join(root, path)).href);
    await editor.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
};

// A self-call is a Hint in a method that is called but never from `tick`.
const SPIN = "def spin\n  spin\nend\n";

Deno.test("an edit republishes another open file whose diagnostics it changed", async () => {
  await withProject(
    { "mygame/app/a.rb": SPIN, "mygame/app/b.rb": "\n" },
    async (editor, uri) => {
      const a = uri("mygame/app/a.rb");
      const b = uri("mygame/app/b.rb");
      await editor.open(a, SPIN);
      await editor.open(b, "\n");
      await severities(editor, a, [4]);
      await editor.change(b, [{ text: "def tick args\n  spin\nend\n" }]);
      await severities(editor, a, [3]);
      // Closing the buffer drops the unsaved `tick`.
      await editor.notify("textDocument/didClose", {
        textDocument: { uri: b },
      });
      await severities(editor, a, [4]);
    },
  );
});

Deno.test("closing a file clears its diagnostics", async () => {
  await withProject({ "mygame/app/a.rb": SPIN }, async (editor, uri) => {
    const a = uri("mygame/app/a.rb");
    await editor.open(a, SPIN);
    await severities(editor, a, [4]);
    await editor.notify("textDocument/didClose", { textDocument: { uri: a } });
    await severities(editor, a, []);
  });
});

Deno.test("deleting a directory drops the definitions under it", async () => {
  const MAIN = "Enemy\n";
  await withProject({
    "mygame/app/main.rb": MAIN,
    "mygame/app/sub/enemy.rb": "class Enemy\nend\n",
    "mygame/app/subway.rb": "class Subway\nend\n",
  }, async (editor, uri) => {
    const main = uri("mygame/app/main.rb");
    await editor.open(main, MAIN);
    const targets = async () =>
      (await editor.at("definition", main, { line: 0, character: 2 })).length;
    assertEquals(await targets(), 1);
    const sub = uri("mygame/app/sub");
    await Deno.remove(new URL(sub), { recursive: true });
    await editor.notify("workspace/didChangeWatchedFiles", {
      changes: [{ uri: sub, type: 3 }],
    });
    assertEquals(await targets(), 0);
    await editor.change(main, [{ text: "Subway\n" }]);
    assertEquals(await targets(), 1);
  });
});

Deno.test("a burst of edits publishes diagnostics once", async () => {
  await withProject({ "mygame/app/a.rb": SPIN }, async (editor, uri) => {
    const a = uri("mygame/app/a.rb");
    await editor.open(a, SPIN);
    await severities(editor, a, [4]);
    const count = () =>
      editor.inbound.filter((m) =>
        m.method === "textDocument/publishDiagnostics" && m.params.uri === a
      ).length;
    const before = count();
    for (let i = 0; i < 5; i++) {
      await editor.change(a, [{ text: `${SPIN}x = ${i}\n` }]);
    }
    await beat();
    assertEquals(count() - before, 1);
  });
});

Deno.test("a watch event for a file that is already gone does not stall", async () => {
  await withProject({ "mygame/app/a.rb": SPIN }, async (editor, uri) => {
    const a = uri("mygame/app/a.rb");
    await editor.open(a, SPIN);
    const started = performance.now();
    await editor.notify("workspace/didChangeWatchedFiles", {
      changes: [1, 2, 3, 4, 5].map((n) => ({
        uri: uri(`mygame/app/gone${n}.rb`),
        type: n % 2 + 1,
      })),
    });
    await editor.at("hover", a, { line: 0, character: 5 });
    // Five full back-offs take 8 s; five short retries take 0.1 s.
    const took = performance.now() - started;
    assert(took < 3000, `the next reply took ${took.toFixed(0)} ms`);
  });
});

Deno.test("indexes every workspace folder, and follows the list", async () => {
  const MAIN = "Alpha\nBeta\nGamma\n";
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "drenv-lsp-folders-" }),
  );
  try {
    const files = {
      "one/mygame/app/main.rb": MAIN,
      "one/mygame/app/alpha.rb": "class Alpha\nend\n",
      "two/mygame/app/beta.rb": "class Beta\nend\n",
      "three/mygame/app/gamma.rb": "class Gamma\nend\n",
    };
    for (const [path, text] of Object.entries(files)) {
      await ensureDir(dirname(join(root, path)));
      await Deno.writeTextFile(join(root, path), text);
    }
    const folder = (name: string) => ({
      uri: toFileUrl(join(root, name)).href,
      name,
    });
    const editor = new Editor(root);
    const init = await editor.request("initialize", {
      processId: null,
      rootUri: null,
      workspaceFolders: [folder("one"), folder("two")],
      capabilities: {},
    });
    assertEquals(init.capabilities.workspace.workspaceFolders, {
      supported: true,
      changeNotifications: true,
    });
    await editor.notify("initialized", {});
    const main = toFileUrl(join(root, "one/mygame/app/main.rb")).href;
    await editor.open(main, MAIN);
    const found = async () => {
      const out = [];
      for (const line of [0, 1, 2]) {
        const at = { line, character: 2 };
        out.push((await editor.at("definition", main, at)).length);
      }
      return out;
    };
    assertEquals(await found(), [1, 1, 0]);
    await editor.notify("workspace/didChangeWorkspaceFolders", {
      event: { added: [folder("three")], removed: [folder("two")] },
    });
    assertEquals(await found(), [1, 0, 1]);
    await editor.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("answers what it cannot serve with an error", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-errors-" });
  try {
    const TEXT = "class Foo\n  def bar\n  end\nend\ndef tick args\n" +
      "  baz = Foo.new\n  baz.bar\nend\n";
    await ensureDir(join(root, "mygame", "app"));
    const path = join(root, "mygame", "app", "main.rb");
    await Deno.writeTextFile(path, TEXT);
    const uri = toFileUrl(path).href;
    const params = { processId: null, rootUri: toFileUrl(root).href };

    const sess = openSession(root);
    await sess.request("initialize", { ...params, capabilities: {} });
    await sess.notify("initialized", {});

    const code = async (method: string, sent: unknown) =>
      (await sess.requestBody(method, sent)).error?.code;
    const at = (line: number, character: number) => ({
      textDocument: { uri },
      position: { line, character },
    });
    assertEquals(await code("textDocument/rename", at(0, 0)), -32601);
    // No position: the handler throws.
    assertEquals(
      await code("textDocument/hover", { textDocument: { uri } }),
      -32603,
    );
    assertEquals(
      await code("initialize", { ...params, capabilities: {} }),
      -32600,
    );

    const lines = async (line: number, includeDeclaration: boolean) =>
      (await sess.request("textDocument/references", {
        ...at(line, line === 6 ? 7 : 3),
        context: { includeDeclaration },
      })).map((l: { range: { start: { line: number } } }) =>
        l.range.start.line
      );
    assertEquals(await lines(6, true), [1, 6]);
    assertEquals(await lines(6, false), [6]);
    // A local: its first assignment is the declaration.
    assertEquals(await lines(5, true), [5, 6]);
    assertEquals(await lines(5, false), [6]);

    await sess.raw("{not json");
    await sess.raw("null");
    await beat();
    assertEquals(
      sess.responses().filter((m) => m.id === null).map((m) => m.error.code),
      [-32700, -32600],
    );

    assertEquals(await sess.request("shutdown", null), null);
    assertEquals(await code("shutdown", null), -32600);
    await sess.close();
  } finally {
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("a bare carriage return ends a line", async () => {
  const CR = "class Foo\r  def bar(n)\r  end\rend\rdef tick args\r" +
    "  Foo.new.bar(1)\rend\r";
  await withProject({ "mygame/app/a.rb": "\n" }, async (editor, uri) => {
    const a = uri("mygame/app/a.rb");
    await editor.open(a, CR);
    const found = async () =>
      (await editor.at("definition", a, { line: 5, character: 11 })).map(
        (l: { range: { start: unknown } }) => l.range.start,
      );
    assertEquals(await found(), [{ line: 1, character: 6 }]);
    await editor.change(a, [{
      range: {
        start: { line: 0, character: 0 },
        end: { line: 0, character: 0 },
      },
      text: "# one\r",
    }]);
    const moved = await editor.at("definition", a, { line: 6, character: 11 });
    assertEquals(moved.length, 1);
    assertEquals(moved[0].range.start, { line: 2, character: 6 });
  });
});

Deno.test("watchers are registered only with a client that takes them", async () => {
  await withProject({ "mygame/app/a.rb": SPIN }, async (_, uri) => {
    const rootUri = uri("");
    for (const dynamicRegistration of [false, true]) {
      const editor = new Editor(new URL(rootUri).pathname);
      await editor.request("initialize", {
        processId: null,
        rootUri,
        capabilities: {
          workspace: { didChangeWatchedFiles: { dynamicRegistration } },
        },
      });
      await editor.notify("initialized", {});
      await beat();
      assertEquals(
        editor.inbound.some((m) => m.method === "client/registerCapability"),
        dynamicRegistration,
      );
      await editor.close();
    }
  });
});

Deno.test("a file is answered before the workspace is walked for hints", async () => {
  const BOTH = `${SPIN}x = (1\n`;
  await withProject({ "mygame/app/a.rb": BOTH }, async (editor, uri) => {
    const a = uri("mygame/app/a.rb");
    const sent = () =>
      editor.inbound.filter((m) =>
        m.method === "textDocument/publishDiagnostics" && m.params.uri === a
      ).map((m) =>
        m.params.diagnostics.map((d: { severity: number }) => d.severity)
      );
    await editor.open(a, BOTH);
    await severities(editor, a, [4, 1]);
    assertEquals(sent(), [[1], [4, 1]]);
    // Once walked, a file opened again gets everything at once.
    await editor.notify("textDocument/didClose", { textDocument: { uri: a } });
    await severities(editor, a, []);
    await editor.open(a, BOTH);
    await severities(editor, a, [4, 1]);
    assertEquals(sent().slice(2), [[], [4, 1]]);
  });
});
