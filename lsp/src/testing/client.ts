// A minimal editor: spawns `drenv lsp` and speaks LSP over stdio, so a test
// can do what a user does (open a file, type, ask) against the real server.
import { join } from "@std/path";

import type { Pos } from "../types.ts";

const MAIN_TS = join(import.meta.dirname!, "..", "..", "..", "main.ts");

// deno-lint-ignore no-explicit-any
type Json = any;

export class Editor {
  #proc: Deno.ChildProcess;
  #writer: WritableStreamDefaultWriter<Uint8Array>;
  #pump: Promise<void>;
  #id = 1;
  #waiting = new Map<number, (body: Json) => void>();
  #versions = new Map<string, number>();
  /** Everything the server sent, in order. */
  readonly inbound: Json[] = [];

  constructor(cwd: string) {
    this.#proc = new Deno.Command(Deno.execPath(), {
      args: ["run", "-A", "--unstable-kv", MAIN_TS, "lsp"],
      cwd,
      stdin: "piped",
      stdout: "piped",
      stderr: "null",
    }).spawn();
    this.#writer = this.#proc.stdin.getWriter();
    this.#pump = this.#read();
  }

  async #read() {
    const decoder = new TextDecoder();
    let buf = new Uint8Array(0);
    for await (const chunk of this.#proc.stdout) {
      const merged = new Uint8Array(buf.length + chunk.length);
      merged.set(buf);
      merged.set(chunk, buf.length);
      buf = merged;
      while (true) {
        // Headers are ASCII, so a byte offset in them is a string offset.
        const head = decoder.decode(buf.subarray(0, 256));
        const end = head.indexOf("\r\n\r\n");
        if (end === -1) break;
        const length = Number(head.match(/Content-Length: (\d+)/i)?.[1] ?? 0);
        if (buf.length < end + 4 + length) break;
        const body = JSON.parse(
          decoder.decode(buf.subarray(end + 4, end + 4 + length)),
        );
        buf = buf.slice(end + 4 + length);
        this.inbound.push(body);
        if (body.id !== undefined && body.method) {
          // A server request (registerCapability): an editor replies.
          this.#send({ jsonrpc: "2.0", id: body.id, result: null });
        } else if (body.id !== undefined) {
          this.#waiting.get(body.id)?.(body);
          this.#waiting.delete(body.id);
        }
      }
    }
  }

  // One write per frame, so concurrent sends cannot interleave.
  async #send(message: unknown) {
    const body = new TextEncoder().encode(JSON.stringify(message));
    const header = new TextEncoder().encode(
      `Content-Length: ${body.length}\r\n\r\n`,
    );
    const frame = new Uint8Array(header.length + body.length);
    frame.set(header);
    frame.set(body, header.length);
    await this.#writer.write(frame);
  }

  request(method: string, params: unknown): Promise<Json> {
    const id = this.#id++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const reply = new Promise<Json>((resolve, reject) => {
      timer = setTimeout(
        () => reject(new Error(`timeout: ${method}`)),
        15000,
      );
      this.#waiting.set(id, (body) => resolve(body.result));
    }).finally(() => clearTimeout(timer));
    this.#send({ jsonrpc: "2.0", id, method, params });
    return reply;
  }
  notify(method: string, params: unknown): Promise<void> {
    return this.#send({ jsonrpc: "2.0", method, params });
  }

  /** `initialize` + `initialized` for the workspace at `rootUri`. */
  async start(rootUri: string): Promise<Json> {
    const init = await this.request("initialize", {
      processId: null,
      rootUri,
      capabilities: {},
    });
    await this.notify("initialized", {});
    return init;
  }

  open(uri: string, text: string): Promise<void> {
    this.#versions.set(uri, 1);
    return this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId: "ruby", version: 1, text },
    });
  }
  /** One `didChange` carrying `changes`: ranged edits, or `{ text }` alone
   * for a client that syncs whole documents. */
  change(
    uri: string,
    changes: { range?: { start: Pos; end: Pos }; text: string }[],
  ): Promise<void> {
    const version = (this.#versions.get(uri) ?? 1) + 1;
    this.#versions.set(uri, version);
    return this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: changes,
    });
  }
  /** Types `text` at `pos`, one `didChange` per key. After each key `each`
   * gets the cursor and the keys typed so far. Returns the final cursor. */
  async type(
    uri: string,
    pos: Pos,
    text: string,
    each?: (cursor: Pos, typed: string) => Promise<void>,
  ): Promise<Pos> {
    let cursor = pos;
    let typed = "";
    for (const ch of text) {
      await this.change(uri, [{
        range: { start: cursor, end: cursor },
        text: ch,
      }]);
      cursor = ch === "\n"
        ? { line: cursor.line + 1, character: 0 }
        : { line: cursor.line, character: cursor.character + 1 };
      typed += ch;
      await each?.(cursor, typed);
    }
    return cursor;
  }

  at(method: string, uri: string, position: Pos): Promise<Json> {
    return this.request(`textDocument/${method}`, {
      textDocument: { uri },
      position,
    });
  }
  /** The completion menu at `position`: items in the order a client shows. */
  async complete(uri: string, position: Pos): Promise<Json[]> {
    const reply = await this.at("completion", uri, position);
    const items: Json[] = Array.isArray(reply) ? reply : reply?.items ?? [];
    const key = (i: Json) => i.sortText ?? i.label;
    return [...items].sort((a, b) =>
      key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0
    );
  }

  /** The latest diagnostics published for `uri` once `ready` accepts them. */
  async diagnostics(
    uri: string,
    ready: (messages: string[]) => boolean,
  ): Promise<string[]> {
    let last: string[] | undefined;
    for (let i = 0; i < 150; i++) {
      const sent = this.inbound.findLast((m) =>
        m.method === "textDocument/publishDiagnostics" && m.params.uri === uri
      );
      last = sent?.params.diagnostics.map((d: Json) => d.message);
      if (last && ready(last)) return last;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`diagnostics never settled: ${JSON.stringify(last)}`);
  }

  async close(): Promise<void> {
    await this.notify("exit", null).catch(() => {});
    try {
      this.#writer.releaseLock();
      await this.#proc.stdin.close();
    } catch { /* already closed */ }
    await this.#proc.status;
    await this.#pump.catch(() => {});
  }
}
