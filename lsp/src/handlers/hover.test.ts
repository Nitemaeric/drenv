import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join, toFileUrl } from "@std/path";

import { Ruby } from "../ruby.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import { EngineIndex } from "../engine.ts";
import type { Ctx } from "./ctx.ts";
import { hover } from "./hover.ts";
import { definition } from "./navigation.ts";
import { completion } from "./completion.ts";
import { signatureHelp } from "./signature.ts";

let ruby: Ruby;
let base: string;
let emptyEngine: EngineIndex;

beforeAll(async () => {
  ruby = await Ruby.init();
  base = await Deno.makeTempDir({ prefix: "drenv-hover-" });
  emptyEngine = await EngineIndex.build(ruby, join(base, "no-engine"));
});

afterAll(async () => {
  await Deno.remove(base, { recursive: true }).catch(() => {});
});

const uri = (name: string) => toFileUrl(join(base, name)).href;

/** A Ctx over one or more in-memory files, with the given engine. */
const ctxOf = (
  files: Record<string, string>,
  engine: EngineIndex = emptyEngine,
): Ctx => {
  const ws = new Workspace(ruby);
  for (const [name, text] of Object.entries(files)) {
    ws.indexFile(uri(name), text);
  }
  const resolver = new Resolver(ws);
  return { ws, resolver, yard: new YardRenderer(resolver), engine };
};

/** Position just inside the first occurrence of `needle` on `line`. */
const at = (text: string, needle: string, line?: number) => {
  const lines = text.split("\n");
  const row = line ?? lines.findIndex((l) => l.includes(needle));
  return { line: row, character: lines[row].indexOf(needle) + 1 };
};

const value = (result: unknown): string =>
  (result as { contents?: { value?: string } })?.contents?.value ?? "";

const FX = [
  "module Fx", // 0
  "  # Coordinates screen shake.", // 1
  "  #", // 2
  "  # @param intensity [Float] how hard to shake", // 3
  "  class Shaker < Base", // 4
  "    # Current shake strength in pixels.", // 5
  "    attr_reader :strength", // 6
  "", // 7
  "    # Builds a shaker.", // 8
  "    #", // 9
  "    # @param intensity [Float] initial strength", // 10
  "    # @return [Shaker] the new shaker", // 11
  "    def initialize intensity", // 12
  "      @strength = intensity", // 13
  "      total = intensity * 2", // 14
  "      [1, 2].each do |item|", // 15
  "        total += item", // 16
  "      end", // 17
  "    end", // 18
  "  end", // 19
  "", // 20
  "  class Fader", // 21
  "    # Builds a fader.", // 22
  "    def initialize", // 23
  "    end", // 24
  "  end", // 25
  "end", // 26
  "", // 27
  "class Base", // 28
  "  # Draws the shared heads-up display.", // 29
  "  def hud", // 30
  "  end", // 31
  "end", // 32
  "", // 33
  "class ZoomScene < Base", // 34
  "  def tick", // 35
  "    hud", // 36
  "  end", // 37
  "end", // 38
  "", // 39
  "class OtherScene", // 40
  "  def hud", // 41
  "  end", // 42
  "end", // 43
].join("\n");

describe("hover — instance/class variable (attr-doc borrowing)", () => {
  it("shows the enclosing class and borrows a same-named attr's doc", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "@strength", 13)));
    assertStringIncludes(
      out,
      "**@strength** — instance variable of `Fx::Shaker`",
    );
    assertStringIncludes(out, "Current shake strength in pixels.");
  });

  it("renders a class variable with its kind label", () => {
    const src = [
      "class Counter", // 0
      "  def bump", // 1
      "    @@count = 1", // 2
      "  end", // 3
      "end", // 4
    ].join("\n");
    const ctx = ctxOf({ "c.rb": src });
    const out = value(hover(ctx, uri("c.rb"), at(src, "@@count", 2)));
    assertStringIncludes(out, "**@@count** — class variable of `Counter`");
  });
});

describe("hover — engine api", () => {
  it("shows engine doc when receiver.word appears on the line", async () => {
    const dir = join(base, "engine", "7.11");
    await ensureDir(join(dir, "docs", "oss", "dragon"));
    await ensureDir(join(dir, "docs", "api"));
    await Deno.writeTextFile(
      join(dir, "docs", "oss", "dragon", "geometry.rb"),
      "module Geometry\n" +
        "  def distance point_one, point_two\n" +
        "  end\n" +
        "end\n",
    );
    await Deno.writeTextFile(
      join(dir, "docs", "api", "geometry.md"),
      "# Geometry\n\n## `distance`\n\nDistance between two points.\n",
    );
    const engine = await EngineIndex.build(ruby, dir);

    const src = "def go\n  Geometry.distance(a, b)\nend\n";
    const ctx = ctxOf({ "g.rb": src }, engine);
    const out = value(hover(ctx, uri("g.rb"), at(src, "distance", 1)));
    assertStringIncludes(out, "**Geometry.distance** — DragonRuby 7.11");
    assertStringIncludes(out, "Distance between two points.");
  });

  it("reads the receiver under the cursor, not the line's text", async () => {
    const dir = join(base, "engine-recv", "7.11");
    await ensureDir(join(dir, "docs", "oss", "dragon"));
    await Deno.writeTextFile(
      join(dir, "docs", "oss", "dragon", "geometry.rb"),
      "module Geometry\n  def distance a, b\n  end\nend\n",
    );
    const engine = await EngineIndex.build(ruby, dir);
    engine.api.set("args.outputs", [
      { label: "labels", doc: "Engine labels." },
      { label: "solids", doc: "Engine solids." },
    ]);
    const src = [
      "def tick args", // 0
      "  labels = []", // 1
      "  args.outputs.labels << labels", // 2
      "  d = e.distance(1) + Geometry.distance(a, b)", // 3
      "  my_outputs.solids", // 4
      "  $gtk.args.outputs.solids", // 5
      "end", // 6
      "# Enemy distance.", // 7
      "def distance(o); end", // 8
      "def my_outputs; end", // 9
    ].join("\n");
    const ctx = ctxOf({ "t.rb": src }, engine);
    const lines = src.split("\n");
    const local = { line: 2, character: lines[2].lastIndexOf("labels") + 1 };
    const userCall = at(src, "distance", 3);
    const geo = { line: 3, character: lines[3].lastIndexOf("distance") + 1 };
    const mine = at(src, "solids", 4);
    const show = (p: { line: number; character: number }) =>
      value(hover(ctx, uri("t.rb"), p));
    const jump = (p: { line: number; character: number }) =>
      definition(ctx, uri("t.rb"), p).map((l) => l.range.start.line);

    // The local `labels`, `e.distance` and `my_outputs.solids` are not
    // engine API; hover names what definition jumps to.
    assertStringIncludes(show(local), "**labels** — local variable");
    assertEquals(jump(local), [1]);
    assert(!show(userCall).includes("DragonRuby"), show(userCall));
    assertStringIncludes(show(userCall), "Enemy distance.");
    assertEquals(jump(userCall), [8]);
    assert(!show(mine).includes("DragonRuby"), show(mine));
    // The real engine calls on the same lines still are.
    assertStringIncludes(show(geo), "**Geometry.distance** — DragonRuby");
    assertStringIncludes(
      show(at(src, "labels", 2)),
      "**args.outputs.labels** — DragonRuby",
    );
    assertStringIncludes(
      show(at(src, "solids", 5)),
      "**args.outputs.solids** — DragonRuby",
    );
  });

  it("shows the project's def for an engine module method the project redefines", async () => {
    const dir = join(base, "engine-override", "7.11");
    await ensureDir(join(dir, "docs", "oss", "dragon"));
    await Deno.writeTextFile(
      join(dir, "docs", "oss", "dragon", "geometry.rb"),
      "module Geometry\n  def self.distance a, b\n  end\n" +
        "  def self.angle_to a, b\n  end\nend\n",
    );
    const engine = await EngineIndex.build(ruby, dir);
    const src = [
      "module Geometry", // 0
      "  # Project distance.", // 1
      "  def self.distance(a, b, c); end", // 2
      "end", // 3
      "def tick args", // 4
      "  Geometry.distance(1, 2, 3)", // 5
      "  Geometry.angle_to(1, 2)", // 6
      "end", // 7
    ].join("\n");
    const ctx = ctxOf({ "o.rb": src }, engine);
    const out = value(hover(ctx, uri("o.rb"), at(src, "distance", 5)));
    assertStringIncludes(out, "**Geometry.distance** — defined in");
    assertStringIncludes(out, "Overrides DragonRuby's `Geometry.distance`.");
    assertStringIncludes(out, "Project distance.");
    assertEquals(
      definition(ctx, uri("o.rb"), at(src, "distance", 5)).map((l) =>
        l.range.start.line
      ),
      [2],
    );
    // A method the project leaves alone keeps the engine doc.
    assertStringIncludes(
      value(hover(ctx, uri("o.rb"), at(src, "angle_to", 6))),
      "**Geometry.angle_to** — DragonRuby 7.11",
    );
  });

  it("hover, completion and signature help agree on every engine receiver spelling", async () => {
    const engine = await EngineIndex.build(ruby, join(base, "no-engine-2"));
    engine.api.set("args", [{ label: "outputs", doc: "Engine outputs." }]);
    engine.api.set("args.outputs", [{ label: "solids", doc: "Solids." }]);
    engine.api.set("args.inputs.keyboard", [{ label: "left", doc: "Left." }]);
    engine.api.set("args.gtk", [{
      label: "notify",
      doc: "Notify.",
      signature: "notify(msg)",
      params: [{ label: "msg", name: "msg", kind: "required" }],
    }]);
    // `«x»` marks a cursor; the marker is removed from the text.
    const marked = (raw: string) => {
      const marks: Record<string, { line: number; character: number }> = {};
      const lines = raw.split("\n").map((line, row) =>
        line.replace(/«(\w+)»/g, (_m, name: string, col: number) => {
          const before = line.slice(0, col).replace(/«\w+»/g, "");
          marks[name] = { line: row, character: before.length };
          return "";
        })
      );
      return { text: lines.join("\n"), marks };
    };
    const { text, marks } = marked([
      "class Scene", // a superclass that has the readers
      "  attr_gtk",
      "end",
      "class Game < Scene",
      "  def tick",
      "    $args.outputs.«a»solids",
      "    @args.outputs.«b»solids",
      "    $gtk.«c»notify",
      "    self.args.outputs.«d»solids",
      "    outputs.«e»solids",
      "    self.outputs.«f»solids",
      "    keyboard.«g»left",
      "    $gtk.args.outputs.«h»solids",
      "    gtk.«sig»notify(1)",
      "    $args.outputs.«ca»",
      "    x = 1",
      "    outputs.«ce»",
      "    x = 1",
      "  end",
      "  def self.build",
      "    outputs.«n1»solids", // the class has no `outputs`
      "  end",
      "  def alias_local",
      "    outputs = $args.outputs",
      "    outputs.«i»solids", // a local holding `$args.outputs`
      "    outputs.«cn2»",
      "    x = 1",
      "  end",
      "end",
      "class Plain",
      "  def tick",
      "    outputs.«n3»solids", // no attr_gtk here
      "    my_outputs.«n4»solids",
      "  end",
      "end",
      "class Mixed",
      "  include AttrGTK",
      "  def tick",
      "    inputs.keyboard.«m»left",
      "  end",
      "end",
      "",
    ].join("\n"));
    const ctx = ctxOf({ "g.rb": text }, engine);
    const show = (k: string) =>
      value(hover(ctx, uri("g.rb"), marks[k])).split("\n")[0];
    // The receiver's own members; every object's Kernel methods follow them.
    const offers = (k: string) =>
      (completion(ctx, uri("g.rb"), marks[k]) as {
        label: string;
        detail?: string;
      }[]).filter((i) => i.detail !== "Kernel").map((i) => i.label);

    for (const k of ["a", "b", "d", "e", "f", "h", "i"]) {
      assertEquals(show(k), "**args.outputs.solids** — DragonRuby unknown", k);
    }
    assertEquals(show("c"), "**args.gtk.notify** — DragonRuby unknown");
    assertEquals(
      show("g"),
      "**args.inputs.keyboard.left** — DragonRuby unknown",
    );
    assertEquals(
      show("m"),
      "**args.inputs.keyboard.left** — DragonRuby unknown",
    );
    for (const k of ["n1", "n3", "n4"]) {
      assert(!show(k).includes("DragonRuby"), `${k}: ${show(k)}`);
    }
    assertEquals(offers("ca"), ["solids"]);
    assertEquals(offers("ce"), ["solids"]);
    assertEquals(offers("cn2"), ["solids"]);
    const sig = signatureHelp(ctx, uri("g.rb"), {
      line: marks.sig.line,
      character: marks.sig.character + "notify(".length,
    }) as { signatures: { label: string }[] } | null;
    assertEquals(sig?.signatures[0].label, "gtk.notify(msg)");
  });
});

describe("hover — receiver-typed method (one hop)", () => {
  it("borrows engine docs for a core method on a literal receiver", async () => {
    const dir = join(base, "engine-array", "7.11");
    await ensureDir(join(dir, "docs", "oss", "dragon"));
    await ensureDir(join(dir, "docs", "api"));
    await Deno.writeTextFile(
      join(dir, "docs", "api", "array.md"),
      "# Array\n\n## `map_2d`\n\nMaps over a two-dimensional grid.\n",
    );
    const engine = await EngineIndex.build(ruby, dir);

    const src = "def go\n  [1, 2].map_2d\nend\n";
    const ctx = ctxOf({ "m.rb": src }, engine);
    const out = value(hover(ctx, uri("m.rb"), at(src, "map_2d", 1)));
    assertStringIncludes(out, "**Array#map_2d** — DragonRuby 7.11");
    assertStringIncludes(out, "Maps over a two-dimensional grid.");
  });

  it("resolves a method against an ivar's `Klass.new` type", () => {
    const src = [
      "class Animation", // 0
      "  # Starts playback.", // 1
      "  def play", // 2
      "  end", // 3
      "end", // 4
      "class Sprite", // 5
      "  def setup", // 6
      "    @anim = Animation.new", // 7
      "  end", // 8
      "  def update", // 9
      "    @anim.play", // 10
      "  end", // 11
      "end", // 12
    ].join("\n");
    const ctx = ctxOf({ "s.rb": src });
    const out = value(hover(ctx, uri("s.rb"), at(src, "play", 10)));
    assertStringIncludes(out, "**Animation#play** — defined in");
    assertStringIncludes(out, "Starts playback.");
  });

  it("pins @anim.play to the instance method when a class method shares the name", () => {
    const src = [
      "class Animation",
      "  # Starts playback.",
      "  def play",
      "  end",
      "  # Class play.",
      "  def self.play",
      "  end",
      "end",
      "class Sprite",
      "  def update",
      "    @anim = Animation.new",
      "    @anim.play",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "both.rb": src });
    const line = src.split("\n").findIndex((l) => l.includes("@anim.play"));
    const out = value(hover(ctx, uri("both.rb"), at(src, "play", line)));
    assertStringIncludes(out, "**Animation#play** — defined in");
    assertStringIncludes(out, "Starts playback.");
    assert(!out.includes("Class play."));
  });

  it("reads Kid.walk through extend, not the instance-side include", () => {
    // Ruby: Kid.walk is Walk#walk (extend); Kid.new.walk is Talk#walk.
    const src = [
      "module Walk",
      "  # Walks.",
      "  def walk; end",
      "end",
      "module Talk",
      "  # Talks.",
      "  def walk; end",
      "end",
      "class Kid",
      "  include Talk",
      "  extend Walk",
      "end",
      "Kid.walk",
      "Kid.new.walk",
      "",
    ].join("\n");
    const ctx = ctxOf({ "kid.rb": src });
    const cls = value(hover(ctx, uri("kid.rb"), at(src, "walk", 12)));
    assertStringIncludes(cls, "**Walk#walk**");
    assertStringIncludes(cls, "Walks.");
    const inst = value(hover(ctx, uri("kid.rb"), at(src, "walk", 13)));
    assertStringIncludes(inst, "**Talk#walk**");
  });

  it("keeps a module's own singleton methods off a class that mixes it in", () => {
    // Ruby: `extend Walk` gives Kid Walk's instance methods (Kid.walk), not
    // Walk.helper; `include Walk` does not give Kid.new.helper. A
    // superclass's singleton methods are inherited (Kid.create).
    const src = [
      "module Walk", // 0
      "  def self.helper(a); end", // 1
      "  def walk; end", // 2
      "  def self.other; helper(1); end", // 3
      "end", // 4
      "class Base", // 5
      "  def self.create; end", // 6
      "end", // 7
      "class Kid < Base", // 8
      "  extend Walk", // 9
      "  include Walk", // 10
      "  def run; helper(1); end", // 11
      "end", // 12
      "Kid.helper(1)", // 13
      "Kid.new.helper(1)", // 14
      "Walk.helper(1)", // 15
      "Kid.create", // 16
      "Kid.walk", // 17
      "",
    ].join("\n");
    const ctx = ctxOf({ "kid.rb": src });
    const show = (line: number, needle: string) =>
      value(hover(ctx, uri("kid.rb"), at(src, needle, line)));
    const jump = (line: number, needle: string) =>
      definition(ctx, uri("kid.rb"), at(src, needle, line)).map((l) =>
        l.range.start.line
      );
    for (const line of [11, 13, 14]) {
      assertEquals(show(line, "helper"), "", `hover line ${line}`);
      assertEquals(jump(line, "helper"), [], `definition line ${line}`);
    }
    assertStringIncludes(show(15, "helper"), "**Walk.helper**");
    assertEquals(jump(15, "helper"), [1]);
    assertStringIncludes(show(3, "helper"), "**Walk.helper**");
    assertEquals(jump(3, "helper"), [1]);
    assertStringIncludes(show(16, "create"), "**Base.create**");
    assertEquals(jump(16, "create"), [6]);
    assertStringIncludes(show(17, "walk"), "**Walk#walk**");
    assertEquals(jump(17, "walk"), [2]);
  });

  it("pins Animation.play to the class method when both defs exist", () => {
    const src = [
      "class Animation",
      "  # Starts playback.",
      "  def play",
      "  end",
      "  # Class play.",
      "  def self.play",
      "  end",
      "end",
      "Animation.play",
      "",
    ].join("\n");
    const ctx = ctxOf({ "const.rb": src });
    const line = src.split("\n").findIndex((l) => l.includes("Animation.play"));
    const out = value(hover(ctx, uri("const.rb"), at(src, "play", line)));
    assertStringIncludes(out, "**Animation.play** — defined in");
    assertStringIncludes(out, "Class play.");
    assert(!out.includes("Starts playback."));
  });

  it("dispatches through a unique method's @return (camera.ui.view)", () => {
    const src = [
      "class UI", // 0
      "  # Renders the active view.", // 1
      "  def view", // 2
      "  end", // 3
      "end", // 4
      "class Camera", // 5
      "  # @return [UI] the ui manager", // 6
      "  def ui", // 7
      "  end", // 8
      "  def tick", // 9
      "    ui.view", // 10
      "  end", // 11
      "end", // 12
    ].join("\n");
    const ctx = ctxOf({ "u.rb": src });
    const out = value(hover(ctx, uri("u.rb"), at(src, "view", 10)));
    assertStringIncludes(out, "**UI#view** — defined in");
    assertStringIncludes(out, "Renders the active view.");
  });
});

describe("hover — locals", () => {
  it("resolves a parameter with its @param type and description", () => {
    const ctx = ctxOf({ "a.rb": FX });
    // The `intensity` usage on the RHS of the assignment.
    const pos = at(FX, "intensity", 13);
    const out = value(hover(ctx, uri("a.rb"), pos));
    assertStringIncludes(out, "parameter of `Fx::Shaker#initialize`");
    assertStringIncludes(out, "(`Float`) initial strength");
    assert(!out.includes("definitions"));
  });

  it("links a @param type that resolves to a workspace constant", () => {
    const src = [
      "class Widget", // 0
      "end", // 1
      "# @param thing [Widget] the widget", // 2
      "def use thing", // 3
      "  thing", // 4
      "end", // 5
    ].join("\n");
    const ctx = ctxOf({ "w.rb": src });
    const out = value(hover(ctx, uri("w.rb"), at(src, "thing", 4)));
    assertStringIncludes(out, "parameter of `use`");
    assertStringIncludes(out, "([`Widget`](");
  });

  it("shows a type-first @param, including nested brackets", () => {
    const src = [
      "class Widget",
      "end",
      "# @param [Widget] item the widget",
      "def take(item)",
      "  item",
      "end",
      "# @param items [Array<[String, Integer]>] the items",
      "def use(items)",
      "  items",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "p.rb": src });
    const first = value(hover(ctx, uri("p.rb"), at(src, "item", 4)));
    assertStringIncludes(first, "parameter of `take`");
    assertStringIncludes(first, "Widget");
    assertStringIncludes(first, "the widget");
    const nested = value(hover(ctx, uri("p.rb"), at(src, "items", 8)));
    assertStringIncludes(nested, "Array<[String, Integer]>");
    assertStringIncludes(nested, "the items");
  });

  it("links a leading :: in an @return", () => {
    const src = [
      "class Widget",
      "end",
      "class Hud",
      "  # @return [::Widget] the panel",
      "  def panel",
      "  end",
      "end",
      "def tick",
      "  hud = Hud.new",
      "  hud.panel",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "abs.rb": src });
    const out = value(hover(ctx, uri("abs.rb"), at(src, "panel", 9)));
    assertStringIncludes(out, "#L");
  });

  it("shows a block parameter plainly (no @param doc)", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "item", 16)));
    assertStringIncludes(
      out,
      "**item** — block parameter of `Fx::Shaker#initialize`",
    );
    assert(!out.includes("---"));
  });

  it("shows a local variable plainly", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "total", 16)));
    assertStringIncludes(
      out,
      "**total** — local variable of `Fx::Shaker#initialize`",
    );
  });
});

describe("hover — def-site pinning", () => {
  it("pins a same-named def to its own container and doc", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "initialize", 12)));
    assertStringIncludes(out, "**Fx::Shaker#initialize**");
    assertStringIncludes(out, "Builds a shaker.");
    assert(!out.includes("Builds a fader"));
  });

  it("renders a class def block that attaches to the enclosing module", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "Shaker", 4)));
    assertStringIncludes(out, "**Fx::Shaker**");
    assertStringIncludes(out, "Coordinates screen shake.");
    assertStringIncludes(out, "`intensity` (`Float`)");
  });
});

describe("hover — context candidates for a bare call", () => {
  it("resolves via the enclosing class + superclass chain", () => {
    const ctx = ctxOf({ "a.rb": FX });
    const out = value(hover(ctx, uri("a.rb"), at(FX, "hud", 36)));
    assertStringIncludes(out, "**Base#hud**");
    assertStringIncludes(out, "Draws the shared");
    assert(!out.includes("definitions"));
  });
});

describe("hover — reopened-namespace collapse", () => {
  it("collapses one qualified name across files (3-file cap, one doc)", () => {
    const def = (doc: string) =>
      `class Widget\n${doc}  def refresh\n  end\nend\n`;
    const files: Record<string, string> = {
      "r1.rb": def("  # Refreshes the widget.\n"),
      "r2.rb": def(""),
      "r3.rb": def(""),
      "r4.rb": def(""),
      "call.rb": "widget.refresh\n",
    };
    const ctx = ctxOf(files);
    const out = value(hover(ctx, uri("call.rb"), { line: 0, character: 7 }));
    assertStringIncludes(out, "**Widget#refresh** — defined in");
    // Four files, capped at three with a "+1 more" suffix.
    assertStringIncludes(out, "(+1 more)");
    // The single documented copy supplies the doc even though it lives in r1.
    assertStringIncludes(out, "Refreshes the widget.");
  });
});

describe("hover — ambiguous candidate list", () => {
  it("lists up to five candidates and counts the rest", () => {
    const files: Record<string, string> = {};
    for (const cls of ["A", "B", "C", "D", "E", "F"]) {
      files[`${cls}.rb`] = `class ${cls}\n  def ping\n  end\nend\n`;
    }
    files["call.rb"] = "thing.ping\n";
    const ctx = ctxOf(files);
    const out = value(hover(ctx, uri("call.rb"), { line: 0, character: 7 }));
    assertStringIncludes(out, "**ping** — 6 definitions");
    assertEquals((out.match(/^- `/gm) ?? []).length, 5);
    assertStringIncludes(out, "…and 1 more");
  });
});

describe("hover — bare constant lexical lookup", () => {
  const LIB =
    "module Conjuration\n  module UI\n    # Flexbox layout.\n    class Layout\n    end\n  end\nend\n";

  it("does not resolve to an unrelated namespace sharing the name", () => {
    const main = "module Main\n  def boot\n    Layout\n  end\nend\n";
    const ctx = ctxOf({ "lib.rb": LIB, "main.rb": main });
    // `Layout` inside Main sees Main::Layout / ::Layout, never Conjuration's.
    assertEquals(hover(ctx, uri("main.rb"), at(main, "Layout", 2)), null);
  });

  it("resolves to a lexically-visible constant", () => {
    const main =
      "module Main\n  # A grid.\n  class Layout\n  end\n  def boot\n    Layout\n  end\nend\n";
    const ctx = ctxOf({ "lib.rb": LIB, "main.rb": main });
    const out = value(hover(ctx, uri("main.rb"), at(main, "Layout", 5)));
    assertStringIncludes(out, "**Main::Layout**");
    assertStringIncludes(out, "A grid.");
  });

  it("reads compact class Game::Enemy as one scope, like Ruby", () => {
    const src = [
      "module Game", // 0
      "  class Player", // 1
      "  end", // 2
      "end", // 3
      "# Top-level player.", // 4
      "class Player", // 5
      "end", // 6
      "class Game::Enemy", // 7
      "  def more", // 8
      "    Player.new", // 9
      "  end", // 10
      "end", // 11
      "module Game", // 12
      "  class Enemy", // 13
      "    def less", // 14
      "      Player.new", // 15
      "    end", // 16
      "  end", // 17
      "end", // 18
    ].join("\n");
    const ctx = ctxOf({ "a.rb": src });
    // `ruby` prints ::Player for the compact form, Game::Player for blocks.
    const compact = value(hover(ctx, uri("a.rb"), at(src, "Player", 9)));
    assertStringIncludes(compact, "**Player**");
    assertStringIncludes(compact, "Top-level player.");
    const block = value(hover(ctx, uri("a.rb"), at(src, "Player", 15)));
    assertStringIncludes(block, "**Game::Player**");
  });

  it("pins Host in Game::Host to Game::Host, not the enclosing Other::Host", () => {
    const src = [
      "module Game",
      "  class Host",
      "    class Player",
      "    end",
      "  end",
      "end",
      "module Other",
      "  class Host",
      "  end",
      "  def tick",
      "    Game::Host",
      "    (Game)::Host",
      "    Game::(Host)::Player",
      "  end",
      "end",
      "class Player",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "a.rb": src });
    const line = src.split("\n").findIndex((l) => l.includes("Game::Host"));
    const out = value(hover(ctx, uri("a.rb"), at(src, "Host", line)));
    assertStringIncludes(out, "**Game::Host**");
    assertEquals(out.includes("Other::Host"), false);

    const paren = src.split("\n").findIndex((l) => l.includes("(Game)::Host"));
    const parenOut = value(hover(ctx, uri("a.rb"), at(src, "Host", paren)));
    assertStringIncludes(parenOut, "**Game::Host**");

    const call = src.split("\n").findIndex((l) =>
      l.includes("Game::(Host)::Player")
    );
    assertEquals(hover(ctx, uri("a.rb"), at(src, "Player", call)), null);
  });
});

describe("hover — inherited comment", () => {
  const SRC = [
    "class Elder",
    "  # Elder draws.",
    "  # @param scale [Float] zoom",
    "  def draw",
    "  end",
    "end",
    "class Mid < Elder",
    "  # Mid draws.",
    "  def draw",
    "  end",
    "end",
    "class Young < Mid",
    "  def draw",
    "  end",
    "end",
    "class Kid < Elder",
    "  # Kid draws.",
    "  def draw",
    "  end",
    "end",
    "def boot",
    "  young = Young.new",
    "  young.draw",
    "end",
    "",
  ].join("\n");

  it("shows the nearest ancestor comment and keeps the child's own comment", () => {
    const ctx = ctxOf({ "h.rb": SRC });
    const youngLine = SRC.split("\n").findIndex((l, i) =>
      SRC.split("\n")[i - 1] === "class Young < Mid" && l.includes("def draw")
    );
    const young = value(hover(ctx, uri("h.rb"), at(SRC, "draw", youngLine)));
    assertStringIncludes(young, "**Young#draw**");
    assertStringIncludes(young, "Mid draws.");
    assert(!young.includes("Elder draws"));
    const kidLine = SRC.split("\n").findIndex((l) => l.includes("Kid draws"));
    const kidDef = SRC.split("\n").findIndex((l, i) =>
      i > kidLine && l.includes("def draw")
    );
    const kid = value(hover(ctx, uri("h.rb"), at(SRC, "draw", kidDef)));
    assertStringIncludes(kid, "**Kid#draw**");
    assertStringIncludes(kid, "Kid draws.");
    assert(!kid.includes("Elder draws"));
    const callLine = SRC.split("\n").findIndex((l) => l.includes("young.draw"));
    const call = value(hover(ctx, uri("h.rb"), at(SRC, "draw", callLine)));
    assertStringIncludes(call, "**Young#draw**");
    assertStringIncludes(call, "Mid draws.");
    const stored = ctx.ws.defs.get("draw")!.find((d) =>
      d.container === "Young"
    );
    assertEquals(stored?.doc, undefined);
    assertEquals(stored?.tags, undefined);
  });

  it("skips a same-class attr comment and shows the ancestor", () => {
    const src = [
      "class Elder",
      "  # Elder draws the scene.",
      "  def draw",
      "  end",
      "end",
      "class Scene < Elder",
      "  # Attr reader draw.",
      "  attr_reader :draw",
      "  def draw",
      "  end",
      "  def boot",
      "    draw",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "scene.rb": src });
    const defLine = src.split("\n").findIndex((line, index) =>
      src.split("\n")[index - 1]?.includes("attr_reader") &&
      line.includes("def draw")
    );
    const onDef = value(hover(ctx, uri("scene.rb"), at(src, "draw", defLine)));
    assertStringIncludes(onDef, "Elder draws the scene.");
    assert(!onDef.includes("Attr reader draw."));
    const callLine = src.split("\n").findIndex((line) =>
      line.includes("draw") && line.includes("boot") === false &&
      line.trim() === "draw"
    );
    const onCall = value(
      hover(ctx, uri("scene.rb"), at(src, "draw", callLine)),
    );
    assertStringIncludes(onCall, "Elder draws the scene.");
    assert(!onCall.includes("Attr reader draw."));
  });
});

describe("hover — misses", () => {
  it("returns null on whitespace", () => {
    const ctx = ctxOf({ "a.rb": FX });
    assertEquals(hover(ctx, uri("a.rb"), { line: 7, character: 0 }), null);
  });

  it("returns null for an unknown identifier", () => {
    const ctx = ctxOf({ "a.rb": "def go\n  nowhere\nend\n" });
    assertEquals(
      hover(ctx, uri("a.rb"), at("def go\n  nowhere\nend\n", "nowhere", 1)),
      null,
    );
  });
});

describe("hover — buffers that are not files", () => {
  it("names a def in an untitled:, git: or other-scheme buffer", () => {
    const src = [
      "class Scratch", // 0
      "  def m; end", // 1
      "end", // 2
      "Scratch.new.m", // 3
      "Scratch.new", // 4
    ].join("\n");
    for (
      const [doc, where] of [
        ["untitled:Untitled-1", "Untitled-1"],
        ["git:/proj/mygame/app/main.rb?ref=HEAD", "app/main.rb"],
        ["zed://scratch/1.rb", "1.rb"],
      ]
    ) {
      const ws = new Workspace(ruby);
      ws.indexFile(doc, src);
      const resolver = new Resolver(ws);
      const ctx = {
        ws,
        resolver,
        yard: new YardRenderer(resolver),
        engine: emptyEngine,
      };
      const lines = src.split("\n");
      assertEquals(
        value(hover(ctx, doc, { line: 3, character: lines[3].length - 1 })),
        `**Scratch#m** — defined in ${where}`,
      );
      assertEquals(
        value(hover(ctx, doc, at(src, "Scratch", 4))),
        `**Scratch** — defined in ${where}`,
      );
    }
  });
});

describe("hover — Windows paths", () => {
  // `fromFileUrl` returns backslashes on Windows. An encoded `\\` makes it
  // return them on every platform.
  it("shows the last two segments of a backslash path, joined with /", () => {
    const src = "class Gizmo\n  def spin; end\nend\nGizmo.new.spin\n";
    const doc = "file:///C:/game%5Cmygame%5Capp%5Cgizmo.rb";
    const ws = new Workspace(ruby);
    ws.indexFile(doc, src);
    const resolver = new Resolver(ws);
    const ctx = {
      ws,
      resolver,
      yard: new YardRenderer(resolver),
      engine: emptyEngine,
    };
    assertEquals(
      value(hover(ctx, doc, at(src, "spin", 3))),
      "**Gizmo#spin** — defined in app/gizmo.rb",
    );
  });
});
