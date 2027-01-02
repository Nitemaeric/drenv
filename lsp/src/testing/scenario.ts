// Behaviour-test helper: "given this Ruby source and cursor, when the editor
// requests X, then the user sees Y". It builds a real workspace, resolver and
// (small, synthesized) engine index, and calls the same handlers the server
// dispatches to. No internals are asserted on: only what an editor receives.
//
//   const s = await given(`
//     class Gizmo
//       def spin; end
//     end
//     def tick args
//       g = Gizmo.new
//       g.‸
//     end
//   `);
//   s.complete().labels          // what the menu lists, top first
//
// The cursor is `‸` (U+2038), not `|`: Ruby uses `|` for block parameters.
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { EngineIndex } from "../engine.ts";
import { Resolver } from "../resolve.ts";
import { Ruby } from "../ruby.ts";
import type { Pos } from "../types.ts";
import { Workspace } from "../workspace.ts";
import { YardRenderer } from "../yard.ts";
import { completion } from "../handlers/completion.ts";
import type { Ctx } from "../handlers/ctx.ts";
import { diagnostics } from "../handlers/diagnostics.ts";
import { hover } from "../handlers/hover.ts";
import { definition, references } from "../handlers/navigation.ts";
import { signatureHelp } from "../handlers/signature.ts";

export const CURSOR = "‸";

/** Where a file lives in the scenario's project. */
export const uriOf = (path: string) => `file:///game/mygame/${path}`;
export const MAIN = "app/main.rb";

/** Splits the cursor marker out of `marked`. A common leading indent (a
 * template literal's) is removed first, so positions read as written. */
export const cursorIn = (
  marked: string,
): { text: string; pos: Pos | null } => {
  const src = dedent(marked);
  const at = src.indexOf(CURSOR);
  if (at < 0) return { text: src, pos: null };
  if (src.indexOf(CURSOR, at + 1) >= 0) {
    throw new Error("scenario: more than one cursor marker");
  }
  const before = src.slice(0, at).split("\n");
  return {
    text: src.slice(0, at) + src.slice(at + CURSOR.length),
    pos: { line: before.length - 1, character: before.at(-1)!.length },
  };
};

const dedent = (s: string): string => {
  const lines = s.replace(/^\n/, "").replace(/\n[ \t]*$/, "\n").split("\n");
  const indents = lines.filter((l) => l.trim()).map((l) =>
    l.match(/^ */)![0].length
  );
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
};

export type Item = {
  label: string;
  kind?: number;
  detail?: string;
  sortText?: string;
  filterText?: string;
  documentation?: { kind: string; value: string };
  textEdit?: { range: { start: Pos; end: Pos }; newText: string };
};

/** LSP CompletionItemKind, the ones the server sends. */
export const Kind = {
  Method: 2,
  Function: 3,
  Field: 5,
  Variable: 6,
  Class: 7,
  Module: 9,
  Keyword: 14,
  Constant: 21,
} as const;

/** A completion reply as the user meets it: in menu order. */
export class Menu {
  readonly items: Item[];
  constructor(raw: unknown[]) {
    // A client orders by sortText, and by label where there is none.
    const key = (i: Item) => i.sortText ?? i.label;
    this.items = [...(raw as Item[])].sort((a, b) =>
      key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0
    );
  }
  get labels(): string[] {
    return this.items.map((i) => i.label);
  }
  get isEmpty(): boolean {
    return this.items.length === 0;
  }
  top(n: number): string[] {
    return this.labels.slice(0, n);
  }
  has(label: string): boolean {
    return this.labels.includes(label);
  }
  item(label: string): Item | undefined {
    return this.items.find((i) => i.label === label);
  }
  /** Every entry for a label: more than one is a duplicate row in the menu. */
  all(label: string): Item[] {
    return this.items.filter((i) => i.label === label);
  }
  /** Menu position, -1 when absent. */
  rank(label: string): number {
    return this.labels.indexOf(label);
  }
  /** True when `a` is listed above `b` (both must be listed). */
  ranks(a: string, b: string): boolean {
    return this.rank(a) >= 0 && this.rank(b) >= 0 &&
      this.rank(a) < this.rank(b);
  }
  /** The rows left once the editor filters by the word being typed (a
   * case-insensitive subsequence, as VS Code, Zed and nvim-cmp filter), still
   * in the server's order. */
  filtered(word: string): string[] {
    const w = word.toLowerCase();
    return this.labels.filter((label) => {
      let j = 0;
      for (const c of label.toLowerCase()) if (c === w[j]) j++;
      return j >= w.length;
    });
  }
  /** Labels the server took from mruby (`detail` Kernel, Class or Module). */
  get mruby(): string[] {
    return this.items.filter((i) =>
      ["Kernel", "Class", "Module"].includes(i.detail ?? "")
    ).map((i) => i.label);
  }
}

// --- engine -----------------------------------------------------------------
// A cut-down DragonRuby unpack: enough for `args.`, `args.outputs.`,
// `Geometry.` and a DragonRuby Array extension. Built once per test process.
const ENGINE_FILES: Record<string, string> = {
  "docs/oss/dragon/geometry.rb": `module Geometry
  # Returns the distance between two points.
  def distance point_one, point_two
    point_one.x
    point_one.y
    point_two.x
    point_two.y
  end

  # Whether two rects intersect.
  def intersect_rect? rect_one, rect_two, tolerance = 0.1
    rect_one.x
  end

  class << self
    def rect_props r
      rect_props_ffi r
    end

    # The one a call on the module runs.
    def distance point_one, point_two
      point_one.x + point_one.y + point_two.x + point_two.y
    end

    def anchor_rect r
    end

    alias_method :rect, :rect_props
    alias_method :gap_between, :distance
  end
end
`,
  "docs/oss/dragon/args.rb": `module GTK
  class Args
    attr_accessor :inputs
    attr_accessor :outputs
    attr_accessor :state
  end
end
`,
  "docs/oss/dragon/outputs.rb": `module GTK
  module WatchLabels
    def watch o, label_style: nil
    end

    def watch_fps
    end

    def self.push sender
    end
  end
end
`,
  "docs/api/outputs.md": `# Outputs (\`args.outputs\`)

## \`solids\`

Add solids to the screen.

## \`sprites\`

Add sprites to the screen.

## \`labels\`

Add labels to the screen.

### \`attr_sprite\`

The \`attr_sprite\` class macro adds all properties needed to render a sprite.
`,
  "docs/api/inputs.md": `# Inputs (\`args.inputs\`)

## \`up\`

Up is pressed.

### Key States

| Access Style | Notes |
|---|---|
| \`keyboard.key_down.g\` | Pressed this frame only |

## Keyboard (\`args.inputs.keyboard\`)

### \`left\`

Left is pressed on the keyboard.

## Mouse (\`args.inputs.mouse\`)

### \`click\`

The click.
`,
  "docs/api/array.md": `# Array

## \`reject_nil\`

Removes nil elements.

## \`map_2d\`

Maps over a two-dimensional grid.

## \`each\`

Invokes the block for each item.
`,
  // The shapes below are the ones 7.25's docs use.
  "docs/oss/dragon/keyboard.rb": `module GTK
  class Keyboard
    attr_accessor :key_down

    def left_wasd
      a_scancode
    end

    def __directional_vector__ l
    end
  end
end
`,
  "docs/oss/dragon/keyboard_keys_aliases.rb": `module GTK
  class KeyboardKeys
    attr_accessor :g, :space,
                  :enter

    alias_method :return_key, :enter
  end
end
`,
  "docs/oss/dragon/controller/keys.rb": `module GTK
  class Controller
    class Keys
      LABELS = [
        :a, :b
      ].freeze

      LABELS.each do |label|
        attr label
      end

      alias_method :south, :a
    end
  end
end
`,
  "docs/api/numeric.md": `# Numeric

## \`frame_index\`

Helps to determine the index of a sprite animation.

## \`times\`

Executes a block a number of times.
`,
  "docs/api/layout.md": `# Layout

## \`rect\`

Returns a cell of the layout.
`,
  "docs/api/grid.md": `# Grid

## \`allscreen_w\`

Returns the width of the screen.
`,
  "docs/api/geometry.md": `# Geometry

### \`intersect_rect?\`

Invocation variants:

- \`instance.intersect_rect?(other, tolerance)\`
- \`Geometry.intersect_rect?(rect_1, rect_2, tolerance)\`

Given two rectangles, returns whether they intersect.
`,
  "docs/api/runtime.md": `# Runtime (\`DR\`)

## Class Macros

### \`attr_dr\`

The \`attr_dr\` class macro adds DragonRuby's environment methods to your class.

## Top Level Functions

### \`boot\`

This function will be called once when your game boots.

### \`reset\`

This function will be called if \`DR.reset\` is invoked.

## Functions

### \`reset\`

Resets DragonRuby's internal state.

### \`write_file\`

Writes a file.

# State (\`args.state\`)

Store your game state inside of this \`state\`.

## \`as_hash\`

Entity cast to a \`Hash\`.

## \`tick_count\`

Returns the current tick of the game.

# \`Kernel\`

Kernel has patches.

## \`tick_count\`

Returns the current tick, reset with the game.

## \`global_tick_count\`

Returns the tick since the start.
`,
};

export const ENGINE_VERSION = "7.25";

let shared: Promise<{ ruby: Ruby; engine: EngineIndex }> | undefined;
const boot = () =>
  shared ??= (async () => {
    const ruby = await Ruby.init();
    const tmp = await Deno.makeTempDir({ prefix: "drenv-scenario-engine-" });
    // The directory name is the engine version hover and diagnostics print.
    const dir = join(tmp, ENGINE_VERSION);
    try {
      for (const [path, text] of Object.entries(ENGINE_FILES)) {
        await ensureDir(join(dir, path, ".."));
        await Deno.writeTextFile(join(dir, path), text);
      }
      // No cacheDir: the index is parsed from these files, never from a
      // machine's drenv cache.
      return { ruby, engine: await EngineIndex.build(ruby, dir) };
    } finally {
      await Deno.remove(tmp, { recursive: true });
    }
  })();

// --- scenario ---------------------------------------------------------------
export class Scenario {
  readonly ctx: Ctx;
  uri: string;
  pos: Pos;

  constructor(ctx: Ctx, uri: string, pos: Pos) {
    this.ctx = ctx;
    this.uri = uri;
    this.pos = pos;
  }

  get text(): string {
    return this.ctx.ws.fileText(this.uri) ?? "";
  }
  /** The cursor's line up to the cursor. */
  get typed(): string {
    return (this.text.split("\n")[this.pos.line] ?? "").slice(
      0,
      this.pos.character,
    );
  }

  /** `textDocument/completion` at the cursor. */
  complete(): Menu {
    return new Menu(completion(this.ctx, this.uri, this.pos));
  }
  /** `textDocument/hover` at the cursor: the markdown shown, or null. */
  hover(): string | null {
    const h = hover(this.ctx, this.uri, this.pos) as
      | { contents?: { value?: string } }
      | null;
    return h?.contents?.value ?? null;
  }
  /** `textDocument/signatureHelp`: the active signature's label and the
   * active parameter's label, or null when no popup shows. */
  signature(): { label: string; parameter: string | null } | null {
    // deno-lint-ignore no-explicit-any
    const help = signatureHelp(this.ctx, this.uri, this.pos) as any;
    const sig = help?.signatures?.[help.activeSignature ?? 0];
    if (!sig) return null;
    const p = sig.parameters?.[help.activeParameter ?? 0]?.label;
    return {
      label: sig.label,
      parameter: typeof p === "string"
        ? p
        : Array.isArray(p)
        ? sig.label.slice(p[0], p[1])
        : null,
    };
  }
  /** `textDocument/definition`: `path:line` (1-based) of each target. */
  definition(): string[] {
    return this.#places(definition(this.ctx, this.uri, this.pos));
  }
  /** `textDocument/references`: `path:line` (1-based) of each hit. */
  references(): string[] {
    return this.#places(references(this.ctx, this.uri, this.pos));
  }
  /** The messages published for the cursor's file. */
  diagnostics(): string[] {
    return (diagnostics(this.ctx, this.uri) as { message: string }[]).map((d) =>
      d.message
    );
  }

  /** Types `text` at the cursor as one incremental edit (a paste, or an
   * editor that batches keys) and moves the cursor after it. */
  insert(text: string): this {
    this.ctx.ws.applyEdits(this.uri, [{
      range: { start: this.pos, end: this.pos },
      text,
    }]);
    const lines = text.split("\n");
    this.pos = lines.length === 1
      ? { line: this.pos.line, character: this.pos.character + text.length }
      : {
        line: this.pos.line + lines.length - 1,
        character: lines.at(-1)!.length,
      };
    return this;
  }
  /** Types `text` one key at a time, as `didChange` edits. After each key
   * `each` sees the scenario, with what is on the line so far. */
  type(text: string, each?: (s: this, line: string) => void): this {
    for (const ch of text) {
      this.insert(ch);
      each?.(this, this.typed);
    }
    return this;
  }
  /** Deletes `count` characters before the cursor, one key at a time. */
  backspace(count = 1): this {
    for (let i = 0; i < count; i++) {
      const start = { ...this.pos, character: this.pos.character - 1 };
      this.ctx.ws.applyEdits(this.uri, [{
        range: { start, end: this.pos },
        text: "",
      }]);
      this.pos = start;
    }
    return this;
  }
  /** Moves the cursor without editing. */
  at(pos: Pos): this {
    this.pos = pos;
    return this;
  }

  #places(locs: unknown[]): string[] {
    return (locs as { uri: string; range: { start: Pos } }[]).map((l) =>
      `${l.uri.replace(uriOf(""), "")}:${l.range.start.line + 1}`
    );
  }
}

type Options = {
  /** `false` for a machine with no DragonRuby engine installed. */
  engine?: boolean;
};

/** A project holding `files` (path under `mygame/` to source), or one source
 * as `app/main.rb`. Exactly one file carries the cursor marker. */
export const given = async (
  files: string | Record<string, string>,
  options: Options = {},
): Promise<Scenario> => {
  const { ruby, engine } = await boot();
  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const ctx: Ctx = {
    ws,
    resolver,
    yard: new YardRenderer(resolver),
    engine: options.engine === false
      ? await EngineIndex.build(ruby, "")
      : engine,
  };
  let cursor: { uri: string; pos: Pos } | undefined;
  const entries = typeof files === "string" ? { [MAIN]: files } : files;
  for (const [path, marked] of Object.entries(entries)) {
    const { text, pos } = cursorIn(marked);
    ws.indexFile(uriOf(path), text);
    if (pos) {
      if (cursor) throw new Error("scenario: a cursor in more than one file");
      cursor = { uri: uriOf(path), pos };
    }
  }
  if (!cursor) throw new Error(`scenario: no ${CURSOR} cursor in any file`);
  return new Scenario(ctx, cursor.uri, cursor.pos);
};

/** Marks a scenario the server gets wrong today. The body states what the
 * user should see; the test passes while that still fails, and fails once
 * it holds, so a fix has to come back here and drop the marker. Listed in
 * lsp/TEST_AUDIT.md. */
export const knownGap = (
  body: () => void | Promise<void>,
): () => Promise<void> =>
async () => {
  try {
    await body();
  } catch {
    return; // still wrong, as recorded
  }
  throw new Error(
    "this known gap now behaves as the user expects: remove knownGap() " +
      "and its entry in lsp/TEST_AUDIT.md",
  );
};
