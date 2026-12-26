// The server as an editor drives it: a project on disk, `drenv lsp` over
// stdio, a file opened and typed into one key at a time. Covers what the
// handler tests cannot: incremental sync, request order and the wire shapes.
import { assert, assertEquals, assertFalse } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join, toFileUrl } from "@std/path";

import { Editor } from "./src/testing/client.ts";

const FILES: Record<string, string> = {
  // A raw DragonRuby unzip: the engine's docs beside mygame/, so the test
  // does not depend on a drenv-managed engine on this machine.
  "dragonruby": "",
  "docs/oss/dragon/geometry.rb":
    "module Geometry\n  def distance point_one, point_two\n    point_one.x\n  end\nend\n",
  "docs/oss/dragon/args.rb":
    "module GTK\n  class Args\n    attr_accessor :outputs\n    attr_accessor :state\n  end\nend\n",
  "docs/api/outputs.md":
    "# Outputs (`args.outputs`)\n\n## `solids`\n\nSolids.\n\n## `sprites`\n\nSprites.\n",
  "mygame/app/repl.rb":
    "xrepl do\n  def function_with_nil_default_with_local a = nil\n    a\n  end\nend\n",
  "mygame/app/gizmo.rb":
    "class Gizmo\n  # Spins the gizmo.\n  # @param speed [Integer] turns per tick\n" +
    "  def spin speed, direction = 1\n  end\nend\n",
  "mygame/app/main.rb": "def tick args\n  @gizmo ||= Gizmo.new\n  \nend\n",
};

const project = async (): Promise<
  { root: string; uri: (p: string) => string }
> => {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: "drenv-lsp-behavior-" }),
  );
  for (const [path, text] of Object.entries(FILES)) {
    await ensureDir(join(root, path, ".."));
    await Deno.writeTextFile(join(root, path), text);
  }
  return { root, uri: (p) => toFileUrl(join(root, "mygame", p)).href };
};

// deno-lint-ignore no-explicit-any
const labels = (items: any[]): string[] => items.map((i) => i.label);

Deno.test("an editing session over the wire", async (t) => {
  const { root, uri } = await project();
  const editor = new Editor(root);
  const main = uri("app/main.rb");
  try {
    const init = await editor.start(toFileUrl(root).href);
    await editor.open(main, FILES["mygame/app/main.rb"]);
    let cursor = { line: 2, character: 2 };

    await t.step("advertises `.`, `@` and `:` as completion triggers", () => {
      assertEquals(init.capabilities.completionProvider.triggerCharacters, [
        ".",
        "@",
        ":",
      ]);
      assertEquals(init.capabilities.textDocumentSync.change, 2);
    });

    await t.step(
      "typing `if @gizmo.nil?` offers the gizmo's methods at every key, never a function",
      async () => {
        let asked = 0;
        cursor = await editor.type(
          main,
          cursor,
          "if @gizmo.nil?",
          async (at, typed) => {
            if (!typed.includes(".")) return;
            asked++;
            const items = await editor.complete(main, at);
            assertEquals(labels(items).slice(0, 2), ["spin", "nil?"], typed);
            assertEquals(items.filter((i) => i.kind === 3), [], typed);
            assertFalse(
              labels(items).includes("function_with_nil_default_with_local"),
              typed,
            );
          },
        );
        assertEquals(asked, 5);
      },
    );

    await t.step(
      "typing `@` offers the instance variables in scope",
      async () => {
        const items = await editor.complete(main, { line: 2, character: 6 });
        assertEquals(labels(items), ["@gizmo"]);
        // The edit replaces the sigil too, for clients whose word stops at `@`.
        assertEquals(items[0].textEdit.range.start, { line: 2, character: 5 });
      },
    );

    await t.step(
      "the unfinished `if` is reported, on its own line",
      async () => {
        const messages = await editor.diagnostics(main, (m) => m.length > 0);
        assert(messages.some((m) => m.includes("end")), messages.join("; "));
      },
    );

    await t.step(
      "the body of the unfinished `if` completes, with docs and signature help",
      async () => {
        cursor = await editor.type(main, cursor, "\n    @gizmo.sp");
        const items = await editor.complete(main, cursor);
        assertEquals(items[0].label, "spin");
        assert(items[0].documentation.value.includes("Spins the gizmo"));

        cursor = await editor.type(main, cursor, "in(3, ");
        const help = await editor.at("signatureHelp", main, cursor);
        const sig = help.signatures[help.activeSignature ?? 0];
        assert(sig.label.includes("spin(speed"), sig.label);
        assertEquals(help.activeParameter, 1);

        const hover = await editor.at("hover", main, {
          line: cursor.line,
          character: cursor.character - 6, // on `spin`
        });
        assert(hover.contents.value.includes("Gizmo#spin"));
        assert(hover.contents.value.includes("turns per tick"));

        const target = await editor.at("definition", main, {
          line: cursor.line,
          character: cursor.character - 6,
        });
        assertEquals(target.length, 1);
        assertEquals(target[0].uri, uri("app/gizmo.rb"));
        assertEquals(target[0].range.start.line, 3);
      },
    );

    await t.step(
      "closing the call and the `if` clears the diagnostics",
      async () => {
        cursor = await editor.type(main, cursor, "2)\n  end");
        assertEquals(await editor.diagnostics(main, (m) => m.length === 0), []);
      },
    );

    await t.step(
      "one didChange with several edits is applied in order",
      async () => {
        // A multi-cursor edit or a format-on-type: two ranged changes, the
        // second positioned in the text the first one left.
        const line = cursor.line + 1; // the `end` of tick
        await editor.change(main, [
          {
            range: {
              start: { line, character: 0 },
              end: { line, character: 0 },
            },
            text: "  args.\n",
          },
          {
            range: {
              start: { line, character: 7 },
              end: { line, character: 7 },
            },
            text: "outputs.",
          },
        ]);
        const items = await editor.complete(main, { line, character: 15 });
        assertEquals(labels(items).slice(0, 2), ["solids", "sprites"]);
        assert(labels(items).includes("nil?"));
        assertFalse(labels(items).includes("puts"));
      },
    );

    await t.step("a whole-document change replaces the buffer", async () => {
      const text = "def tick args\n  items = []\n  items.ea\n  pu\nend\n";
      await editor.change(main, [{ text }]);
      const after = await editor.complete(main, { line: 2, character: 10 });
      assertEquals(after[0].label, "each");
      const bare = await editor.complete(main, { line: 3, character: 4 });
      const puts = bare.find((i) => i.label === "puts");
      assertEquals(puts?.detail, "Kernel");
      assert(
        labels(bare).indexOf("items") < labels(bare).indexOf("puts"),
        "the local above Kernel's function",
      );
    });

    await t.step(
      "a save reports an unknown engine method held back while typing",
      async () => {
        await editor.change(main, [{
          text: "def tick args\n  Geometry.\nend\n",
        }]);
        await editor.type(main, { line: 1, character: 11 }, "nope");
        await editor.notify("textDocument/didSave", {
          textDocument: { uri: main },
        });
        const messages = await editor.diagnostics(main, (m) => m.length === 1);
        assert(messages[0].includes("`nope` is not a method on Geometry"));
      },
    );

    await t.step(
      "a file that exists only in the editor completes too",
      async () => {
        const scratch = uri("app/scratch.rb");
        await editor.open(scratch, "def helper\n  Gizmo.\nend\n");
        const items = await editor.complete(scratch, { line: 1, character: 8 });
        assert(labels(items).includes("new"));
        // Unsaved code in the other open buffer is visible from here.
        await editor.change(scratch, [{
          text: "class Widget\n  def wobble\n  end\nend\n",
        }]);
        await editor.change(main, [{
          text: "def tick args\n  w = Widget.new\n  w.\nend\n",
        }]);
        const fromMain = await editor.complete(main, { line: 2, character: 4 });
        assertEquals(fromMain[0].label, "wobble");
      },
    );

    await t.step(
      "every menu row carries an order a client can sort by",
      async () => {
        const items = await editor.complete(main, { line: 2, character: 4 });
        const keys = items.map((i) => i.sortText);
        assert(keys.every((k) => typeof k === "string"));
        assertEquals(new Set(keys).size, keys.length);
        assertEquals(new Set(keys.map((k) => k.length)).size, 1);
      },
    );
  } finally {
    await editor.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("common game code over the wire: rows carry their docs, hover agrees", async () => {
  const { root, uri } = await project();
  const editor = new Editor(root);
  const main = uri("app/main.rb");
  try {
    const init = await editor.start(toFileUrl(root).href);
    // Rows are complete as sent: there is no second request for the docs.
    assertEquals(
      init.capabilities.completionProvider.resolveProvider,
      undefined,
    );
    await editor.open(main, "");

    /** Replaces the buffer with `before` + `after`, the cursor between. */
    const at = async (before: string, after = "") => {
      await editor.change(main, [{ text: before + after }]);
      const lines = before.split("\n");
      return { line: lines.length - 1, character: lines.at(-1)!.length };
    };

    const spin = await at(
      'def tick args\n  @gizmo ||= Gizmo.new\n  puts "a #{@gizmo&.sp',
      'in 1}"\nend\n',
    );
    const row = (await editor.complete(main, spin))[0];
    assertEquals(row.label, "spin");
    assertEquals(row.kind, 2);
    assertEquals(
      row.documentation,
      {
        kind: "markdown",
        value: "Spins the gizmo.\n\n**Parameters**\n" +
          "- `speed` (`Integer`) — turns per tick",
      },
    );
    assertEquals((await editor.at("hover", main, spin)).contents, {
      kind: "markdown",
      value: "**Gizmo#spin** — defined in app/gizmo.rb\n\n---\n\n" +
        row.documentation.value,
    });

    const sprites = await at(
      "def tick args\n  args.outputs.spr",
      "ites << { x: 1 }\nend\n",
    );
    const engineRow = (await editor.complete(main, sprites))[0];
    assertEquals(engineRow.label, "sprites");
    assertEquals(engineRow.documentation.value, "Sprites.");
    const engineHover = await editor.at("hover", main, sprites);
    assert(engineHover.contents.value.startsWith("**args.outputs.sprites**"));
    assert(engineHover.contents.value.endsWith("\n\nSprites."));

    const block = await at(
      "def tick args\n  h = { hp: 1 }\n  h.each do |key, value|\n    va",
      "\n  end\nend\n",
    );
    assertEquals((await editor.complete(main, block))[0].label, "value");
  } finally {
    await editor.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("a typed `:` opens the menu for a key or a constant, not after a label", async () => {
  const { root, uri } = await project();
  const editor = new Editor(root);
  const main = uri("app/main.rb");
  try {
    await editor.start(toFileUrl(root).href);
    await editor.open(main, "");
    const typed = async (line: string) => {
      await editor.change(main, [{
        text: `class Boss; MAX = 1; end; h = { hp: 1 }\n${line}`,
      }]);
      return await editor.request("textDocument/completion", {
        textDocument: { uri: main },
        position: { line: 1, character: line.length },
        context: { triggerKind: 2, triggerCharacter: ":" },
      }) as { label: string }[];
    };
    assertEquals((await typed("h[:")).map((i) => i.label), ["hp"]);
    assertEquals((await typed("Boss::")).map((i) => i.label), ["MAX"]);
    for (const line of ["go(x:", "z = { x:", "z = :", "z = [:", "go [:"]) {
      assertEquals(await typed(line), [], line);
    }
  } finally {
    await editor.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});

Deno.test("a folder that is not a DragonRuby project gets no completions", async () => {
  const root = await Deno.makeTempDir({ prefix: "drenv-lsp-plain-" });
  const editor = new Editor(root);
  try {
    await Deno.writeTextFile(join(root, "script.rb"), "items = []\nitems.\n");
    const init = await editor.start(toFileUrl(root).href);
    assertEquals(init.capabilities, {});
    const file = toFileUrl(join(root, "script.rb")).href;
    await editor.open(file, "items = []\nitems.\n");
    assertEquals(await editor.complete(file, { line: 1, character: 6 }), []);
  } finally {
    await editor.close();
    await Deno.remove(root, { recursive: true }).catch(() => {});
  }
});
