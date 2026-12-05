// Scripted LSP client for the spike: drives a server binary over stdio and
// asserts the core surface works. Usage, from the repo root:
//   deno run -A lsp/client-test.ts <command> [args...]
// e.g. deno run -A lsp/client-test.ts deno run -A main.ts lsp
//      deno run -A lsp/client-test.ts ./builds/drenv lsp
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { resolve, toFileUrl } from "@std/path";

const [command, ...commandArgs] = Deno.args;
if (!command) {
  console.error("usage: client-test.ts <server command...>");
  Deno.exit(2);
}

// The server runs inside a temp project, so paths written relative to this
// directory are resolved first. A bare command name stays a PATH lookup.
const isScript = (arg: string): boolean => {
  if (arg.startsWith("-") || !/[\\/]|\.[cm]?[jt]sx?$/.test(arg)) return false;
  try {
    return Deno.statSync(arg).isFile;
  } catch {
    return false;
  }
};
const cmd = /[\\/]/.test(command) ? resolve(command) : command;
const args = commandArgs.map((arg) => isScript(arg) ? resolve(arg) : arg);

// --- fixture project ---------------------------------------------------------

const tmp = await Deno.makeTempDir({ prefix: "drenv-lsp-client-" });
const mygame = join(tmp, "mygame");
await ensureDir(join(mygame, "app"));
await ensureDir(join(mygame, "vendor", "dragon_input"));

const MAIN = `def tick args
  args.outputs.labels << { x: 100, y: 100, text: "hi" }
  spawn_enemy args
  Geometry.nope(args)
  Geometry.
end

def spawn_enemy args
  args.state.enemies ||= []
end

def core_demo
  [1, 2].
  Array.new(3)
  Array.
end

def fx_demo args
  args.state.fx_queue.each do |fx|
    args.state.fx_queue.delete fx
  end
end

def sig_demo
  Geometry.distance({x: 0, y: 0}, {x: 3, y: 4})
  Geometry.rotate_point({x: 0, y: 0})
end

def shape_demo
  Geometry.distance({x: 0}, {x: 3, y: 4})
end

def kwarg_demo
  Geometry.rect_navigate rec: {}
end

# Spawns a wave of enemies at the given difficulty.
#
# @param args [GTK::Args] the tick args
# @param difficulty [Integer] wave scaling factor
# @return [Array] the spawned enemies
# @yield [Integer] each spawned enemy id
# @raise [ArgumentError] if difficulty is negative
# @note Call at most once per tick. Modes:
#   - +:loop+ repeats forever
#   - +:once+ holds the last frame
# @example
#   spawn_wave args, 3
def spawn_wave args, difficulty
end

module Fx
  # Coordinates screen shake.
  #
  # @param intensity [Float] how hard to shake
  class Shaker
    # Current shake strength in pixels.
    attr_reader :strength

    # Builds a shaker.
    #
    # @param intensity [Float] initial strength
    # @return [Shaker] the new shaker
    # @see Fx::Shaker
    def initialize intensity
      @strength = intensity
    end
  end

  class Fader
    # Builds a fader.
    def initialize
    end
  end
end

class SceneBase
  # Draws the shared heads-up display.
  def hud
  end
end

class ZoomScene < SceneBase
  def tick
    hud # call resolved via superclass chain
  end
end

class OtherScene
  def hud
  end
end
`;
await Deno.writeTextFile(join(mygame, "app", "main.rb"), MAIN);
await Deno.writeTextFile(
  join(mygame, "vendor", "dragon_input", "dragon_input.rb"),
  "module DragonInput\n  def self.pressed?(pad, action)\n  end\nend\n",
);

const mainUri = toFileUrl(join(mygame, "app", "main.rb")).href;

// --- minimal client ----------------------------------------------------------

const proc = new Deno.Command(cmd, {
  args,
  cwd: tmp,
  stdin: "piped",
  stdout: "piped",
  stderr: "inherit",
}).spawn();

const writer = proc.stdin.getWriter();
const encoder = new TextEncoder();
const decoder = new TextDecoder();

let nextId = 1;
let buffer = new Uint8Array(0);
const pending = new Map<number, (result: unknown) => void>();
const notifications: { method: string; params: unknown }[] = [];

const pump = (async () => {
  for await (const chunk of proc.stdout) {
    const merged = new Uint8Array(buffer.length + chunk.length);
    merged.set(buffer);
    merged.set(chunk, buffer.length);
    buffer = merged;

    while (true) {
      const text = decoder.decode(buffer);
      const headerEnd = text.indexOf("\r\n\r\n");
      if (headerEnd === -1) break;
      const length = Number(text.match(/Content-Length: (\d+)/i)?.[1] ?? 0);
      const bodyStart =
        new TextEncoder().encode(text.slice(0, headerEnd + 4)).length;
      if (buffer.length < bodyStart + length) break;

      const body = JSON.parse(
        decoder.decode(buffer.slice(bodyStart, bodyStart + length)),
      );
      buffer = buffer.slice(bodyStart + length);

      if (body.id !== undefined && pending.has(body.id)) {
        pending.get(body.id)!(body.result);
        pending.delete(body.id);
      } else if (body.method) {
        notifications.push({ method: body.method, params: body.params });
      }
    }
  }
})();

const send = async (message: unknown) => {
  const body = encoder.encode(JSON.stringify(message));
  const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
  const frame = new Uint8Array(header.length + body.length);
  frame.set(header);
  frame.set(body, header.length);
  await writer.write(frame);
};

const request = (method: string, params: unknown): Promise<unknown> => {
  const id = nextId++;
  const promise = new Promise<unknown>((resolve, reject) => {
    pending.set(id, resolve);
    setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 15000);
  });
  send({ jsonrpc: "2.0", id, method, params });
  return promise;
};

const notify = (method: string, params: unknown) =>
  send({ jsonrpc: "2.0", method, params });

// --- the script ----------------------------------------------------------------

let failures = 0;
const check = (label: string, ok: boolean, detail = "") => {
  console.log(`${ok ? "✔" : "✘"} ${label}${detail ? `  (${detail})` : ""}`);
  if (!ok) failures++;
};

// deno-lint-ignore no-explicit-any
const init: any = await request("initialize", {
  processId: null,
  rootUri: toFileUrl(tmp).href,
  capabilities: {},
});
check("initialize", !!init?.capabilities?.completionProvider);
check(
  "initialize: a space asks for signature help (paren-less calls)",
  init?.capabilities?.signatureHelpProvider?.triggerCharacters?.includes(" "),
);

await notify("initialized", {});
await notify("textDocument/didOpen", {
  textDocument: { uri: mainUri, languageId: "ruby", version: 1, text: MAIN },
});

// Give diagnostics a beat to arrive.
await new Promise((r) => setTimeout(r, 500));
const diag = notifications.find(
  (n) => n.method === "textDocument/publishDiagnostics",
);
// deno-lint-ignore no-explicit-any
const diags: any[] = (diag?.params as any)?.diagnostics ?? [];
// The dangling `Geometry.` on line 4 is underlined at its dot, one character
// wide. It must not swallow the `end` and underline the rest of the file.
const danglingDot = {
  start: { line: 4, character: 10 },
  end: { line: 4, character: 11 },
};
const syntaxErrors = diags.filter((d) => d.message.includes("syntax error"));
check(
  "diagnostics: syntax error surfaced (Geometry. dangling)",
  syntaxErrors.some((d) =>
    JSON.stringify(d.range) === JSON.stringify(danglingDot)
  ),
  `${diags.length} diagnostic(s)`,
);
check(
  "diagnostics: a dangling dot is a one-line error, never the whole file",
  syntaxErrors.length > 0 &&
    syntaxErrors.every((d) => d.range.start.line === d.range.end.line),
  JSON.stringify(syntaxErrors.map((d) => d.range)),
);
check(
  "diagnostics: method validity (Geometry.nope flagged)",
  diags.some((d) => d.message.includes("`nope` is not a method on Geometry")),
);

// Completion after `Geometry.` (line 3, character 11 — right after the dot).
// deno-lint-ignore no-explicit-any
const completion: any = await request("textDocument/completion", {
  textDocument: { uri: mainUri },
  position: { line: 4, character: 11 },
});
const labels = (completion ?? []).map((c: { label: string }) => c.label);
check(
  "completion: Geometry. lists engine methods",
  labels.includes("intersect_rect?") || labels.includes("distance"),
  `${labels.length} items, e.g. ${labels.slice(0, 4).join(", ")}`,
);

// deno-lint-ignore no-explicit-any
const argsCompletion: any = await request("textDocument/completion", {
  textDocument: { uri: mainUri },
  position: { line: 1, character: 7 }, // after "args."
});
const argLabels = (argsCompletion ?? []).map((c: { label: string }) => c.label);
check(
  "completion: args. lists engine chains",
  argLabels.includes("outputs") && argLabels.includes("state"),
  argLabels.slice(0, 6).join(", "),
);

// Core methods on a literal receiver: `[1, 2].` (line 11, after the dot).
// deno-lint-ignore no-explicit-any
const coreCompletion: any = await request("textDocument/completion", {
  textDocument: { uri: mainUri },
  position: { line: 12, character: 9 },
});
const coreLabels = (coreCompletion ?? []).map((c: { label: string }) =>
  c.label
);
check(
  "completion: [].each — mruby core methods on literal receivers",
  coreLabels.includes("each") && coreLabels.includes("map"),
  `${coreLabels.length} items`,
);

// Engine markdown docs flow through: map_2d is a DragonRuby Array extension
// that only exists in docs/api/array.md, and its docs ride the completion.
const map2d = (coreCompletion ?? []).find(
  (c: { label: string }) => c.label === "map_2d",
);
check(
  "docs: DR Array extension surfaced from docs/api/array.md",
  !!map2d,
);
check(
  "docs: real markdown attached to completions",
  (map2d?.documentation?.value ?? "").length > 50,
  `${map2d?.documentation?.value?.length ?? 0} chars`,
);

// Array class-level variants (docs "Array Class Methods" bullet list),
// completed on the constant receiver. Line 14 is `  Array.`.
// deno-lint-ignore no-explicit-any
const classCompletion: any = await request("textDocument/completion", {
  textDocument: { uri: mainUri },
  position: { line: 14, character: 8 },
});
const classLabels = (classCompletion ?? []).map((c: { label: string }) =>
  c.label
);
check(
  "completion: Array. lists class-level variants (filter_map)",
  classLabels.includes("filter_map") && classLabels.includes("map"),
  `${classLabels.length} items`,
);
check(
  "diagnostics: Array.new NOT flagged (validity restricted)",
  !diags.some((d) => d.message.includes("not a method on Array")),
);

// Signature help inside the second argument of Geometry.distance (line 24).
// deno-lint-ignore no-explicit-any
const sig: any = await request("textDocument/signatureHelp", {
  textDocument: { uri: mainUri },
  position: { line: 24, character: 36 },
});
check(
  "signatureHelp: Geometry.distance(point_one, point_two)",
  (sig?.signatures?.[0]?.label ?? "").includes("point_one, point_two") &&
    sig?.signatures?.[0]?.parameters?.length === 2,
  sig?.signatures?.[0]?.label ?? "none",
);
check(
  "signatureHelp: active parameter tracks the cursor",
  sig?.activeParameter === 1,
  `active=${sig?.activeParameter}`,
);

// Arity: rotate_point(point, angle, around = nil) called with 1 argument.
const arity = diags.find((d) => d.message.includes("rotate_point expects"));
check(
  "diagnostics: arity — rotate_point expects 2..3, got 1",
  !!arity && arity.message.includes("2..3") && arity.message.includes("got 1"),
  arity?.message ?? "missing",
);

// Completion detail carries the signature.
const distItem = (completion ?? []).find(
  (c: { label: string }) => c.label === "distance",
);
check(
  "completion: detail shows the signature",
  distItem?.detail === "distance(point_one, point_two)",
  distItem?.detail ?? "none",
);

// Shape verification: derived from the engine body (distance reads .x/.y),
// checked against hash-literal arguments.
const shapes = diags.filter((d) => d.message.includes("is missing `."));
check(
  "diagnostics: shape — {x: 0} missing .y for point_one",
  shapes.length === 1 && shapes[0].message.includes("`point_one`") &&
    shapes[0].message.includes("`.y`"),
  shapes[0]?.message ?? "missing",
);

// Kwarg validation: `rec:` is not a keyword of rect_navigate, and the
// required keywords rect:/rects: are missing.
const badKwarg = diags.find((d) =>
  d.message.includes("`rec:` is not a keyword")
);
check(
  "diagnostics: unknown kwarg rec: names the accepted keywords",
  !!badKwarg && badKwarg.message.includes("rect:") &&
    badKwarg.message.includes("rects:"),
  badKwarg?.message?.slice(0, 90) ?? "missing",
);
const missingKw = diags.find((d) =>
  d.message.includes("missing required keyword")
);
check(
  "diagnostics: missing required keywords rect:, rects:",
  !!missingKw && missingKw.message.includes("`rect:`") &&
    missingKw.message.includes("`rects:`"),
  missingKw?.message?.slice(0, 90) ?? "missing",
);

// YARD docs: hover on the spawn_wave def renders tags as markdown.
const lineOf = (needle: string) =>
  MAIN.split("\n").findIndex((l) => l.includes(needle));
// deno-lint-ignore no-explicit-any
const yardHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: lineOf("def spawn_wave"), character: 6 },
});
const yardDoc = yardHover?.contents?.value ?? "";
check(
  "yard: hover renders @param/@return/@note/@example as markdown",
  yardDoc.includes("Spawns a wave") &&
    yardDoc.includes("**Parameters**") &&
    yardDoc.includes("`difficulty` (`Integer`)") &&
    yardDoc.includes("**Returns**") &&
    yardDoc.includes("**Raises** (`ArgumentError`)") &&
    yardDoc.includes("> **Note:**") &&
    yardDoc.includes("```ruby"),
  `${yardDoc.length} chars`,
);
check(
  "yard: @note continuation lines stay inside the blockquote (+code+ -> `code`)",
  yardDoc.includes("\n> - `:loop` repeats forever") &&
    yardDoc.includes("\n> - `:once` holds the last frame"),
);

// YARD docs on a class whose comment block tree-attaches to the enclosing
// module node rather than as siblings of the class (the animation.rb shape).
const shakerLine = MAIN.split("\n").findIndex((l) =>
  l.includes("class Shaker")
);
// deno-lint-ignore no-explicit-any
const classHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: shakerLine, character: 10 },
});
const classDoc = classHover?.contents?.value ?? "";
check(
  "yard: class doc block inside a module renders on hover",
  classDoc.includes("Coordinates screen shake") &&
    classDoc.includes("`intensity` (`Float`)"),
  `${classDoc.length} chars`,
);
check(
  "hover: def site shows the qualified name",
  classDoc.includes("**Fx::Shaker**"),
);

// Same-named defs (initialize): hovering one def must show ITS container and
// ITS doc — not a merged list with an arbitrary winner's doc.
const shakerInitLine = lineOf("def initialize intensity");
// deno-lint-ignore no-explicit-any
const initHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: shakerInitLine, character: 10 },
});
const initDoc = initHover?.contents?.value ?? "";
check(
  "hover: same-named def resolves to its own container and doc",
  initDoc.includes("**Fx::Shaker#initialize**") &&
    initDoc.includes("Builds a shaker") &&
    !initDoc.includes("Builds a fader"),
  `${initDoc.length} chars`,
);
check(
  "yard: @see renders as a link when the constant is indexed",
  initDoc.includes("_See:_ [`Fx::Shaker`](file://"),
);
check(
  "yard: @yield renders as a Yields section",
  yardDoc.includes("**Yields** (`Integer`) each spawned enemy id"),
);
check(
  "yard: bare type resolves relative to the namespace and links",
  initDoc.includes("**Returns** ([`Shaker`](file://"),
);

// Locals: hovering a parameter must not fall through to workspace defs.
const strengthLine = lineOf("@strength = intensity");
const strengthChar = MAIN.split("\n")[strengthLine].indexOf("intensity") + 2;
// deno-lint-ignore no-explicit-any
const localHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: strengthLine, character: strengthChar },
});
const localDoc = localHover?.contents?.value ?? "";
check(
  "hover: parameter resolves locally, not to workspace defs",
  localDoc.includes("parameter of `Fx::Shaker#initialize`") &&
    !localDoc.includes("definitions"),
  localDoc.slice(0, 60),
);
// deno-lint-ignore no-explicit-any
const localDef: any = await request("textDocument/definition", {
  textDocument: { uri: mainUri },
  position: { line: strengthLine, character: strengthChar },
});
check(
  "definition: parameter jumps to the def line, not other files",
  Array.isArray(localDef) && localDef.length === 1 &&
    localDef[0].range.start.line === lineOf("def initialize intensity"),
  `${localDef?.length ?? 0} result(s)`,
);
check(
  "hover: parameter carries its @param type and description",
  localDoc.includes("(`Float`) initial strength"),
);

// attr_reader defines a documented method.
const attrLine = lineOf("attr_reader :strength");
// deno-lint-ignore no-explicit-any
const attrHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: {
    line: attrLine,
    character: MAIN.split("\n")[attrLine].indexOf(":strength") + 3,
  },
});
const attrDoc = attrHover?.contents?.value ?? "";
check(
  "hover: attr_reader symbol is a documented method def",
  attrDoc.includes("Fx::Shaker#strength") &&
    attrDoc.includes("Current shake strength"),
  attrDoc.slice(0, 50),
);

// Instance variables resolve by enclosing class, docs via same-named attr.
// deno-lint-ignore no-explicit-any
const ivarHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: {
    line: strengthLine,
    character: MAIN.split("\n")[strengthLine].indexOf("@strength") + 3,
  },
});
const ivarDoc = ivarHover?.contents?.value ?? "";
check(
  "hover: instance variable shows its class and inherits the attr doc",
  ivarDoc.includes("**@strength** — instance variable of `Fx::Shaker`") &&
    ivarDoc.includes("Current shake strength"),
  ivarDoc.slice(0, 60),
);

// Bare call resolution: hud inside ZoomScene#tick must resolve through the
// superclass chain to SceneBase#hud, not list OtherScene#hud too.
const hudCallLine = lineOf("hud # call");
const hudChar = MAIN.split("\n")[hudCallLine].indexOf("hud") + 1;
// deno-lint-ignore no-explicit-any
const hudHover: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: hudCallLine, character: hudChar },
});
const hudDoc = hudHover?.contents?.value ?? "";
check(
  "hover: bare call resolves via enclosing class + superclass chain",
  hudDoc.includes("**SceneBase#hud**") &&
    hudDoc.includes("Draws the shared") &&
    !hudDoc.includes("definitions"),
  hudDoc.slice(0, 40),
);
// deno-lint-ignore no-explicit-any
const hudDef: any = await request("textDocument/definition", {
  textDocument: { uri: mainUri },
  position: { line: hudCallLine, character: hudChar },
});
check(
  "definition: bare call narrowed to the inherited def",
  Array.isArray(hudDef) && hudDef.length === 1 &&
    hudDef[0].range.start.line === lineOf("  def hud"),
  `${hudDef?.length ?? 0} result(s)`,
);

const perf = diags.find((d) => d.code === "array-manipulation");
check(
  "diagnostics: perf hint — mutation during iteration (guide-linked)",
  !!perf && perf.message.includes("while it's being iterated") &&
    (perf.codeDescription?.href ?? "").includes("troubleshoot-performance"),
  perf ? "links the guide" : "missing",
);

// Hover over a workspace def (spawn_enemy call on line 2, col 3).
// deno-lint-ignore no-explicit-any
const hoverResult: any = await request("textDocument/hover", {
  textDocument: { uri: mainUri },
  position: { line: 2, character: 4 },
});
check(
  "hover: workspace def",
  (hoverResult?.contents?.value ?? "").includes("spawn_enemy"),
);

// Definition of spawn_enemy from its call site.
// deno-lint-ignore no-explicit-any
const def: any = await request("textDocument/definition", {
  textDocument: { uri: mainUri },
  position: { line: 2, character: 4 },
});
check(
  "definition: jumps to def spawn_enemy",
  Array.isArray(def) && def.length === 1 && def[0].range.start.line === 7,
  JSON.stringify(def?.[0]?.range?.start),
);

// Definition of a vendored library symbol.
// deno-lint-ignore no-explicit-any
const refs: any = await request("textDocument/references", {
  textDocument: { uri: mainUri },
  position: { line: 2, character: 4 },
});
check(
  "references: finds call site + definition",
  Array.isArray(refs) && refs.length >= 2,
  `${refs?.length} reference(s)`,
);

await request("shutdown", null);
await notify("exit", null);

// --- secondary sessions (dormant + monorepo detection) ----------------------

type Mini = {
  // deno-lint-ignore no-explicit-any
  request: (method: string, params: unknown) => Promise<any>;
  notify: (method: string, params: unknown) => Promise<void>;
  close: () => Promise<void>;
};

const miniSession = (cwd: string, extraArgs: string[] = []): Mini => {
  const proc = new Deno.Command(cmd, {
    args: [...args, ...extraArgs],
    cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const w = proc.stdin.getWriter();
  let id = 1000;
  let buf = new Uint8Array(0);
  // deno-lint-ignore no-explicit-any
  const waiting = new Map<number, (r: any) => void>();

  (async () => {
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
        if (body.id !== undefined && waiting.has(body.id)) {
          waiting.get(body.id)!(body.result);
          waiting.delete(body.id);
        }
      }
    }
  })();

  const sendMini = async (message: unknown) => {
    const body = encoder.encode(JSON.stringify(message));
    const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
    const frame = new Uint8Array(header.length + body.length);
    frame.set(header);
    frame.set(body, header.length);
    await w.write(frame);
  };

  return {
    request: (method, params) => {
      const rid = id++;
      // deno-lint-ignore no-explicit-any
      const promise = new Promise<any>((resolve, reject) => {
        waiting.set(rid, resolve);
        setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
      });
      sendMini({ jsonrpc: "2.0", id: rid, method, params });
      return promise;
    },
    notify: (method, params) => sendMini({ jsonrpc: "2.0", method, params }),
    close: async () => {
      await sendMini({ jsonrpc: "2.0", method: "exit", params: null });
      proc.kill();
    },
  };
};

// Dormant: a non-DragonRuby workspace gets no capabilities.
const plain = await Deno.makeTempDir({ prefix: "drenv-lsp-plain-" });
await Deno.writeTextFile(join(plain, "app.rb"), "puts 'rails-ish'\n");
const dormantSession = miniSession(plain);
const initDormant = await dormantSession.request("initialize", {
  processId: null,
  rootUri: toFileUrl(plain).href,
  capabilities: {},
});
check(
  "dormant: non-DragonRuby workspace advertises no capabilities",
  initDormant?.serverInfo?.version?.includes("dormant") &&
    !initDormant?.capabilities?.completionProvider,
  initDormant?.serverInfo?.version ?? "no response",
);
await dormantSession.close();
await Deno.remove(plain, { recursive: true }).catch(() => {});

// Monorepo: markers one level below the workspace root (conjuration/demo
// shape) must still activate, and the nested mygame must be indexed.
const mono = await Deno.makeTempDir({ prefix: "drenv-lsp-mono-" });
await ensureDir(join(mono, "lib"));
await Deno.writeTextFile(join(mono, "drenv.toml"), '[package]\nroot = "lib"\n');
await ensureDir(join(mono, "demo", "mygame", "app"));
await Deno.writeTextFile(join(mono, "demo", "dragonruby"), "");
await Deno.writeTextFile(
  join(mono, "demo", "mygame", "app", "helpers.rb"),
  "def nested_helper args\nend\n",
);

// Library source + its vendored twin (a path dep back into this workspace):
// definitions must point at the source only.
await Deno.writeTextFile(
  join(mono, "lib", "thing.rb"),
  "def source_thing args\nend\n",
);
await ensureDir(join(mono, "demo", "mygame", "vendor", "thing"));
await Deno.writeTextFile(
  join(mono, "demo", "mygame", "vendor", "thing", "thing.rb"),
  "def source_thing args\nend\n",
);
await Deno.writeTextFile(
  join(mono, "demo", "mygame", "drenv.lock"),
  'lockfile_version = 1\nmanifest_digest = "x"\n\n' +
    '[[dependencies]]\nname = "thing"\nsource = "path:../.."\n' +
    'require = ["vendor/thing/thing.rb"]\n',
);

const monoMain = join(mono, "demo", "mygame", "app", "main.rb");
const MONO_MAIN =
  "def tick args\n  nested_helper args\n  source_thing args\nend\n";
await Deno.writeTextFile(monoMain, MONO_MAIN);

const monoSession = miniSession(mono);
const initMono = await monoSession.request("initialize", {
  processId: null,
  rootUri: toFileUrl(mono).href,
  capabilities: {},
});
check(
  "monorepo: markers one level down still activate the server",
  !!initMono?.capabilities?.completionProvider,
  initMono?.serverInfo?.version ?? "no response",
);

await monoSession.notify("textDocument/didOpen", {
  textDocument: {
    uri: toFileUrl(monoMain).href,
    languageId: "ruby",
    version: 1,
    text: MONO_MAIN,
  },
});
const monoDef = await monoSession.request("textDocument/definition", {
  textDocument: { uri: toFileUrl(monoMain).href },
  position: { line: 1, character: 4 },
});
check(
  "monorepo: nested mygame is indexed (cross-file definition)",
  Array.isArray(monoDef) && monoDef.length === 1 &&
    monoDef[0].uri.endsWith("helpers.rb"),
  monoDef?.[0]?.uri?.split("/").slice(-2).join("/") ?? "no result",
);

// source_thing exists in lib/ AND vendor/ — the vendored twin must be
// deduped, leaving exactly the source definition.
const twinDef = await monoSession.request("textDocument/definition", {
  textDocument: { uri: toFileUrl(monoMain).href },
  position: { line: 2, character: 4 },
});
check(
  "monorepo: vendored twin deduped — definition points at lib/ source only",
  Array.isArray(twinDef) && twinDef.length === 1 &&
    twinDef[0].uri.includes("/lib/thing.rb"),
  `${twinDef?.length ?? 0} result(s): ` +
    (twinDef ?? []).map((d: { uri: string }) =>
      d.uri.split("/").slice(-3).join("/")
    ).join(" | "),
);

// Peeking at the twin and closing it, or a watch event for it (what
// `drenv bundle` causes), must not bring it back into the index.
const twinUri = toFileUrl(
  join(mono, "demo", "mygame", "vendor", "thing", "thing.rb"),
).href;
const twinAt = {
  textDocument: { uri: toFileUrl(monoMain).href },
  position: { line: 2, character: 4 },
};
const twinShort = (defs: { uri: string }[] | null) =>
  (defs ?? []).map((d) => d.uri.split("/").slice(-3).join("/")).join(" | ");
await monoSession.notify("textDocument/didOpen", {
  textDocument: {
    uri: twinUri,
    languageId: "ruby",
    version: 1,
    text: "def source_thing args\nend\n",
  },
});
await monoSession.notify("textDocument/didClose", {
  textDocument: { uri: twinUri },
});
const twinClosed = await monoSession.request("textDocument/definition", twinAt);
check(
  "monorepo: closing the vendored twin leaves the lib/ source only",
  twinClosed?.length === 1 && twinClosed[0].uri.includes("/lib/thing.rb"),
  twinShort(twinClosed),
);
await monoSession.notify("workspace/didChangeWatchedFiles", {
  changes: [
    { uri: twinUri, type: 2 },
    {
      uri: toFileUrl(join(mono, "demo", "mygame", "drenv.lock")).href,
      type: 2,
    },
  ],
});
const twinWatched = await monoSession.request(
  "textDocument/definition",
  twinAt,
);
check(
  "monorepo: a watch event for the vendored twin leaves the lib/ source only",
  twinWatched?.length === 1 && twinWatched[0].uri.includes("/lib/thing.rb"),
  twinShort(twinWatched),
);
await monoSession.close();
await Deno.remove(mono, { recursive: true }).catch(() => {});

// LSP clients (vscode-languageclient and friends) append --stdio by
// convention; the server must tolerate it instead of exiting on an
// unknown option.
const stdioSession = miniSession(tmp, ["--stdio"]);
// deno-lint-ignore no-explicit-any
const stdioInit: any = await stdioSession.request("initialize", {
  processId: null,
  rootUri: toFileUrl(tmp).href,
  capabilities: {},
}).catch(() => null);
check(
  "cli: server tolerates the conventional --stdio flag",
  !!stdioInit?.capabilities?.completionProvider,
);
await stdioSession.close();
await pump.catch(() => {});
await Deno.remove(tmp, { recursive: true }).catch(() => {});

// --- P1 live sync: incremental didChange, watched files, cancellation -------
// A session that also captures publishDiagnostics per uri and acks any
// server→client request (e.g. client/registerCapability).

type LiveSession = {
  // deno-lint-ignore no-explicit-any
  request: (method: string, params: unknown) => Promise<any>;
  notify: (method: string, params: unknown) => Promise<void>;
  // deno-lint-ignore no-explicit-any
  diagnosticsFor: (uri: string) => any[];
  close: () => Promise<void>;
};

const liveSession = (cwd: string): LiveSession => {
  const proc = new Deno.Command(cmd, {
    args,
    cwd,
    stdin: "piped",
    stdout: "piped",
    stderr: "inherit",
  }).spawn();
  const w = proc.stdin.getWriter();
  let id = 5000;
  let buf = new Uint8Array(0);
  // deno-lint-ignore no-explicit-any
  const waiting = new Map<number, (r: any) => void>();
  // deno-lint-ignore no-explicit-any
  const lastDiag = new Map<string, any[]>();

  const sendLive = async (message: unknown) => {
    const body = encoder.encode(JSON.stringify(message));
    const header = encoder.encode(`Content-Length: ${body.length}\r\n\r\n`);
    const frame = new Uint8Array(header.length + body.length);
    frame.set(header);
    frame.set(body, header.length);
    await w.write(frame);
  };

  (async () => {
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
        if (body.method === "textDocument/publishDiagnostics") {
          lastDiag.set(body.params.uri, body.params.diagnostics);
        } else if (body.id !== undefined && body.method) {
          // Server→client request (registerCapability): a good client replies.
          sendLive({ jsonrpc: "2.0", id: body.id, result: null });
        } else if (body.id !== undefined && waiting.has(body.id)) {
          waiting.get(body.id)!(body.result);
          waiting.delete(body.id);
        }
      }
    }
  })();

  return {
    request: (method, params) => {
      const rid = id++;
      // deno-lint-ignore no-explicit-any
      const promise = new Promise<any>((resolve, reject) => {
        waiting.set(rid, resolve);
        setTimeout(() => reject(new Error(`timeout: ${method}`)), 15000);
      });
      sendLive({ jsonrpc: "2.0", id: rid, method, params });
      return promise;
    },
    notify: (method, params) => sendLive({ jsonrpc: "2.0", method, params }),
    diagnosticsFor: (uri) => lastDiag.get(uri) ?? [],
    close: async () => {
      await sendLive({ jsonrpc: "2.0", method: "exit", params: null });
      proc.kill();
    },
  };
};

const beat = () => new Promise((r) => setTimeout(r, 400));

const live = await Deno.makeTempDir({ prefix: "drenv-lsp-live-" });
await ensureDir(join(live, "mygame", "app"));
// Lines: 0 def tick, 1 helper call, 2 end, 3 blank, 4 def helper, 5 end, 6 blank.
const LIVE_MAIN = "def tick args\n  helper args\nend\n\ndef helper args\nend\n";
const liveMainPath = join(live, "mygame", "app", "main.rb");
await Deno.writeTextFile(liveMainPath, LIVE_MAIN);
const liveMainUri = toFileUrl(liveMainPath).href;

const liveSess = liveSession(live);
const liveInit = await liveSess.request("initialize", {
  processId: null,
  rootUri: toFileUrl(live).href,
  capabilities: { general: { positionEncodings: ["utf-16"] } },
});
check(
  "live: initialize advertises incremental sync (openClose + change:2)",
  liveInit?.capabilities?.textDocumentSync?.change === 2 &&
    liveInit?.capabilities?.textDocumentSync?.openClose === true,
  JSON.stringify(liveInit?.capabilities?.textDocumentSync),
);
check(
  "live: positionEncoding negotiated to utf-16 when the client offers it",
  liveInit?.capabilities?.positionEncoding === "utf-16",
  liveInit?.capabilities?.positionEncoding ?? "none",
);

await liveSess.notify("initialized", {});
await liveSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: liveMainUri,
    languageId: "ruby",
    version: 1,
    text: LIVE_MAIN,
  },
});
await beat();
check(
  "live: a clean buffer has no syntax error",
  !liveSess.diagnosticsFor(liveMainUri).some((d) =>
    d.message.includes("syntax error")
  ),
  `${liveSess.diagnosticsFor(liveMainUri).length} diag(s)`,
);

// Ranged edit that introduces a syntax error (an unclosed def at EOF).
await liveSess.notify("textDocument/didChange", {
  textDocument: { uri: liveMainUri, version: 2 },
  contentChanges: [{
    range: {
      start: { line: 6, character: 0 },
      end: { line: 6, character: 0 },
    },
    text: "def broken(",
  }],
});
await beat();
check(
  "live: incremental ranged edit surfaces a new syntax-error diagnostic",
  liveSess.diagnosticsFor(liveMainUri).some((d) =>
    d.message.includes("syntax error")
  ),
  `${liveSess.diagnosticsFor(liveMainUri).length} diag(s)`,
);

// A second ranged edit deletes exactly that text; the diagnostic clears.
await liveSess.notify("textDocument/didChange", {
  textDocument: { uri: liveMainUri, version: 3 },
  contentChanges: [{
    range: {
      start: { line: 6, character: 0 },
      end: { line: 6, character: "def broken(".length },
    },
    text: "",
  }],
});
await beat();
check(
  "live: a follow-up ranged edit clears the syntax-error diagnostic",
  !liveSess.diagnosticsFor(liveMainUri).some((d) =>
    d.message.includes("syntax error")
  ),
  `${liveSess.diagnosticsFor(liveMainUri).length} diag(s)`,
);

// A ranged insertion at the top shifts every line down by one; hover must
// still resolve against the recomputed positions.
await liveSess.notify("textDocument/didChange", {
  textDocument: { uri: liveMainUri, version: 4 },
  contentChanges: [{
    range: {
      start: { line: 0, character: 0 },
      end: { line: 0, character: 0 },
    },
    text: "\n",
  }],
});
await beat();
const liveHover = await liveSess.request("textDocument/hover", {
  textDocument: { uri: liveMainUri },
  position: { line: 2, character: 4 }, // "helper" call, now one line lower
});
check(
  "live: hover still resolves at a post-edit (shifted) position",
  (liveHover?.contents?.value ?? "").includes("helper"),
  (liveHover?.contents?.value ?? "").slice(0, 40),
);

// Watched files: a .rb created on disk becomes navigable after the event.
const extraPath = join(live, "mygame", "app", "extra.rb");
const extraUri = toFileUrl(extraPath).href;
const beforeCreate = await liveSess.request("textDocument/definition", {
  textDocument: { uri: extraUri },
  position: { line: 0, character: 6 },
});
check(
  "live: the new file's defs are absent before the watch event",
  Array.isArray(beforeCreate) && beforeCreate.length === 0,
  `${beforeCreate?.length ?? "?"} result(s)`,
);

await Deno.writeTextFile(extraPath, "def freshly_added args\nend\n");
await liveSess.notify("workspace/didChangeWatchedFiles", {
  changes: [{ uri: extraUri, type: 1 }], // 1 = Created
});
await beat();
const afterCreate = await liveSess.request("textDocument/definition", {
  textDocument: { uri: extraUri },
  position: { line: 0, character: 6 }, // inside "freshly_added"
});
check(
  "live: didChangeWatchedFiles indexes a created .rb — defs become navigable",
  Array.isArray(afterCreate) && afterCreate.length === 1 &&
    afterCreate[0].uri.endsWith("extra.rb") &&
    afterCreate[0].range.start.line === 0,
  `${afterCreate?.length ?? 0} result(s)`,
);

// Cancellation: a bogus id must not disturb the server.
await liveSess.notify("$/cancelRequest", { id: 999999 });
const afterCancel = await liveSess.request("textDocument/hover", {
  textDocument: { uri: liveMainUri },
  position: { line: 2, character: 4 },
});
check(
  "live: $/cancelRequest for a bogus id leaves the server responsive",
  (afterCancel?.contents?.value ?? "").includes("helper"),
  "follow-up request still answered",
);

await liveSess.close();
await Deno.remove(live, { recursive: true }).catch(() => {});

// --- P2/P3 integration: full engine index, inference-lite, new perf rules,
// tick-reachability gating, and the drenv.toml manifest service. -------------

const p23 = await Deno.makeTempDir({ prefix: "drenv-lsp-p23-" });
await ensureDir(join(p23, "mygame", "app"));

// tick → hot_path → render_sprites is the hot path; setup → bulk_labels is
// reachable but never per-frame (softens to Hint). `def self.build`, the
// `@return [Hud]` dispatch chain, and one-hop `enemies = []` typing exercise
// the inference tier.
const P23_MAIN = `def tick args
  hot_path args
end

def hot_path args
  render_sprites args
end

def render_sprites args
  args.outputs.sprites << [10, 10, 32, 32, "hero.png"]
end

def setup args
  bulk_labels args
end

def bulk_labels args
  args.state.hud.each do |h|
    args.outputs.labels << h
  end
end

def audio_demo args
  args.audio.
end

def grid_demo args
  args.grid.
end

def gtk_demo args
  args.gtk.
end

def geometry_demo args
  args.geometry.
end

def variable_demo
  enemies = []
  enemies.each
end

def hash_demo
  cfg = { hp: 100, name: "hero" }
  cfg.
end

def core_hover_demo
  [1, 2].each
end

class Hud
  # Draws the heads-up display.
  def draw
  end
end

class Sidebar
  def draw
  end
end

class UIManager
  # @return [Hud] the active hud
  def ui
  end

  def render_ui camera
    camera.ui.draw
  end
end

class Factory
  # Builds a factory.
  def self.build
  end
end

def make
  Factory.build
end
`;
const p23MainPath = join(p23, "mygame", "app", "main.rb");
await Deno.writeTextFile(p23MainPath, P23_MAIN);
const p23MainUri = toFileUrl(p23MainPath).href;

const p23Lines = P23_MAIN.split("\n");
const at = (needle: string) => {
  const line = p23Lines.findIndex((l) => l.includes(needle));
  return { line, col: p23Lines[line]?.indexOf(needle) ?? 0 };
};
const endOf = (needle: string) => {
  const line = p23Lines.findIndex((l) => l.includes(needle));
  return { line, character: (p23Lines[line] ?? "").length };
};

const p23Sess = liveSession(p23);
const p23Init = await p23Sess.request("initialize", {
  processId: null,
  rootUri: toFileUrl(p23).href,
  capabilities: { general: { positionEncodings: ["utf-16"] } },
});
check(
  "p2/p3: DragonRuby project activates",
  !!p23Init?.capabilities?.completionProvider,
  p23Init?.serverInfo?.version ?? "no response",
);
await p23Sess.notify("initialized", {});
await p23Sess.notify("textDocument/didOpen", {
  textDocument: {
    uri: p23MainUri,
    languageId: "ruby",
    version: 1,
    text: P23_MAIN,
  },
});
await beat();

// P2: the full args.* tree — `args.audio.` completes engine-derived members.
const audioCompletion = await p23Sess.request("textDocument/completion", {
  textDocument: { uri: p23MainUri },
  position: endOf("args.audio."),
});
const audioLabels = (audioCompletion ?? []).map((c: { label: string }) =>
  c.label
);
check(
  "p2: args.audio. lists engine-derived members (volume)",
  audioLabels.includes("volume"),
  `${audioLabels.length} items: ${audioLabels.slice(0, 6).join(", ")}`,
);

// P2: chains from bare-entity docs (Grid/Layout/Runtime) and the Geometry
// delegate — previously unkeyed because their headings carry no `(`args.x`)`.
const chainLabels = async (chain: string): Promise<string[]> => {
  const c = await p23Sess.request("textDocument/completion", {
    textDocument: { uri: p23MainUri },
    position: endOf(`${chain}.`),
  });
  return (c ?? []).map((x: { label: string }) => x.label);
};
const gridLabels = await chainLabels("args.grid");
check(
  "p2: args.grid. lists grid members (bottom, top, w, h)",
  ["bottom", "top", "w", "h"].every((m) => gridLabels.includes(m)),
  `${gridLabels.length} items`,
);
const gtkLabels = await chainLabels("args.gtk");
check(
  "p2: args.gtk. lists runtime methods (reset, dlopen)",
  gtkLabels.includes("reset") && gtkLabels.includes("dlopen"),
  `${gtkLabels.length} items`,
);
const geoChainLabels = await chainLabels("args.geometry");
check(
  "p2: args.geometry. mirrors the Geometry module (distance)",
  geoChainLabels.includes("distance") &&
    geoChainLabels.includes("intersect_rect?"),
  `${geoChainLabels.length} items`,
);

// P2: hover on a core method resolves the literal receiver and shows engine
// docs — `[1, 2].each` → Array#each from docs/api/array.md.
const eachPos = at("[1, 2].each");
const eachHover = await p23Sess.request("textDocument/hover", {
  textDocument: { uri: p23MainUri },
  position: {
    line: eachPos.line,
    character: p23Lines[eachPos.line].indexOf(".each") + 2,
  },
});
const eachDoc = eachHover?.contents?.value ?? "";
check(
  "p2: hover on [1,2].each shows engine core-method docs (Array#each)",
  eachDoc.includes("Array#each") && eachDoc.includes("DragonRuby"),
  eachDoc.slice(0, 50),
);

// P3: one-hop literal typing — `enemies = []` types the variable receiver so
// `enemies.` completes Array's core methods.
const enemiesPos = at("enemies.each");
const varCompletion = await p23Sess.request("textDocument/completion", {
  textDocument: { uri: p23MainUri },
  position: {
    line: enemiesPos.line,
    character: p23Lines[enemiesPos.line].indexOf("enemies.") +
      "enemies.".length,
  },
});
const varLabels = (varCompletion ?? []).map((c: { label: string }) => c.label);
check(
  "p3: variable receiver `enemies = []` completes Array methods",
  varLabels.includes("each") && varLabels.includes("map"),
  `${varLabels.length} items`,
);

// P3: a hash-literal local completes its symbol keys (DragonRuby dot-access)
// alongside Hash methods incl. the primitive-marker conveniences — and this
// dangling `cfg.` sits right before `end`, the degraded-tree case.
const hashCompletion = await p23Sess.request("textDocument/completion", {
  textDocument: { uri: p23MainUri },
  position: endOf("cfg."),
});
// deno-lint-ignore no-explicit-any
const hashItems: any[] = hashCompletion ?? [];
const hashLabels = hashItems.map((c) => c.label);
const keyLabels = hashItems.filter((c) => c.detail === "hash key").map((c) =>
  c.label
);
check(
  "p3: hash-literal local completes its keys + DR Hash conveniences",
  keyLabels.includes("hp") && keyLabels.includes("name") &&
    hashLabels.includes("sprite!") && hashLabels.includes("keys"),
  `keys: ${keyLabels.join(", ")}`,
);

// P3: @return-unique dispatch — `camera.ui.draw` types `ui` by its unique
// `@return [Hud]`, resolving `draw` to Hud#draw (not Sidebar#draw).
const drawPos = at("camera.ui.draw");
const drawDef = await p23Sess.request("textDocument/definition", {
  textDocument: { uri: p23MainUri },
  position: {
    line: drawPos.line,
    character: p23Lines[drawPos.line].indexOf(".draw") + 2,
  },
});
const hudDrawLine = p23Lines.findIndex((l, i) =>
  l.includes("def draw") && p23Lines[i - 1].includes("Draws the heads-up")
);
check(
  "p3: @return dispatch resolves camera.ui.draw to Hud#draw",
  Array.isArray(drawDef) && drawDef.length === 1 &&
    drawDef[0].uri.endsWith("main.rb") &&
    drawDef[0].range.start.line === hudDrawLine,
  `${drawDef?.length ?? 0} result(s) @ line ${
    drawDef?.[0]?.range?.start?.line
  }`,
);

// P3: singleton method — `def self.build` is indexed as Factory.build, so a
// definition through the constant receiver resolves to the def site.
const buildPos = at("Factory.build");
const buildDef = await p23Sess.request("textDocument/definition", {
  textDocument: { uri: p23MainUri },
  position: {
    line: buildPos.line,
    character: p23Lines[buildPos.line].indexOf(".build") + 2,
  },
});
check(
  "p3: singleton def self.build resolves from Factory.build",
  Array.isArray(buildDef) && buildDef.length === 1 &&
    buildDef[0].range.start.line ===
      p23Lines.findIndex((l) => l.includes("def self.build")),
  `${buildDef?.length ?? 0} result(s) @ line ${
    buildDef?.[0]?.range?.start?.line
  }`,
);

// P3 new rule: array-primitives-should-be-hashes fires on a hot-path
// (`tick → hot_path → render_sprites`) — Information (3).
const p23Diags = p23Sess.diagnosticsFor(p23MainUri);
const arrayPrim = p23Diags.find((d) => d.code === "array-primitives");
check(
  "p3: new perf rule (array-primitives) fires on a render layer, Information",
  !!arrayPrim && arrayPrim.severity === 3 &&
    (arrayPrim.codeDescription?.href ?? "").includes("rendering-primitives"),
  arrayPrim ? `severity ${arrayPrim.severity}` : "missing",
);

// P3 reachability gate: bulk-concatenation fires in `bulk_labels`, reached only
// from `setup` (never a tick) — softened from Information (3) to Hint (4).
const bulkConcat = p23Diags.find((d) => d.code === "bulk-concatenation");
check(
  "p3: reachability downgrades a non-tick perf hint to Hint (4)",
  !!bulkConcat && bulkConcat.severity === 4,
  bulkConcat ? `severity ${bulkConcat.severity}` : "missing",
);

// P3 manifest service: a drenv.toml didOpen produces a validation diagnostic
// for an unknown key (and no ruby handler touches it).
const manifestUri = toFileUrl(join(p23, "drenv.toml")).href;
const MANIFEST = '[package]\nroot = "app"\nbogus_key = "nope"\n';
await p23Sess.notify("textDocument/didOpen", {
  textDocument: {
    uri: manifestUri,
    languageId: "toml",
    version: 1,
    text: MANIFEST,
  },
});
await beat();
const manifestDiags = p23Sess.diagnosticsFor(manifestUri);
check(
  "p3: drenv.toml unknown key surfaces a validation diagnostic",
  manifestDiags.some((d) =>
    d.message.includes("bogus_key") && d.message.includes("not a known")
  ),
  `${manifestDiags.length} diag(s): ${
    manifestDiags[0]?.message?.slice(0, 60) ??
      "none"
  }`,
);

// P3 manifest completion: dependency-table keys come from utils/manifest.
const manifestCompletion = await p23Sess.request("textDocument/completion", {
  textDocument: { uri: manifestUri },
  position: { line: 0, character: 1 }, // just inside the `[` header
});
const manifestLabels = (manifestCompletion ?? []).map((c: { label: string }) =>
  c.label
);
check(
  "p3: drenv.toml completion offers top-level tables",
  manifestLabels.includes("package") && manifestLabels.includes("dependencies"),
  manifestLabels.join(", "),
);

// A sibling non-drenv .toml is ignored: no diagnostics, no completion.
const otherTomlUri = toFileUrl(join(p23, "Cargo.toml")).href;
await p23Sess.notify("textDocument/didOpen", {
  textDocument: {
    uri: otherTomlUri,
    languageId: "toml",
    version: 1,
    text: "[package]\nbogus_key = 1\n",
  },
});
await beat();
check(
  "p3: a non-drenv .toml is ignored (no diagnostics)",
  p23Sess.diagnosticsFor(otherTomlUri).length === 0,
  `${p23Sess.diagnosticsFor(otherTomlUri).length} diag(s)`,
);

await p23Sess.close();
await Deno.remove(p23, { recursive: true }).catch(() => {});

// --- One file, one index entry ---------------------------------------------
// VS Code percent-encodes `(`, `)` and `+`, which Deno's file URLs leave
// literal. Both spellings are the same file.
const spell = await Deno.makeTempDir({ prefix: "drenv-lsp-uri-" });
const spellDir = join(spell, "mygame", "app", "my game (v2)+");
await ensureDir(spellDir);
const SPELL_MAIN = "def tick args\n  odd_path\nend\n";
const SPELL_UTIL = "# Docs.\ndef odd_path\nend\n";
const spellMainUri = toFileUrl(join(spell, "mygame", "app", "main.rb")).href;
await Deno.writeTextFile(join(spell, "mygame", "app", "main.rb"), SPELL_MAIN);
await Deno.writeTextFile(join(spellDir, "util.rb"), SPELL_UTIL);
const spellUtilUri = toFileUrl(join(spellDir, "util.rb")).href
  .replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("+", "%2B");

const spellSess = liveSession(spell);
await spellSess.request("initialize", {
  processId: null,
  rootUri: toFileUrl(spell).href,
  capabilities: {},
});
await spellSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: spellMainUri,
    languageId: "ruby",
    version: 1,
    text: SPELL_MAIN,
  },
});
const spellAt = {
  textDocument: { uri: spellMainUri },
  position: { line: 1, character: 4 },
  context: { includeDeclaration: true },
};
const spellRefsBefore =
  (await spellSess.request("textDocument/references", spellAt))?.length;
await spellSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: spellUtilUri,
    languageId: "ruby",
    version: 1,
    text: SPELL_UTIL,
  },
});
const spellOpenDef = await spellSess.request(
  "textDocument/definition",
  spellAt,
);
const spellOpenRefs = await spellSess.request(
  "textDocument/references",
  spellAt,
);
check(
  "uri: a percent-encoded spelling of a scanned file is indexed once",
  spellOpenDef?.length === 1 && spellOpenRefs?.length === spellRefsBefore,
  `definition ${spellOpenDef?.length}, references ${spellOpenRefs?.length} ` +
    `(was ${spellRefsBefore})`,
);
check(
  "uri: replies name an open document the way the client spelled it",
  spellOpenDef?.[0]?.uri === spellUtilUri,
  spellOpenDef?.[0]?.uri ?? "no result",
);
const spellSelf = await spellSess.request("textDocument/definition", {
  textDocument: { uri: spellUtilUri },
  position: { line: 1, character: 6 },
});
check(
  "uri: a request under the client's spelling finds the document",
  spellSelf?.length === 1 && spellSelf[0].uri === spellUtilUri,
  JSON.stringify(spellSelf?.map((d: { uri: string }) => d.uri)),
);
await spellSess.notify("textDocument/didClose", {
  textDocument: { uri: spellUtilUri },
});
const spellClosedDef = await spellSess.request(
  "textDocument/definition",
  spellAt,
);
check(
  "uri: closing the encoded spelling leaves one definition",
  spellClosedDef?.length === 1,
  `${spellClosedDef?.length} definition(s)`,
);

// Diagnostics go to the spelling the client opened, and VS Code on Windows
// writes the drive as `c%3A`, which the server holds as `C:`.
await spellSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: spellUtilUri,
    languageId: "ruby",
    version: 2,
    text: "def odd_path(\n",
  },
});
await beat();
check(
  "uri: diagnostics name an open document the way the client spelled it",
  spellSess.diagnosticsFor(spellUtilUri).length > 0,
  `${spellSess.diagnosticsFor(spellUtilUri).length} diag(s)`,
);
await spellSess.notify("textDocument/didClose", {
  textDocument: { uri: spellUtilUri },
});
const winUri = "file:///c%3A/drenv-uri-test/mygame/app/win.rb";
await spellSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: winUri,
    languageId: "ruby",
    version: 1,
    text: "def win_only(\n",
  },
});
await beat();
check(
  "uri: a Windows c%3A document gets diagnostics under its own spelling",
  spellSess.diagnosticsFor(winUri).length > 0,
  `${spellSess.diagnosticsFor(winUri).length} diag(s)`,
);
await spellSess.notify("textDocument/didChange", {
  textDocument: { uri: winUri, version: 2 },
  contentChanges: [{ text: "def win_only\nend\nwin_only\n" }],
});
const winDef = await spellSess.request("textDocument/definition", {
  textDocument: { uri: winUri },
  position: { line: 2, character: 2 },
});
check(
  "uri: a definition in a Windows c%3A document uses its own spelling",
  winDef?.length === 1 && winDef[0].uri === winUri,
  JSON.stringify(winDef?.map((d: { uri: string }) => d.uri)),
);
await spellSess.close();
await Deno.remove(spell, { recursive: true }).catch(() => {});

// --- a long editing session: syntax trees are freed ---------------------------
// Each tree of this 1,500-line buffer takes about 2 MB of WASM heap. Unfreed,
// the parser died near edit 1,060 and the file lost every definition.
const longDir = await Deno.makeTempDir({ prefix: "drenv-lsp-long-" });
await ensureDir(join(longDir, "mygame", "app"));
let LONG_MAIN = "module Game\n";
for (let i = 0; i < 214; i++) {
  LONG_MAIN += `  class C${i}\n    # doc\n    def m${i}(a, b)\n` +
    `      x = a.foo(b).bar { |z| z + ${i} }\n      "s#{x}"\n    end\n  end\n`;
}
LONG_MAIN += "end\n";
const longPath = join(longDir, "mygame", "app", "main.rb");
await Deno.writeTextFile(longPath, LONG_MAIN);
const longUri = toFileUrl(longPath).href;
const longSess = liveSession(longDir);
await longSess.request("initialize", {
  processId: null,
  rootUri: toFileUrl(longDir).href,
  capabilities: {},
});
await longSess.notify("initialized", {});
await longSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: longUri,
    languageId: "ruby",
    version: 1,
    text: LONG_MAIN,
  },
});
const longLast = LONG_MAIN.split("\n").length - 1;
const LONG_EDITS = 1300;
let longHover = "";
let longFailedAt = -1;
for (let i = 1; i <= LONG_EDITS && longFailedAt < 0; i++) {
  // One typed character at the end of the file, then its removal.
  await longSess.notify("textDocument/didChange", {
    textDocument: { uri: longUri, version: i + 1 },
    contentChanges: [{
      range: {
        start: { line: longLast, character: 0 },
        end: { line: longLast, character: i % 2 ? 0 : 1 },
      },
      text: i % 2 ? "#" : "",
    }],
  });
  if (i % 50 !== 0) continue;
  const hover = await longSess.request("textDocument/hover", {
    textDocument: { uri: longUri },
    position: { line: 1, character: 9 },
  });
  longHover = hover?.contents?.value ?? "";
  if (
    !longHover.includes("Game::C0") ||
    longSess.diagnosticsFor(longUri).length > 0
  ) longFailedAt = i;
}
check(
  `long session: ${LONG_EDITS} edits of a 1,500-line buffer still parse it`,
  longFailedAt < 0,
  longFailedAt < 0
    ? longHover.slice(0, 20)
    : `failed by edit ${longFailedAt}: hover ${
      JSON.stringify(longHover.slice(0, 40))
    }, diagnostics ${
      JSON.stringify(
        longSess.diagnosticsFor(longUri).map((d) => d.message.slice(0, 50)),
      )
    }`,
);
await longSess.close();
await Deno.remove(longDir, { recursive: true }).catch(() => {});

// --- typing a call inside a class: the bracket is open for a while ------------
// `(` is the signature trigger, and an editor without auto-pairing leaves it
// open. The open bracket used to turn the whole file into one syntax error.
const openDir = await Deno.makeTempDir({ prefix: "drenv-lsp-open-" });
await ensureDir(join(openDir, "mygame", "app"));
// Lines: 0 module, 1 class Player, 2 doc, 3 hit, 4 hp, 5 end, 6 class Kid,
// 7 run, 8 pl =, 9 the line typed, 10 end, 11 after, 12 end, 13 end.
const OPEN_MAIN = [
  "module Game",
  "  class Player",
  "    # @param n [Integer]",
  "    def hit(n); end",
  "    def hp; end",
  "  end",
  "  class Kid",
  "    def run",
  "      pl = Player.new",
  "      ",
  "    end",
  "    def after; end",
  "  end",
  "end",
  "",
].join("\r\n");
const openPath = join(openDir, "mygame", "app", "main.rb");
await Deno.writeTextFile(openPath, OPEN_MAIN);
const openUri = toFileUrl(openPath).href;
const openSess = liveSession(openDir);
await openSess.request("initialize", {
  processId: null,
  rootUri: toFileUrl(openDir).href,
  capabilities: {},
});
await openSess.notify("initialized", {});
await openSess.notify("textDocument/didOpen", {
  textDocument: {
    uri: openUri,
    languageId: "ruby",
    version: 1,
    text: OPEN_MAIN,
  },
});
let openVersion = 1;
let openColumn = 6;
/** Types `text` at the end of line 9, one character per change. */
const typeOpen = async (text: string) => {
  for (const ch of text) {
    await openSess.notify("textDocument/didChange", {
      textDocument: { uri: openUri, version: ++openVersion },
      contentChanges: [{
        range: {
          start: { line: 9, character: openColumn },
          end: { line: 9, character: openColumn },
        },
        text: ch,
      }],
    });
    openColumn++;
  }
};
const openCursor = () => ({
  textDocument: { uri: openUri },
  position: { line: 9, character: openColumn },
});
const openSyntax = () =>
  openSess.diagnosticsFor(openUri).filter((d) =>
    d.message.startsWith("syntax error")
  ).map((d) =>
    `${d.range.start.line}:${d.range.start.character}-${d.range.end.line}:${d.range.end.character} ${d.message}`
  );

await typeOpen("pl.");
const openDot = await openSess.request("textDocument/completion", openCursor());
// deno-lint-ignore no-explicit-any
const openLabels = (r: any): string[] =>
  // deno-lint-ignore no-explicit-any
  (Array.isArray(r) ? r : r?.items ?? []).map((i: any) => i.label);
check(
  "open bracket: `pl.` in a namespaced class completes Game::Player",
  openLabels(openDot).includes("hit") && openLabels(openDot).includes("hp"),
  openLabels(openDot).slice(0, 6).join(","),
);
await typeOpen("hit(");
const openSig = await openSess.request(
  "textDocument/signatureHelp",
  openCursor(),
);
check(
  "open bracket: `pl.hit(` gives signature help before the `)` exists",
  openSig?.signatures?.[0]?.label === "pl.hit(n: Integer)" &&
    openSig?.activeParameter === 0,
  JSON.stringify(openSig?.signatures?.[0]?.label ?? null),
);
const openHover = await openSess.request("textDocument/hover", {
  textDocument: { uri: openUri },
  position: { line: 11, character: 9 },
});
check(
  "open bracket: the method below keeps its namespace",
  (openHover?.contents?.value ?? "").includes("Game::Kid#after"),
  (openHover?.contents?.value ?? "null").slice(0, 40),
);
await beat();
check(
  "open bracket: the syntax error is on the typed line only",
  openSyntax().length === 1 && openSyntax()[0].startsWith("9:6-9:13 "),
  JSON.stringify(openSyntax()),
);
await typeOpen("pl.");
const openArg = await openSess.request("textDocument/completion", openCursor());
check(
  "open bracket: `pl.hit(pl.` completes inside the open call",
  openLabels(openArg).includes("hit") && openLabels(openArg).includes("hp"),
  openLabels(openArg).slice(0, 6).join(","),
);
await typeOpen("hp)");
await beat();
check(
  "open bracket: closing it clears the syntax error",
  openSyntax().length === 0,
  JSON.stringify(openSyntax()),
);
await openSess.close();
await Deno.remove(openDir, { recursive: true }).catch(() => {});

console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} FAILED`);
Deno.exit(failures === 0 ? 0 : 1);
