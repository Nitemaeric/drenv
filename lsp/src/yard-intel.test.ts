import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import { Ruby } from "./ruby.ts";
import { Workspace } from "./workspace.ts";
import { Resolver } from "./resolve.ts";
import { YardRenderer } from "./yard.ts";
import { EngineIndex } from "./engine.ts";
import type { Ctx } from "./handlers/ctx.ts";
import { completion } from "./handlers/completion.ts";
import { signatureHelp } from "./handlers/signature.ts";
import { hover } from "./handlers/hover.ts";
import { definition } from "./handlers/navigation.ts";
import { diagnostics } from "./handlers/diagnostics.ts";

let ruby: Ruby;
let engine: EngineIndex;
let root: string;

beforeAll(async () => {
  ruby = await Ruby.init();
  root = await Deno.makeTempDir({ prefix: "drenv-yard-intel-" });
  engine = await EngineIndex.build(ruby, root);
});

afterAll(async () => {
  await Deno.remove(root, { recursive: true });
});

const load = (...files: { name: string; text: string }[]): {
  ctx: Ctx;
  uri: (name: string) => string;
} => {
  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const ctx: Ctx = { ws, resolver, yard: new YardRenderer(resolver), engine };
  const uri = (name: string) => `file:///yard/${name}`;
  for (const file of files) ctx.ws.indexFile(uri(file.name), file.text);
  return { ctx, uri };
};

const lineOf = (src: string, exact: string): number => {
  const line = src.split("\n").findIndex((l) => l.trim() === exact);
  if (line < 0) throw new Error(`missing line: ${exact}`);
  return line;
};

const labelsAt = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  recv: string,
): string[] => {
  const lines = src.split("\n");
  const line = lineOf(src, exact);
  const at = lines[line].indexOf(`${recv}.`);
  if (at < 0) throw new Error(`missing ${recv}. on ${exact}`);
  return completion(ctx, uri, {
    line,
    character: at + recv.length + 1,
  })
    // The receiver's own methods. What every object, class or module answers
    // in mruby follows them; completion.test.ts covers those.
    .filter((item) =>
      !["Kernel", "Class", "Module"].includes(
        (item as { detail?: string }).detail ?? "",
      )
    )
    .map((item) => (item as { label: string }).label).sort();
};

const atToken = (src: string, exact: string, token: string) => {
  const lines = src.split("\n");
  const line = lineOf(src, exact);
  const start = lines[line].indexOf(token);
  if (start < 0) throw new Error(`missing ${token} on ${exact}`);
  return { line, character: start + 1 };
};

type Sig = {
  signatures: { label: string; parameters: { label: string }[] }[];
  activeSignature: number;
  activeParameter: number;
};

const sigAt = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  token: string,
): Sig | null => {
  const lines = src.split("\n");
  const line = lineOf(src, exact);
  const start = lines[line].indexOf(token);
  const character = token === "(" ? start + 1 : start;
  return signatureHelp(ctx, uri, { line, character }) as Sig | null;
};

const expectSig = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  token: string,
  label: string,
  active: number,
  params?: string[],
) => {
  const sig = sigAt(ctx, uri, src, exact, token);
  assert(sig, exact);
  assertEquals(sig.signatures.length, 1, exact);
  assertEquals(sig.activeSignature, 0, exact);
  assertEquals(sig.signatures[0].label, label, exact);
  assertEquals(sig.activeParameter, active, exact);
  if (params) {
    assertEquals(
      sig.signatures[0].parameters.map((p) => p.label),
      params,
      exact,
    );
  }
};

const expectQuiet = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  token: string,
) => {
  assertEquals(sigAt(ctx, uri, src, exact, token), null, exact);
};

const hoverText = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  token: string,
): string => {
  const result = hover(ctx, uri, atToken(src, exact, token)) as {
    contents?: { value?: string };
  } | null;
  return result?.contents?.value ?? "";
};

const defined = (
  ctx: Ctx,
  uri: string,
  src: string,
  exact: string,
  token: string,
): { slice: string; line: string } => {
  const locs = definition(ctx, uri, atToken(src, exact, token));
  assertEquals(locs.length, 1, exact);
  const loc = locs[0];
  const text = ctx.ws.fileText(loc.uri) ?? "";
  const line = text.split("\n")[loc.range.start.line] ?? "";
  return {
    slice: line.slice(loc.range.start.character, loc.range.end.character),
    line: line.trim(),
  };
};

describe("YARD tags as types", () => {
  it("types a parameter until it is assigned", () => {
    const src = [
      "class Base",
      "  def shared",
      "  end",
      "  def self.base_spawn",
      "  end",
      "end",
      "class Animation < Base",
      "  def play",
      "  end",
      "  def stop",
      "  end",
      "  def self.load",
      "  end",
      "end",
      "class Scene",
      "  # @param [Animation] anim the clip",
      "  def use(anim)",
      "    anim.play",
      "    anim.nope",
      "    anim = something_untyped",
      "    anim.stop",
      "  end",
      "  # @param clip [Animation] name-first still types",
      "  def use_named(clip)",
      "    clip.play",
      "  end",
      "  # @param [Animation] anim the clip",
      "  def use_block(anim)",
      "    anim.each do",
      "      anim.before",
      "      anim = something_untyped",
      "      anim.after",
      "    end",
      "  end",
      "  def bare(x)",
      "  end",
      "end",
      "def tick",
      "  scene = Scene.new",
      "  scene.use(nil)",
      "  scene.use_named(nil)",
      "  scene.bare(1)",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "param.rb", text: src });
    const u = uri("param.rb");
    const anim = ["play", "shared", "stop"];
    assertEquals(labelsAt(ctx, u, src, "anim.play", "anim"), anim);
    assertEquals(labelsAt(ctx, u, src, "anim.stop", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "clip.play", "clip"), anim);
    // The block may run twice, and then finds what it assigned.
    assertEquals(labelsAt(ctx, u, src, "anim.before", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "anim.after", "anim"), []);
    expectSig(
      ctx,
      u,
      src,
      "scene.use(nil)",
      "nil",
      "scene.use(anim: Animation)",
      0,
      ["anim: Animation"],
    );
    expectSig(
      ctx,
      u,
      src,
      "scene.use_named(nil)",
      "nil",
      "scene.use_named(clip: Animation)",
      0,
      ["clip: Animation"],
    );
    expectSig(ctx, u, src, "scene.bare(1)", "1", "scene.bare(x)", 0, ["x"]);
    const md = hoverText(ctx, u, src, "def use(anim)", "use");
    assert(
      md.includes("`anim` (`Animation`)") ||
        md.includes("`anim` ([`Animation`]"),
      md,
    );
    assertStringIncludes(md, "the clip");
    assertEquals(md.includes("`[Animation]`"), false);
    const msgs = diagnostics(ctx, u).map((d) =>
      (d as { message: string }).message
    );
    assertEquals(msgs.filter((m) => /nope|YARD|yard/.test(m)), []);
  });

  it("binds @type to the next assignment only", () => {
    const src = [
      "class Animation",
      "  def play",
      "  end",
      "end",
      "def tick",
      "  # @type [Animation]",
      "  hero = something_untyped",
      "  hero.play",
      "  hero = something_untyped",
      "  hero.nope",
      "  # @type [Animation]",
      "  log = 1",
      "  log.play",
      "  other = something_untyped",
      "  other.nope",
      "  # @type [Animation]",
      "",
      "  spaced = something_untyped",
      "  spaced.nope",
      "  # @type [Animation] hero",
      "  named = something_untyped",
      "  named.nope",
      "  # @type [Animation] hero",
      "  hero = something_untyped",
      "  hero.again",
      "  # @type [Animation]",
      "  # still this comment",
      "  kept = something_untyped",
      "  kept.play",
      "end",
      "class Sprite",
      "  def tick",
      "    # @type [Animation]",
      "    @hero = something_untyped",
      "    @hero.play",
      "    # @type [Animation]",
      "    @@hero = something_untyped",
      "    @@hero.play",
      "  end",
      "  def later",
      "    @hero = something_untyped",
      "    @hero.nope",
      "    @@hero = something_untyped",
      "    @@hero.nope",
      "  end",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "type.rb", text: src });
    const u = uri("type.rb");
    const play = ["play"];
    assertEquals(labelsAt(ctx, u, src, "hero.play", "hero"), play);
    assertEquals(labelsAt(ctx, u, src, "hero.nope", "hero"), []);
    assertEquals(labelsAt(ctx, u, src, "log.play", "log"), play);
    assertEquals(labelsAt(ctx, u, src, "other.nope", "other"), []);
    assertEquals(labelsAt(ctx, u, src, "spaced.nope", "spaced"), []);
    assertEquals(labelsAt(ctx, u, src, "named.nope", "named"), []);
    assertEquals(labelsAt(ctx, u, src, "hero.again", "hero"), play);
    assertEquals(labelsAt(ctx, u, src, "kept.play", "kept"), play);
    assertEquals(labelsAt(ctx, u, src, "@hero.play", "@hero"), play);
    assertEquals(labelsAt(ctx, u, src, "@@hero.play", "@@hero"), play);
    assertEquals(labelsAt(ctx, u, src, "@hero.nope", "@hero"), []);
    assertEquals(labelsAt(ctx, u, src, "@@hero.nope", "@@hero"), []);
  });

  it("types operator assignment, mass assignment, parens, and block shadows", () => {
    const src = [
      "class Animation",
      "  def play",
      "  end",
      "end",
      "class Sidebar",
      "  def slide",
      "  end",
      "end",
      "class Scene",
      "  # @param [Animation] anim",
      "  def plus(anim)",
      "    anim += 1",
      "    anim.after_plus",
      "  end",
      "  # @param [Animation] anim",
      "  def mass(anim)",
      "    anim.before_mass",
      "    anim, other = 1, 2",
      "    anim.after_mass",
      "  end",
      "  # @param [Animation] anim",
      "  def shadow(anim)",
      "    anim.each do |anim|",
      "      anim.inside",
      "    end",
      "    anim.after_block",
      "  end",
      "  # @param [Animation] anim",
      "  def leaks(anim)",
      "    anim.each do",
      "      anim.before_leak",
      "      anim = something_untyped",
      "      anim.after_leak",
      "    end",
      "    anim.later",
      "  end",
      "  def paren",
      "    anim = Animation.new",
      "    (anim).play",
      "    x = (Animation.new)",
      "    x.play_rhs",
      "    y = ([])",
      "    y.each_y",
      "  end",
      "  def ops",
      "    # @type [Animation]",
      "    hero ||= something_untyped",
      "    hero.play_op",
      "    @bag ||= []",
      "    @bag.each_bag",
      "    # @type [Animation] x",
      "    x, y = something_untyped",
      "    x.named_x",
      "    y.named_y",
      "    # @type [Animation]",
      "    a, b = something_untyped",
      "    a.unnamed_a",
      "  end",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "assign-shapes.rb", text: src });
    const u = uri("assign-shapes.rb");
    const play = ["play"];
    const plus = labelsAt(ctx, u, src, "anim.after_plus", "anim");
    assert(plus.includes("times"), plus.join(","));
    assert(!plus.includes("play"));
    assertEquals(labelsAt(ctx, u, src, "anim.before_mass", "anim"), play);
    assertEquals(labelsAt(ctx, u, src, "anim.after_mass", "anim"), plus);
    assertEquals(labelsAt(ctx, u, src, "anim.inside", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "anim.after_block", "anim"), play);
    // The block may run twice, and then finds what it assigned.
    assertEquals(labelsAt(ctx, u, src, "anim.before_leak", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "anim.after_leak", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "anim.later", "anim"), []);
    assertEquals(labelsAt(ctx, u, src, "(anim).play", "(anim)"), play);
    assertEquals(labelsAt(ctx, u, src, "x.play_rhs", "x"), play);
    assert(labelsAt(ctx, u, src, "y.each_y", "y").includes("each"));
    assertEquals(labelsAt(ctx, u, src, "hero.play_op", "hero"), play);
    assert(labelsAt(ctx, u, src, "@bag.each_bag", "@bag").includes("each"));
    assertEquals(labelsAt(ctx, u, src, "x.named_x", "x"), play);
    assertEquals(labelsAt(ctx, u, src, "y.named_y", "y"), []);
    assertEquals(labelsAt(ctx, u, src, "a.unnamed_a", "a"), []);
  });

  it("applies @return one hop, not two", () => {
    const src = [
      "class Sidebar",
      "  def slide",
      "  end",
      "end",
      "class Hud",
      "  # @return [Sidebar]",
      "  def draw",
      "  end",
      "end",
      "class Camera",
      "  # @return [Hud]",
      "  def ui",
      "  end",
      "end",
      "def tick",
      "  camera = Camera.new",
      "  camera.ui.draw",
      "  camera.ui.draw.slide",
      "  (camera.ui).draw.slide",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "return.rb", text: src });
    const u = uri("return.rb");
    assertEquals(
      labelsAt(ctx, u, src, "camera.ui.draw", "camera.ui"),
      ["draw"],
    );
    assertEquals(
      labelsAt(ctx, u, src, "camera.ui.draw.slide", "camera.ui.draw"),
      [],
    );
    assertEquals(
      labelsAt(ctx, u, src, "(camera.ui).draw.slide", "(camera.ui).draw"),
      [],
    );
    const md = hoverText(ctx, u, src, "camera.ui.draw", "draw");
    assertStringIncludes(md, "**Hud#draw**");
    const def = defined(ctx, u, src, "camera.ui.draw", "draw");
    assertEquals(def.slice, "draw");
    assertStringIncludes(def.line, "def draw");
  });

  it("completes the union of a comma type", () => {
    const src = [
      "class Boolean",
      "  def yes",
      "  end",
      "end",
      "class Hud",
      "  def draw",
      "  end",
      "  def self.hud_class",
      "  end",
      "end",
      "class Sidebar",
      "  def slide",
      "  end",
      "  def draw",
      "  end",
      "end",
      "class Scene",
      "  # @param [Hud, Sidebar] panel",
      "  def paint(panel)",
      "    panel.both",
      "  end",
      "  # @param [NotAClass, Hud] panel",
      "  def paint_unknown(panel)",
      "    panel.unknown",
      "  end",
      "  # @param [#slide] panel",
      "  def paint_duck(panel)",
      "    panel.duck",
      "  end",
      "  # @param [NotAClass, #slide] panel",
      "  def paint_none(panel)",
      "    panel.none",
      "  end",
      "  # @param [Hud, Boolean] panel",
      "  def paint_bool(panel)",
      "    panel.bool",
      "  end",
      "end",
      "def tick",
      "  scene = Scene.new",
      "  scene.paint(nil)",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "union.rb", text: src });
    const u = uri("union.rb");
    assertEquals(labelsAt(ctx, u, src, "panel.both", "panel"), [
      "draw",
      "slide",
    ]);
    assertEquals(labelsAt(ctx, u, src, "panel.unknown", "panel"), ["draw"]);
    assertEquals(labelsAt(ctx, u, src, "panel.duck", "panel"), []);
    assertEquals(labelsAt(ctx, u, src, "panel.none", "panel"), []);
    assertEquals(labelsAt(ctx, u, src, "panel.bool", "panel"), ["draw"]);
    expectSig(
      ctx,
      u,
      src,
      "scene.paint(nil)",
      "nil",
      "scene.paint(panel: Hud, Sidebar)",
      0,
      ["panel: Hud, Sidebar"],
    );
  });

  it("completes Array and Hash, and resolves A::B from the tag owner", () => {
    const src = [
      "class Widget",
      "  def top_paint",
      "  end",
      "end",
      "class Sidebar",
      "  def slide",
      "  end",
      "end",
      "module Game",
      "  class Widget",
      "    def paint",
      "    end",
      "  end",
      "  class Hud",
      "    # @param [Array<Widget>] items",
      "    def items(items)",
      "      items.each",
      "    end",
      "    # @param [Hash{String => Widget}] opts",
      "    def opts(opts)",
      "      opts.each",
      "    end",
      "    # @param [Hash{String => Hud, Sidebar}] bag",
      "    def bag(bag)",
      "      bag.each",
      "    end",
      "    # @param [Array<Hud, Sidebar>] nested",
      "    def nested(nested)",
      "      nested.each",
      "    end",
      "    # @return [Widget]",
      "    def panel",
      "    end",
      "    # @return [Array<Widget>, Hud]",
      "    def mixed",
      "    end",
      "  end",
      "end",
      "class Outside",
      "  # @return [Game::Widget]",
      "  def panel",
      "  end",
      "end",
      "def tick",
      "  hud = Game::Hud.new",
      "  hud.items(nil)",
      "  hud.opts(nil)",
      "  hud.bag(nil)",
      "  hud.nested(nil)",
      "  hud.panel.paint",
      "  hud.mixed.map",
      "  out = Outside.new",
      "  out.panel.paint",
      "end",
      "",
    ].join("\n");
    const lits = "def tick\n  [].each\n  {}.each\nend\n";
    const { ctx, uri } = load(
      { name: "paths.rb", text: src },
      { name: "lits.rb", text: lits },
    );
    const u = uri("paths.rb");
    const array = labelsAt(ctx, uri("lits.rb"), lits, "[].each", "[]");
    const hash = labelsAt(ctx, uri("lits.rb"), lits, "{}.each", "{}");
    assertEquals(labelsAt(ctx, u, src, "items.each", "items"), array);
    assertEquals(labelsAt(ctx, u, src, "nested.each", "nested"), array);
    assertEquals(labelsAt(ctx, u, src, "opts.each", "opts"), hash);
    assertEquals(labelsAt(ctx, u, src, "bag.each", "bag"), hash);
    assertEquals(labelsAt(ctx, u, src, "hud.panel.paint", "hud.panel"), [
      "paint",
    ]);
    assertEquals(labelsAt(ctx, u, src, "out.panel.paint", "out.panel"), [
      "paint",
    ]);
    const mixed = [
      ...new Set([
        ...array,
        "bag",
        "items",
        "opts",
        "nested",
        "panel",
        "mixed",
      ]),
    ].sort();
    assertEquals(labelsAt(ctx, u, src, "hud.mixed.map", "hud.mixed"), mixed);
    expectSig(
      ctx,
      u,
      src,
      "hud.items(nil)",
      "nil",
      "hud.items(items: Array<Widget>)",
      0,
    );
    expectSig(
      ctx,
      u,
      src,
      "hud.opts(nil)",
      "nil",
      "hud.opts(opts: Hash{String => Widget})",
      0,
    );
    expectSig(
      ctx,
      u,
      src,
      "hud.bag(nil)",
      "nil",
      "hud.bag(bag: Hash{String => Hud, Sidebar})",
      0,
      ["bag: Hash{String => Hud, Sidebar}"],
    );
    expectSig(
      ctx,
      u,
      src,
      "hud.nested(nil)",
      "nil",
      "hud.nested(nested: Array<Hud, Sidebar>)",
      0,
    );
  });

  it("defines @!method and @!attribute", () => {
    const src = [
      "class Unit",
      "  # @!attribute [r] hp",
      "  #   @return [Integer] hit points",
      "  # @!attribute [w] mp",
      "  #   @return [Integer] mana",
      "  # @!attribute [rw] xp",
      "  #   @return [Integer] experience",
      "  # @!attribute level",
      "  #   @return [Integer] level",
      "  # @!method draw(x, y)",
      "  #   Paint at a point.",
      "  #   @param [Integer] x horizontal",
      "  #   @param [Integer] y vertical",
      "  class << self",
      "    # @!method reset()",
      "    #   Clear the unit.",
      "  end",
      "end",
      "def tick",
      "  unit = Unit.new",
      "  unit.draw",
      "  unit.draw(1, 2)",
      "  unit.hp",
      "  unit.mp=(1)",
      "  Unit.reset",
      "  Unit.reset()",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "virtual.rb", text: src });
    const u = uri("virtual.rb");
    assertEquals(labelsAt(ctx, u, src, "unit.draw", "unit"), [
      "draw",
      "hp",
      "level",
      "level=",
      "mp=",
      "xp",
      "xp=",
    ]);
    assertEquals(labelsAt(ctx, u, src, "Unit.reset", "Unit"), ["reset"]);
    const draw = hoverText(ctx, u, src, "unit.draw(1, 2)", "draw");
    assertStringIncludes(draw, "**Unit#draw**");
    assertStringIncludes(draw, "Paint at a point.");
    assertStringIncludes(draw, "`x` (`Integer`) — horizontal");
    const drawDef = defined(ctx, u, src, "unit.draw(1, 2)", "draw");
    assertEquals(drawDef.slice, "draw");
    assertStringIncludes(drawDef.line, "@!method draw");
    const hp = hoverText(ctx, u, src, "unit.hp", "hp");
    assertStringIncludes(hp, "**Unit#hp**");
    assertStringIncludes(hp, "**Returns** (`Integer`) hit points");
    const hpDef = defined(ctx, u, src, "unit.hp", "hp");
    assertEquals(hpDef.slice, "hp");
    assertStringIncludes(hpDef.line, "@!attribute [r] hp");
    const mp = hoverText(ctx, u, src, "unit.mp=(1)", "mp=");
    assertStringIncludes(mp, "**Unit#mp=**");
    const mpDef = defined(ctx, u, src, "unit.mp=(1)", "mp=");
    assertEquals(mpDef.slice, "mp");
    assertStringIncludes(mpDef.line, "@!attribute [w] mp");
    const reset = hoverText(ctx, u, src, "Unit.reset()", "reset");
    assertStringIncludes(reset, "**Unit.reset**");
    assertStringIncludes(reset, "Clear the unit.");
    assertEquals(reset.includes("Unit#reset"), false);
    const resetDef = defined(ctx, u, src, "Unit.reset()", "reset");
    assertEquals(resetDef.slice, "reset");
    assertStringIncludes(resetDef.line, "@!method reset");
    expectSig(
      ctx,
      u,
      src,
      "unit.draw(1, 2)",
      "1",
      "unit.draw(x: Integer, y: Integer)",
      0,
      ["x: Integer", "y: Integer"],
    );
    expectSig(
      ctx,
      u,
      src,
      "unit.draw(1, 2)",
      "2",
      "unit.draw(x: Integer, y: Integer)",
      1,
      ["x: Integer", "y: Integer"],
    );
  });

  it("selects one @overload by argument count", () => {
    const src = [
      "class Hud",
      "  def show",
      "  end",
      "end",
      "class Sidebar",
      "  def slide",
      "  end",
      "end",
      "class Painter",
      "  # @overload draw(x)",
      "  #   @param [Integer] x",
      "  #   @return [Hud]",
      "  # @overload draw(x, y)",
      "  #   @param [Integer] x",
      "  #   @param [Integer] y",
      "  #   @return [Sidebar]",
      "  def draw(*args)",
      "  end",
      "  # @overload find(name)",
      "  #   @param [String] name",
      "  #   @return [Hud]",
      "  # @overload find(list)",
      "  #   @param [Array] list",
      "  #   @return [Sidebar]",
      "  def find(arg)",
      "  end",
      "  # @overload paint(x)",
      "  #   @param [Integer] x",
      "  #   @return [Hud]",
      "  # @overload paint(x, y = nil)",
      "  #   @param [Integer] x",
      "  #   @param [Integer] y",
      "  #   @return [Sidebar]",
      "  def paint(*args)",
      "  end",
      "  # @overload brush(x, &block)",
      "  #   @param [Integer] x",
      "  #   @return [Hud]",
      "  def brush(*args)",
      "  end",
      '  # @overload tint(x, color: "red")',
      "  #   @param [Integer] x",
      "  #   @return [Hud]",
      "  def tint(*args)",
      "  end",
      "end",
      "def tick",
      "  p = Painter.new",
      "  p.draw(1)",
      "  p.draw(1, 2)",
      "  p.draw()",
      "  p.draw(1, 2, 3)",
      "  p.draw 1",
      "  p.find(1)",
      "  p.paint(1)",
      "  p.paint(1, 2)",
      "  p.brush(1)",
      "  p.brush(1) { }",
      "  p.tint(1)",
      "  p.tint()",
      "  p.tint(1, 2, 3)",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "overload.rb", text: src });
    const u = uri("overload.rb");
    expectSig(
      ctx,
      u,
      src,
      "p.draw(1)",
      "1",
      "p.draw(x: Integer) → Hud",
      0,
      ["x: Integer"],
    );
    expectSig(
      ctx,
      u,
      src,
      "p.draw(1, 2)",
      "1",
      "p.draw(x: Integer, y: Integer) → Sidebar",
      0,
      ["x: Integer", "y: Integer"],
    );
    expectSig(
      ctx,
      u,
      src,
      "p.draw(1, 2)",
      "2",
      "p.draw(x: Integer, y: Integer) → Sidebar",
      1,
    );
    expectQuiet(ctx, u, src, "p.draw()", "(");
    expectQuiet(ctx, u, src, "p.draw(1, 2, 3)", "3");
    expectSig(
      ctx,
      u,
      src,
      "p.draw 1",
      "1",
      "p.draw(x: Integer) → Hud",
      0,
    );
    expectQuiet(ctx, u, src, "p.find(1)", "1");
    expectQuiet(ctx, u, src, "p.paint(1)", "1");
    expectSig(
      ctx,
      u,
      src,
      "p.paint(1, 2)",
      "2",
      "p.paint(x: Integer, y: Integer) → Sidebar",
      1,
    );
    expectSig(
      ctx,
      u,
      src,
      "p.brush(1)",
      "1",
      "p.brush(x: Integer, &block) → Hud",
      0,
      ["x: Integer", "&block"],
    );
    expectSig(
      ctx,
      u,
      src,
      "p.brush(1) { }",
      "1",
      "p.brush(x: Integer, &block) → Hud",
      0,
    );
    expectSig(
      ctx,
      u,
      src,
      "p.tint(1)",
      "1",
      'p.tint(x: Integer, color: "red") → Hud',
      0,
      ["x: Integer", 'color: "red"'],
    );
    expectQuiet(ctx, u, src, "p.tint()", "(");
    expectQuiet(ctx, u, src, "p.tint(1, 2, 3)", "3");
  });

  it("inherits each missing tag from the nearest ancestor, live", () => {
    const base = [
      "class Animation",
      "  def play",
      "  end",
      "end",
      "class Sidebar",
      "  def slide",
      "  end",
      "end",
      "class Hud",
      "  def show",
      "  end",
      "end",
      "class Base",
      "  # @param [Animation] anim the clip",
      "  # @return [Hud]",
      "  def draw(anim)",
      "  end",
      "  # @param [Sidebar] anim",
      "  # @return [Sidebar]",
      "  def self.draw(anim)",
      "  end",
      "end",
      "class Mid < Base",
      "  # @return [Sidebar]",
      "  def draw(anim)",
      "  end",
      "end",
      "",
    ].join("\n");
    const child = [
      "class Child < Base",
      "  def draw(anim)",
      "    anim.play",
      "  end",
      "end",
      "class ChildParam < Base",
      "  # @param [Sidebar] anim the side",
      "  def draw(anim)",
      "    anim.slide",
      "  end",
      "end",
      "class ChildRename < Base",
      "  def draw(clip)",
      "    clip.nope",
      "  end",
      "end",
      "class Grand < Mid",
      "  def draw(anim)",
      "    anim.again",
      "  end",
      "end",
      "def tick",
      "  child = Child.new",
      "  child.draw(nil)",
      "  child.draw.show",
      "  child_param = ChildParam.new",
      "  child_param.draw(nil)",
      "  child_param.draw.show",
      "  child_rename = ChildRename.new",
      "  child_rename.draw(nil)",
      "  grand = Grand.new",
      "  grand.draw(nil)",
      "  grand.draw.slide",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load(
      { name: "base.rb", text: base },
      { name: "child.rb", text: child },
    );
    const c = uri("child.rb");
    assertEquals(labelsAt(ctx, c, child, "anim.play", "anim"), ["play"]);
    expectSig(
      ctx,
      c,
      child,
      "child.draw(nil)",
      "nil",
      "child.draw(anim: Animation) → Hud",
      0,
      ["anim: Animation"],
    );
    assertEquals(labelsAt(ctx, c, child, "child.draw.show", "child.draw"), [
      "show",
    ]);
    assertEquals(labelsAt(ctx, c, child, "anim.slide", "anim"), ["slide"]);
    expectSig(
      ctx,
      c,
      child,
      "child_param.draw(nil)",
      "nil",
      "child_param.draw(anim: Sidebar) → Hud",
      0,
    );
    assertEquals(
      labelsAt(ctx, c, child, "child_param.draw.show", "child_param.draw"),
      ["show"],
    );
    assertEquals(labelsAt(ctx, c, child, "clip.nope", "clip"), []);
    expectSig(
      ctx,
      c,
      child,
      "child_rename.draw(nil)",
      "nil",
      "child_rename.draw(clip) → Hud",
      0,
      ["clip"],
    );
    assertEquals(labelsAt(ctx, c, child, "anim.again", "anim"), ["play"]);
    expectSig(
      ctx,
      c,
      child,
      "grand.draw(nil)",
      "nil",
      "grand.draw(anim: Animation) → Sidebar",
      0,
    );
    assertEquals(labelsAt(ctx, c, child, "grand.draw.slide", "grand.draw"), [
      "slide",
    ]);

    const edited = base.replace(
      "# @param [Animation] anim the clip",
      "# @param [Sidebar] anim the clip",
    );
    ctx.ws.indexFile(uri("base.rb"), edited);
    assertEquals(labelsAt(ctx, c, child, "anim.play", "anim"), ["slide"]);
    expectSig(
      ctx,
      c,
      child,
      "child.draw(nil)",
      "nil",
      "child.draw(anim: Sidebar) → Hud",
      0,
    );
    expectSig(
      ctx,
      c,
      child,
      "grand.draw(nil)",
      "nil",
      "grand.draw(anim: Sidebar) → Sidebar",
      0,
    );
  });

  it("reads @return from a singleton method on a constant", () => {
    const src = [
      "class Clip",
      "  def play",
      "  end",
      "end",
      "class Factory",
      "  # @return [Clip]",
      "  def self.build",
      "  end",
      "  # @return [Clip]",
      "  def draw",
      "  end",
      "end",
      "def tick",
      "  Factory.build.play",
      "  Factory.draw.play",
      "end",
      "",
    ].join("\n");
    const { ctx, uri } = load({ name: "singleton-return.rb", text: src });
    const u = uri("singleton-return.rb");
    assertEquals(labelsAt(ctx, u, src, "Factory.build.play", "Factory.build"), [
      "play",
    ]);
    assertEquals(
      labelsAt(ctx, u, src, "Factory.draw.play", "Factory.draw"),
      [],
    );
  });
});
