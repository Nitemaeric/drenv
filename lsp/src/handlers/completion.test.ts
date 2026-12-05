import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { Ruby } from "../ruby.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import { EngineIndex } from "../engine.ts";
import type { Ctx } from "./ctx.ts";
import { completion } from "./completion.ts";

const GEOMETRY_RB = `module Geometry
  # Returns the distance between two points.
  def distance point_one, point_two
    point_one.x
    point_one.y
    point_two.x
    point_two.y
  end

  # Rotates a point around another.
  def rotate_point point, angle, around = nil
    point.x
  end
end
`;

const ARRAY_MD = `# Array

## \`each_with_index\`

Iterates with the index.

## \`map_2d\`

A DragonRuby-specific Array extension that maps over a two-dimensional grid,
applying the block to every cell and returning a new grid of the same shape.

## \`Array\` Class Methods

Faster class-level variants that skip mutation checks:

- \`filter_map\`
- \`map\`
`;

const FIXTURE = `def tick args
  Geometry.
  args.
  [1, 2].
  Array.
  spawn
end

# Spawns enemies at a difficulty.
def spawn_enemy args
end
`;

const URI = "file:///test/main.rb";

// One-hop typed receivers: a local typed by a literal RHS (Array), and instance
// variable / local typed by `Klass.new` completing the class's own + inherited
// methods.
// Complete `recv.method` calls (cursor lands just after the dot): the trailing
// method keeps the receiver parsing cleanly instead of chaining into `end`, so
// the AST receiver resolves — the completion ignores the partial method text.
const TYPED = `class Base
  def shared
  end
end

class Animation < Base
  # Starts playback.
  def play
  end
  def stop
  end
end

class Sprite
  def setup
    @anim = Animation.new
  end

  def use_enemies
    enemies = []
    enemies.each
  end

  def use_anim
    @anim.play
  end

  def use_local
    local = Animation.new
    local.play
  end
end
`;

const TYPED_URI = "file:///test/typed.rb";

// deno-lint-ignore no-explicit-any
const labelsOf = (items: unknown[]): string[] =>
  items.map((i) => (i as any).label);

// Position just after the `.` following `needle` on its line.
const afterDot = (text: string, needle: string) => {
  const lines = text.split("\n");
  const line = lines.findIndex((l) => l.includes(`${needle}.`));
  return {
    line,
    character: lines[line].indexOf(`${needle}.`) + needle.length + 1,
  };
};

// Cursor just after the last dot in `exact` (`enemies&.each`, `(Klass).m`).
const afterExact = (text: string, exact: string) => {
  const lines = text.split("\n");
  const line = lines.findIndex((l) => l.includes(exact));
  const at = lines[line].indexOf(exact);
  return { line, character: at + exact.lastIndexOf(".") + 1 };
};

let ruby: Ruby;
let root: string;
let ctx: Ctx;

beforeAll(async () => {
  ruby = await Ruby.init();
  root = await Deno.makeTempDir({ prefix: "drenv-completion-" });
  const dir = join(root, "7.11");
  await ensureDir(join(dir, "docs", "oss", "dragon"));
  await ensureDir(join(dir, "docs", "api"));
  await Deno.writeTextFile(
    join(dir, "docs", "oss", "dragon", "geometry.rb"),
    GEOMETRY_RB,
  );
  await Deno.writeTextFile(
    join(dir, "docs", "oss", "dragon", "args.rb"),
    [
      "module GTK",
      "  class Args",
      "    attr_accessor :outputs",
      "    attr_accessor :state",
      "  end",
      "end",
    ].join("\n"),
  );
  await Deno.writeTextFile(join(dir, "docs", "api", "array.md"), ARRAY_MD);

  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const yard = new YardRenderer(resolver);
  const engine = await EngineIndex.build(ruby, dir);
  ctx = { ws, resolver, yard, engine };
  ws.indexFile(URI, FIXTURE);
  ws.indexFile(TYPED_URI, TYPED);
});

afterAll(async () => {
  await Deno.remove(root, { recursive: true });
});

describe("completion", () => {
  it("lists engine methods after a receiver chain (Geometry.)", () => {
    const items = completion(ctx, URI, { line: 1, character: 11 });
    const labels = labelsOf(items);
    assert(labels.includes("distance"));
    assert(labels.includes("rotate_point"));
  });

  it("completes a Struct.new or Class.new class's methods on its instances", () => {
    // Ruby: P9.new(1, 2).dist -> P9, .x -> P9 (a member), C9.new.dist -> P9.
    const src = [
      "P9 = Struct.new(:x, :y) do",
      "  def dist; end",
      "end",
      "C9 = Class.new(P9) do",
      "  def cnew; end",
      "end",
      "P9.new(1, 2).",
      "1",
      "C9.new.",
      "",
    ].join("\n");
    const local: Ctx = { ...ctx, ws: new Workspace(ruby) };
    local.resolver = new Resolver(local.ws);
    local.yard = new YardRenderer(local.resolver);
    const u = "file:///test/struct.rb";
    local.ws.indexFile(u, src);
    assertEquals(
      labelsOf(completion(local, u, afterExact(src, "P9.new(1, 2)."))).sort(),
      ["dist", "x", "x=", "y", "y="],
    );
    assertEquals(
      labelsOf(completion(local, u, afterExact(src, "C9.new."))).sort(),
      ["cnew", "dist", "x", "x=", "y", "y="],
    );
  });

  it("lists methods the project adds to an engine module after `Geometry.`", () => {
    const src = [
      "module Geometry",
      "  # My helper.",
      "  def self.my_helper(a); end",
      "  class << self",
      "    def eigen_helper; end",
      "  end",
      "  def self.distance(a); end",
      "end",
      "class Unrelated",
      "  def self.not_geometry; end",
      "end",
      "def tick args",
      "  Geometry.",
      "  1",
      "end",
      "",
    ].join("\n");
    const local: Ctx = { ...ctx, ws: new Workspace(ruby) };
    local.resolver = new Resolver(local.ws);
    local.yard = new YardRenderer(local.resolver);
    const u = "file:///test/geometry_ext.rb";
    local.ws.indexFile(u, src);
    const labels = labelsOf(completion(local, u, { line: 12, character: 11 }));
    assert(labels.includes("my_helper"), labels.join(","));
    assert(labels.includes("eigen_helper"));
    assert(!labels.includes("not_geometry"));
    assertEquals(labels.filter((l) => l === "distance").length, 1);
    assert(labels.includes("rotate_point"));
  });

  it("carries the signature in the completion detail", () => {
    const items = completion(ctx, URI, { line: 1, character: 11 });
    const dist = items.find((i) =>
      (i as { label: string }).label === "distance"
    ) as { detail?: string; kind?: number };
    assertEquals(dist.detail, "distance(point_one, point_two)");
    assertEquals(dist.kind, 2);
  });

  it("lists curated engine chains (args.)", () => {
    const items = completion(ctx, URI, { line: 2, character: 7 });
    const labels = labelsOf(items);
    assert(labels.includes("state"));
    assert(labels.includes("outputs"));
  });

  it("lists core methods on a literal receiver ([1, 2].)", () => {
    const items = completion(ctx, URI, { line: 3, character: 9 });
    const labels = labelsOf(items);
    assert(labels.includes("each"));
    assert(labels.includes("map"));
  });

  it("surfaces doc-only DragonRuby extensions on a literal receiver", () => {
    const items = completion(ctx, URI, { line: 3, character: 9 });
    const map2d = items.find((i) =>
      (i as { label: string }).label === "map_2d"
    ) as { documentation?: { value: string } } | undefined;
    assert(map2d, "expected map_2d from docs/api/array.md");
    assert((map2d.documentation?.value ?? "").length > 50);
  });

  it("lists Array class-level variants on the constant receiver (Array.)", () => {
    const items = completion(ctx, URI, { line: 4, character: 8 });
    const labels = labelsOf(items);
    assert(labels.includes("filter_map"));
    assert(labels.includes("map"));
  });

  it("falls back to workspace defs plus engine top-level modules", () => {
    const items = completion(ctx, URI, { line: 5, character: 7 });
    const labels = labelsOf(items);
    assert(labels.includes("spawn_enemy"));
    assert(labels.includes("tick"));
    const geometry = items.find((i) =>
      (i as { label: string }).label === "Geometry"
    ) as { kind?: number } | undefined;
    assert(geometry, "expected Geometry module in the fallback");
    assertEquals(geometry.kind, 9);
    // Easing has no engine source here, so it is not offered.
    assert(!labels.includes("Easing"));
  });

  it("attaches a rendered doc to an unambiguously documented def", () => {
    const items = completion(ctx, URI, { line: 5, character: 7 });
    const spawn = items.find((i) =>
      (i as { label: string }).label === "spawn_enemy"
    ) as { documentation?: { value: string } };
    assert(
      (spawn.documentation?.value ?? "").includes("Spawns enemies"),
    );
  });

  it("scopes a bare identifier to reachable methods, locals, and constants", () => {
    const u = "file:///test/scope.rb";
    const src = [
      "class Camera",
      "  def scroll_bg", // unrelated class method — NOT reachable from Main
      "  end",
      "end",
      "module Main",
      "  def tick args",
      "    scene = pick",
      "    x", // <- completing here
      "  end",
      "  def helper", // Main's own method — reachable on self
      "  end",
      "end",
      "def top_helper", // top-level def — reachable everywhere
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = labelsOf(completion(ctx, u, { line: 7, character: 5 }));

    assert(labels.includes("helper"), "self method");
    assert(labels.includes("top_helper"), "top-level def");
    assert(labels.includes("scene"), "local in scope");
    assert(labels.includes("Camera"), "class constant");
    // The unrelated class's method is not bare-callable from Main#tick.
    assert(!labels.includes("scroll_bg"));
  });

  it("offers a value constant as a bare name, with the Constant kind", () => {
    const u = "file:///test/value-const.rb";
    const src = [
      "class Board",
      "  SIZE = 8",
      "  def tick args",
      "    x", // <- completing here
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const items = completion(ctx, u, { line: 3, character: 5 }) as {
      label: string;
      kind: number;
    }[];
    assertEquals(items.find((i) => i.label === "SIZE")?.kind, 21);
    assertEquals(items.find((i) => i.label === "Board")?.kind, 7);
  });

  it("completes core methods on a local typed by a literal (enemies = [])", () => {
    const items = completion(ctx, TYPED_URI, afterDot(TYPED, "enemies"));
    const labels = labelsOf(items);
    assert(labels.includes("each"), "expected mruby Array core");
    assert(labels.includes("map"));
    assert(labels.includes("map_2d"), "expected DragonRuby Array extension");
  });

  it("completes a class's own + inherited methods on an ivar (@anim.)", () => {
    const items = completion(ctx, TYPED_URI, afterDot(TYPED, "@anim"));
    const labels = labelsOf(items);
    assert(labels.includes("play"));
    assert(labels.includes("stop"));
    assert(labels.includes("shared"), "expected inherited method from Base");
    // Not the enclosing Sprite's own methods.
    assert(!labels.includes("use_anim"));
  });

  it("carries a rendered doc on a typed class-method completion", () => {
    const items = completion(ctx, TYPED_URI, afterDot(TYPED, "@anim"));
    const play = items.find((i) =>
      (i as { label: string }).label === "play"
    ) as { documentation?: { value: string }; kind?: number };
    assertEquals(play.kind, 2);
    assert((play.documentation?.value ?? "").includes("Starts playback"));
  });

  it("completes a local typed by Klass.new (local = Animation.new)", () => {
    const items = completion(ctx, TYPED_URI, afterDot(TYPED, "local"));
    const labels = labelsOf(items);
    assert(labels.includes("play"));
    assert(labels.includes("shared"));
  });

  it("types an ivar array through a dangling dot, not the def list", () => {
    const u = "file:///test/ivar.rb";
    const src =
      "class Game\n  def setup\n    @players = [{ n: 1 }]\n    @players.\n  end\nend\n";
    ctx.ws.indexFile(u, src);
    const items = completion(ctx, u, afterDot(src, "@players"));
    const labels = labelsOf(items);
    assert(labels.includes("each"), "expected Array core on @players");
    assert(labels.includes("map"));
    // Not the workspace's class/method names (the old bare-fallback bug).
    assert(!labels.includes("Animation"));
    assert(!labels.includes("Game"));
  });

  it("completes an included module's methods on a typed receiver", () => {
    const u = "file:///test/mixin.rb";
    const src = [
      "module Movable",
      "  # Moves the entity.",
      "  def move",
      "  end",
      "end",
      "class Entity",
      "  include Movable",
      "  def own_m",
      "  end",
      "end",
      "class Game",
      "  def setup",
      "    @e = Entity.new",
      "  end",
      "  def go",
      "    @e.move",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = labelsOf(completion(ctx, u, afterDot(src, "@e")));
    assert(labels.includes("move"), "expected the included module's method");
    assert(labels.includes("own_m"), "expected the class's own method");
  });

  it("scopes a bare identifier to include the class's mixed-in methods", () => {
    const u = "file:///test/mixin-bare.rb";
    const src = [
      "module Movable",
      "  def move",
      "  end",
      "end",
      "class Entity",
      "  include Movable",
      "  def tick",
      "    m", // <- completing here
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = labelsOf(completion(ctx, u, { line: 7, character: 5 }));
    assert(labels.includes("move"), "included module method reachable on self");
    assert(labels.includes("tick"), "own method reachable on self");
  });

  it("completes instance variables of the class chain after `@`", () => {
    const u = "file:///test/ivars.rb";
    const reopened = "file:///test/ivars-reopen.rb";
    const src = [
      "class Actor",
      "  def init",
      "    @hp = 10",
      "  end",
      "end",
      "class Player < Actor",
      "  def setup",
      "    @speed = 2",
      "  end",
      "  def tick",
      "    @", // <- completing here (line 10)
      "    @sp", // <- and here (line 11)
      "  end",
      "end",
      "class Other",
      "  def x",
      "    @unrelated = 1",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    ctx.ws.indexFile(
      reopened,
      "class Player\n  def more\n    @score\n  end\nend\n",
    );

    const bare = labelsOf(completion(ctx, u, { line: 10, character: 5 }));
    assert(bare.includes("@speed"), "own ivar");
    assert(bare.includes("@hp"), "superclass ivar");
    assert(bare.includes("@score"), "ivar from a reopened class body");
    assert(!bare.includes("@unrelated"), "another class's ivar");
    assert(!bare.includes("tick"), "not the bare-identifier list");

    const partial = completion(ctx, u, { line: 11, character: 7 });
    assert(!labelsOf(partial).includes("@sp"), "not the name being typed");
    // deno-lint-ignore no-explicit-any
    const speed = partial.find((i) => (i as any).label === "@speed") as any;
    assertEquals(speed.textEdit.range, {
      start: { line: 11, character: 4 },
      end: { line: 11, character: 7 },
    });
    assertEquals(speed.textEdit.newText, "@speed");
  });

  it("completes class variables after `@@`, not instance variables", () => {
    const u = "file:///test/cvars.rb";
    const src = [
      "class Counter",
      "  @@count = 0",
      "  def bump",
      "    @total = 1",
      "    @@co",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = labelsOf(completion(ctx, u, { line: 4, character: 8 }));
    assertEquals(labels, ["@@count"]);
  });

  it("completes a class's methods on a typed class variable (@@anim.)", () => {
    const u = "file:///test/cvar-typed.rb";
    const src =
      "class Game\n  @@anim = Animation.new\n  def go\n    @@anim.play\n  end\nend\n";
    ctx.ws.indexFile(u, src);
    const labels = labelsOf(completion(ctx, u, afterDot(src, "@@anim")));
    assert(labels.includes("play"));
    assert(labels.includes("shared"));
  });

  it("completes singleton methods on a constant, not instance methods", () => {
    const u = "file:///test/factory.rb";
    const src = [
      "module Helpers",
      "  def help",
      "  end",
      "  def self.not_mixed",
      "  end",
      "end",
      "class Spawner",
      "  def self.spawn",
      "  end",
      "  class << self",
      "    def wake",
      "    end",
      "  end",
      "  def instance_only",
      "  end",
      "end",
      "class Factory < Spawner",
      "  extend Helpers",
      "  def self.build",
      "  end",
      "  def draw",
      "  end",
      "  class << self",
      "    def reset",
      "    end",
      "    def self.inner",
      "    end",
      "    class << self",
      "      def meta",
      "      end",
      "    end",
      "  end",
      "  class Inner",
      "    class << self",
      "      def nested_reset",
      "      end",
      "    end",
      "  end",
      "  class << other",
      "    def foreign",
      "    end",
      "  end",
      "end",
      "module Tools",
      "  class << self",
      "    def version",
      "    end",
      "  end",
      "end",
      "def tick_class",
      "  Factory.build",
      "end",
      "def tick_inst",
      "  factory = Factory.new",
      "  factory.draw",
      "  made = Factory.new",
      "  made.draw",
      "end",
      "def tick_tools",
      "  Tools.version",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const classLabels = labelsOf(completion(ctx, u, afterDot(src, "Factory")))
      .sort();
    assertEquals(classLabels, ["build", "help", "reset", "spawn", "wake"]);
    const inst = labelsOf(completion(ctx, u, afterDot(src, "factory"))).sort();
    assertEquals(inst, ["draw", "instance_only"]);
    // `Factory.new.` is the same instance side as the local.
    const made = labelsOf(completion(ctx, u, afterDot(src, "made"))).sort();
    assertEquals(made, ["draw", "instance_only"]);
    assertEquals(
      labelsOf(completion(ctx, u, afterDot(src, "Tools"))),
      ["version"],
    );
  });

  it("returns nothing for a member access on an untypeable receiver", () => {
    const u = "file:///test/untyped.rb";
    // `mystery` is a bare method call — no known type — so `.` completes to
    // nothing rather than dumping every workspace definition.
    const src = "def go\n  mystery.\nend\n";
    ctx.ws.indexFile(u, src);
    assertEquals(completion(ctx, u, afterDot(src, "mystery")), []);
  });
});

describe("completion — proved receiver bugs", () => {
  const at = (src: string, exact: string) => {
    const lines = src.split("\n");
    const line = lines.findIndex((l) => l.includes(exact));
    return { line, character: lines[line].indexOf(exact) + 1 };
  };

  it("keeps the receiver when the partial has ? ! or a non-ASCII letter", () => {
    const u = "file:///test/partial.rb";
    const src = [
      "def tick_partial",
      "  enemies = []",
      "  enemies.dr?",
      "  enemies.dr!",
      "  enemies.描",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const end = (exact: string) => {
      const lines = src.split("\n");
      const line = lines.findIndex((l) => l.includes(exact));
      return { line, character: lines[line].indexOf(exact) + exact.length };
    };
    const base = labelsOf(
      completion(ctx, u, afterExact(src, "enemies.dr?")),
    ).sort();
    assert(base.includes("each"));
    assertEquals(labelsOf(completion(ctx, u, end("enemies.dr?"))).sort(), base);
    assertEquals(labelsOf(completion(ctx, u, end("enemies.dr!"))).sort(), base);
    assertEquals(labelsOf(completion(ctx, u, end("enemies.描"))).sort(), base);
  });

  it("completes enemies&. like enemies. on an Array", () => {
    const u = "file:///test/safe-nav.rb";
    const src = [
      "def tick_safe",
      "  enemies = []",
      "  enemies&.each",
      "  enemies.each",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    assertEquals(
      labelsOf(completion(ctx, u, afterExact(src, "enemies&.each"))).sort(),
      labelsOf(completion(ctx, u, afterExact(src, "enemies.each"))).sort(),
    );
  });

  it("completes Geometry&. and Array&. like the dotted constants", () => {
    const u = "file:///test/safe-const.rb";
    const src = [
      "def tick_safe_const",
      "  Geometry&.distance",
      "  Geometry.distance",
      "  Array&.filter_map",
      "  Array.filter_map",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = (exact: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact))).sort();
    assertEquals(labels("Geometry&.distance"), labels("Geometry.distance"));
    assert(labels("Geometry&.distance").includes("distance"));
    assertEquals(labels("Array&.filter_map"), labels("Array.filter_map"));
    assert(labels("Array&.filter_map").includes("filter_map"));
  });

  it("completes a heredoc or string whose dot is on the next line", () => {
    const u = "file:///test/next-dot.rb";
    const src = [
      "def tick_next",
      "  text = <<EOF",
      "hello",
      "EOF",
      ".upcase",
      '  word = "hi"',
      ".upcase",
      "  <<EOF.downcase",
      "hello",
      "EOF",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const atDot = (line: number) => ({ line, character: 1 });
    const heredoc = labelsOf(completion(ctx, u, atDot(4)));
    const string = labelsOf(completion(ctx, u, atDot(6)));
    assert(heredoc.includes("upcase"), heredoc.join(","));
    assert(string.includes("upcase"), string.join(","));
    const same = labelsOf(
      completion(ctx, u, afterExact(src, "<<EOF.downcase")),
    );
    assert(same.includes("downcase"), same.join(","));
  });

  it("does not complete inside comments or strings, but does in interpolation", () => {
    const u = "file:///test/literals-skip.rb";
    const src = [
      "def tick_lit",
      "  enemies = []",
      "  enemies",
      "  # hello",
      '  x = "hello"',
      '  y = "#{enemies.each}"',
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const lines = src.split("\n");
    const comment = lines.findIndex((l) => l.includes("# hello"));
    const string = lines.findIndex((l) => l.includes('"hello"'));
    assertEquals(
      completion(ctx, u, {
        line: comment,
        character: lines[comment].indexOf("hello"),
      }),
      [],
    );
    assertEquals(
      completion(ctx, u, {
        line: string,
        character: lines[string].indexOf("hello"),
      }),
      [],
    );
    assert(
      labelsOf(completion(ctx, u, at(src, "enemies"))).includes("enemies"),
    );
    assert(
      labelsOf(completion(ctx, u, afterExact(src, "enemies.each"))).includes(
        "each",
      ),
    );
  });

  it("does not treat the @ in $@ as an ivar", () => {
    const u = "file:///test/global-at.rb";
    const src = [
      "class ZHp",
      "  def read",
      "    @hp = 1",
      "    $@",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const lines = src.split("\n");
    const line = lines.findIndex((l) => l.includes("$@"));
    const labels = labelsOf(completion(ctx, u, {
      line,
      character: lines[line].indexOf("$@") + 2,
    }));
    assert(!labels.includes("@hp"));
  });

  it("types percent literals and quoted symbols as receivers", () => {
    const u = "file:///test/percent.rb";
    const src = [
      "def tick_pct",
      "  %w[a b].wcall",
      "  %i[a].icall",
      "  %q{a}.qcall",
      "  %Q{a}.Qcall",
      "  %x{ls}.xcall",
      "  `ls`.bcall",
      '  :"sym".dcall',
      "  :'sym'.ecall",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const has = (exact: string, label: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact))).includes(label);
    assert(has("%w[a b].wcall", "flatten"));
    assert(has("%i[a].icall", "flatten"));
    assert(has("%q{a}.qcall", "upcase"));
    assert(has("%Q{a}.Qcall", "upcase"));
    assert(has("%x{ls}.xcall", "upcase"));
    assert(has("`ls`.bcall", "upcase"));
    assertEquals(
      labelsOf(completion(ctx, u, afterExact(src, ':"sym".dcall'))),
      [],
    );
    assertEquals(
      labelsOf(completion(ctx, u, afterExact(src, ":'sym'.ecall"))),
      [],
    );
  });

  it("completes Factory.new, a leading ::, and parenthesized receivers", () => {
    const u = "file:///test/factory-new.rb";
    const src = [
      "class ZBase",
      "  def shared",
      "  end",
      "end",
      "class ZFactory < ZBase",
      "  def self.build",
      "  end",
      "  def draw",
      "  end",
      "end",
      "module Trap",
      "  class ZRoot",
      "    class ZPlayer",
      "      def self.rel_only",
      "      end",
      "    end",
      "  end",
      "  def use",
      "    ::ZRoot::ZPlayer.abs_hit",
      "    ZRoot::ZPlayer.rel_hit",
      "  end",
      "end",
      "module ZRoot",
      "  class ZPlayer",
      "    def self.abs_only",
      "    end",
      "  end",
      "end",
      "class ZKlass",
      "  def self.paren_sing",
      "  end",
      "  def paren_inst",
      "  end",
      "end",
      "def tick_new",
      "  ZFactory.new.ndraw",
      "  ::ZFactory.new.adraw",
      "  ::ZFactory.abuild",
      "  (ZFactory).pbuild",
      "  (ZKlass).kbuild",
      "  ([1, 2]).arr_hit",
      '  ("hi").str_hit',
      "  (42).num_hit",
      "  ({ a: 1 }).hash_hit",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = (exact: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact)));
    for (const exact of ["ZFactory.new.ndraw", "::ZFactory.new.adraw"]) {
      const got = labels(exact);
      assert(got.includes("draw"), exact);
      assert(got.includes("shared"), exact);
      assert(!got.includes("build"), exact);
    }
    for (const exact of ["::ZFactory.abuild", "(ZFactory).pbuild"]) {
      const got = labels(exact);
      assert(got.includes("build"), exact);
      assert(!got.includes("draw"), exact);
    }
    const paren = labels("(ZKlass).kbuild");
    assert(paren.includes("paren_sing"));
    assert(!paren.includes("paren_inst"));
    assert(labels("::ZRoot::ZPlayer.abs_hit").includes("abs_only"));
    assert(!labels("::ZRoot::ZPlayer.abs_hit").includes("rel_only"));
    assert(labels("ZRoot::ZPlayer.rel_hit").includes("rel_only"));
    assert(!labels("ZRoot::ZPlayer.rel_hit").includes("abs_only"));
    assert(labels("([1, 2]).arr_hit").includes("flatten"));
    assert(labels('("hi").str_hit').includes("upcase"));
    assert(labels("(42).num_hit").includes("times"));
    const hash = labels("({ a: 1 }).hash_hit");
    assert(hash.includes("keys"));
    assert(hash.includes("a"));
  });

  it("completes self as the instance or the class", () => {
    const u = "file:///test/self-kind.rb";
    const src = [
      "class ZSBase",
      "  def base_only",
      "  end",
      "end",
      "class ZS < ZSBase",
      "  def inst_only",
      "  end",
      "  def self.sing_only",
      "  end",
      "  def self.class_m",
      "    self.class_hit",
      "  end",
      "  class << self",
      "    def eigen_only",
      "    end",
      "    def eigen_m",
      "      self.eigen_hit",
      "    end",
      "    def self.nope_m",
      "      self.nope_hit",
      "    end",
      "  end",
      "  def inst_m",
      "    self.inst_hit",
      "    class << self",
      "      def hidden_m",
      "        self.hidden_hit",
      "      end",
      "    end",
      "  end",
      "  self.body_hit",
      "  class << other",
      "    def foreign_m",
      "      self.foreign_hit",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = (exact: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact)));
    const inst = labels("self.inst_hit");
    assert(inst.includes("inst_only"));
    assert(inst.includes("base_only"));
    assert(!inst.includes("sing_only"));
    assert(!inst.includes("eigen_only"));
    const sing = labels("self.class_hit");
    assert(sing.includes("sing_only"));
    assert(sing.includes("eigen_only"));
    assert(!sing.includes("inst_only"));
    const eigen = labels("self.eigen_hit");
    assert(eigen.includes("eigen_only"));
    assert(eigen.includes("sing_only"));
    assert(!eigen.includes("inst_only"));
    const body = labels("self.body_hit");
    assert(body.includes("sing_only"));
    assert(body.includes("eigen_only"));
    assert(!body.includes("inst_only"));
    assertEquals(labels("self.nope_hit"), []);
    assertEquals(labels("self.hidden_hit"), []);
    assertEquals(labels("self.foreign_hit"), []);
  });

  it("completes self inside def ((self)) as the class", () => {
    const u = "file:///test/self-paren.rb";
    const src = [
      "class ZPBase",
      "  def base_only",
      "  end",
      "end",
      "class ZP < ZPBase",
      "  def inst_only",
      "  end",
      "  def self.sing_only",
      "  end",
      "  def ((self)).class_m",
      "    self.class_hit",
      "  end",
      "  def (((self))).also_m",
      "    self.also_hit",
      "  end",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = (exact: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact))).sort();
    assertEquals(labels("self.class_hit"), ["also_m", "class_m", "sing_only"]);
    assertEquals(labels("self.also_hit"), ["also_m", "class_m", "sing_only"]);
  });

  it("completes a paren-less call from its @return", () => {
    const u = "file:///test/paren-less.rb";
    const src = [
      "class ZItem",
      "  def z_draw",
      "  end",
      "end",
      "# @return [ZItem]",
      "def only_helper",
      "end",
      "def use_only",
      "  only_helper.z_draw",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    assert(
      labelsOf(completion(ctx, u, afterExact(src, "only_helper.z_draw")))
        .includes(
          "z_draw",
        ),
    );
  });

  it("resolves a leading :: and a parenthesized superclass", () => {
    const u = "file:///test/abs-super.rb";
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
      "    def inner_paint",
      "    end",
      "  end",
      "  class Hud",
      "    # @return [::Widget] the panel",
      "    def panel",
      "    end",
      "    # @return [::Widget, Sidebar]",
      "    def mixed",
      "    end",
      "    # @param [::Widget] w",
      "    def take(w)",
      "      w.paint_p",
      "    end",
      "  end",
      "end",
      "class PBar",
      "  def from_bar",
      "  end",
      "end",
      "class PFoo < (PBar)",
      "  def own_foo",
      "  end",
      "end",
      "def tick",
      "  hud = Game::Hud.new",
      "  hud.panel.top_hit",
      "  hud.mixed.mix_hit",
      "  # @type [::Widget]",
      "  x = mystery",
      "  x.paint_t",
      "  foo = PFoo.new",
      "  foo.from_bar_here",
      "end",
      "",
    ].join("\n");
    ctx.ws.indexFile(u, src);
    const labels = (exact: string) =>
      labelsOf(completion(ctx, u, afterExact(src, exact)));
    const panel = labels("hud.panel.top_hit");
    assert(panel.includes("top_paint"), panel.join(","));
    assert(!panel.includes("inner_paint"), panel.join(","));
    const mixed = labels("hud.mixed.mix_hit");
    assert(mixed.includes("top_paint"), mixed.join(","));
    assert(mixed.includes("slide"), mixed.join(","));
    const param = labels("w.paint_p");
    assert(param.includes("top_paint"), param.join(","));
    assert(!param.includes("inner_paint"), param.join(","));
    const typed = labels("x.paint_t");
    assert(typed.includes("top_paint"), typed.join(","));
    const foo = labels("foo.from_bar_here");
    assert(foo.includes("from_bar"), foo.join(","));
    assert(foo.includes("own_foo"), foo.join(","));
  });
});

describe("completion — core new and class-side bare names", () => {
  const fresh = (src: string) => {
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const yard = new YardRenderer(resolver);
    const u = "file:///test/class-side.rb";
    ws.indexFile(u, src);
    return {
      ctx: { ws, resolver, yard, engine: ctx.engine } satisfies Ctx,
      uri: u,
    };
  };

  const onWord = (text: string, needle: string) => {
    const lines = text.split("\n");
    const line = lines.findIndex((l) => l.includes(needle));
    return { line, character: lines[line].indexOf(needle) + 1 };
  };

  it("completes core methods on Array.new, String.new, and Hash.new", () => {
    const src = [
      "def tick",
      "  made = Array.new",
      "  made.each_here",
      "  text = String.new",
      "  text.up_here",
      "  bag = Hash.new",
      "  bag.key_here",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    assert(
      labelsOf(completion(local, u, afterExact(src, "made.each_here")))
        .includes(
          "each",
        ),
    );
    assert(
      labelsOf(completion(local, u, afterExact(src, "text.up_here"))).includes(
        "upcase",
      ),
    );
    assert(
      labelsOf(completion(local, u, afterExact(src, "bag.key_here"))).includes(
        "keys",
      ),
    );
  });

  it("completes instance methods on class-side self.new", () => {
    const src = [
      "class ZBase",
      "  def base_draw",
      "  end",
      "  def self.base_sing",
      "  end",
      "end",
      "class ZFactory < ZBase",
      "  def draw",
      "  end",
      "  def self.sing",
      "  end",
      "  def self.build",
      "    self.new.here",
      "    (self).new.paren_here",
      "  end",
      "  self.new.body_here",
      "  class << self",
      "    def eigen_m",
      "      self.new.eigen_here",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    for (
      const exact of [
        "self.new.here",
        "(self).new.paren_here",
        "self.new.body_here",
        "self.new.eigen_here",
      ]
    ) {
      const got = labelsOf(completion(local, u, afterExact(src, exact)));
      assert(got.includes("draw"), `${exact} => ${got.join(",")}`);
      assert(got.includes("base_draw"), `${exact} => ${got.join(",")}`);
      assert(!got.includes("sing"), `${exact} => ${got.join(",")}`);
      assert(!got.includes("base_sing"), `${exact} => ${got.join(",")}`);
    }
  });

  it("lists singleton methods inside a class method, eigenclass, and class body", () => {
    const src = [
      "module ZHelp",
      "  def help",
      "  end",
      "end",
      "class ZBase",
      "  def base_inst",
      "  end",
      "  def self.base_sing",
      "  end",
      "end",
      "class ZBare < ZBase",
      "  extend ZHelp",
      "  def inst_only",
      "  end",
      "  def self.sing_only",
      "  end",
      "  def self.class_m",
      "    here_class",
      "  end",
      "  class << self",
      "    def eigen_only",
      "    end",
      "    def eigen_m",
      "      here_eigen",
      "    end",
      "  end",
      "  here_body",
      "  def inst_m",
      "    here_inst",
      "  end",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    const labels = (needle: string) =>
      labelsOf(completion(local, u, onWord(src, needle)));
    const classSide = labels("here_class");
    assert(classSide.includes("sing_only"), classSide.join(","));
    assert(classSide.includes("base_sing"), classSide.join(","));
    assert(classSide.includes("eigen_only"), classSide.join(","));
    assert(classSide.includes("help"), classSide.join(","));
    assert(!classSide.includes("inst_only"), classSide.join(","));
    assert(!classSide.includes("base_inst"), classSide.join(","));
    const eigen = labels("here_eigen");
    assert(eigen.includes("eigen_only"), eigen.join(","));
    assert(eigen.includes("sing_only"), eigen.join(","));
    assert(!eigen.includes("inst_only"), eigen.join(","));
    const body = labels("here_body");
    assert(body.includes("sing_only"), body.join(","));
    assert(body.includes("help"), body.join(","));
    assert(!body.includes("inst_only"), body.join(","));
    const inst = labels("here_inst");
    assert(inst.includes("inst_only"), inst.join(","));
    assert(!inst.includes("sing_only"), inst.join(","));
  });

  it("completes singleton methods on (R7Game)::R7Host", () => {
    const src = [
      "module R7Game",
      "  class R7Host",
      "    def self.host_sing",
      "    end",
      "    def self.play",
      "    end",
      "    def host_inst",
      "    end",
      "  end",
      "end",
      "def tick",
      "  (R7Game)::R7Host.host_here",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    assertEquals(
      labelsOf(
        completion(local, u, afterExact(src, "(R7Game)::R7Host.host_here")),
      )
        .sort(),
      ["host_sing", "play"],
    );
  });

  it("does not complete a nested Array or Geometry as the engine type", () => {
    const src = [
      "module R7Nest",
      "  class Array",
      "    def self.nested_only",
      "    end",
      "  end",
      "  class Geometry",
      "    def self.workspace_only",
      "    end",
      "  end",
      "end",
      "def tick",
      "  R7Nest::Array.nest_here",
      "  R7Nest::Geometry.geo_here",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    const labels = (exact: string) =>
      labelsOf(completion(local, u, afterExact(src, exact))).sort();
    assertEquals(labels("R7Nest::Array.nest_here"), ["nested_only"]);
    assertEquals(labels("R7Nest::Geometry.geo_here"), ["workspace_only"]);
  });

  it("lists Bar::Baz singleton methods inside class ((Bar)) ::Baz", () => {
    const src = [
      "class Baz",
      "  def self.top_sing",
      "  end",
      "end",
      "class Bar",
      "  class Baz",
      "    def self.inner_sing",
      "    end",
      "  end",
      "end",
      "class ((Bar)) ::Baz",
      "  def self.space_sing",
      "  end",
      "  here_space",
      "end",
      "module Game",
      "  class Bar",
      "    class Baz",
      "      def self.game_inner",
      "      end",
      "    end",
      "  end",
      "  class Bar::Baz",
      "    def self.game_plain",
      "    end",
      "    here_plain",
      "  end",
      "  class ((Bar)) ::Baz",
      "    def self.game_space",
      "    end",
      "    here_game",
      "  end",
      "end",
      "",
    ].join("\n");
    const { ctx: local, uri: u } = fresh(src);
    const labels = (needle: string) =>
      labelsOf(completion(local, u, onWord(src, needle)));
    const space = labels("here_space");
    assert(space.includes("inner_sing"), space.join(","));
    assert(space.includes("space_sing"), space.join(","));
    assert(!space.includes("top_sing"), space.join(","));
    const plain = labels("here_plain");
    const game = labels("here_game");
    assert(game.includes("game_inner"), game.join(","));
    assert(game.includes("game_plain"), game.join(","));
    assert(game.includes("game_space"), game.join(","));
    assert(!game.includes("top_sing"), game.join(","));
    assert(!game.includes("inner_sing"), game.join(","));
    for (const name of ["game_inner", "game_plain", "game_space"]) {
      assert(plain.includes(name), plain.join(","));
    }
  });
});

describe("completion — a dot on the last line of a method", () => {
  // `§` is the cursor. Each case is run twice: as written, where the dot is
  // the last thing before `end`, and with one more statement after it.
  const labelsAt = (marked: string): string[] => {
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const local: Ctx = {
      ws,
      resolver,
      yard: new YardRenderer(resolver),
      engine: ctx.engine,
    };
    const u = "file:///test/last_line.rb";
    const before = marked.slice(0, marked.indexOf("§")).split("\n");
    ws.indexFile(u, marked.replace("§", ""));
    return labelsOf(
      completion(local, u, {
        line: before.length - 1,
        character: before.at(-1)!.length,
      }),
    ).sort();
  };
  const withNext = (marked: string): string =>
    marked.replace("§\n", "§\n      later\n");

  const KID = (body: string) =>
    [
      "class Kid",
      "  def a; end",
      "  def self.make; end",
      "  def initialize",
      "    @k = Kid.new",
      "  end",
      "  def run",
      "    k = Kid.new",
      `    ${body}§`,
      "  end",
      "end",
      "",
    ].join("\n");

  const NESTED = (body: string) =>
    [
      "module Game",
      "  class Player",
      "    def hp; end",
      "  end",
      "  class Enemy < Player",
      "    def atk; end",
      "  end",
      "  module UI",
      "    class Player",
      "      def draw; end",
      "    end",
      "    def self.make",
      `      ${body}§`,
      "    end",
      "  end",
      "end",
      "class Player",
      "  def top; end",
      "end",
      "",
    ].join("\n");

  const COMPACT = (body: string) =>
    [
      "module Game",
      "  class Player",
      "    def hp; end",
      "  end",
      "end",
      "class Game::Enemy < Game::Player",
      "  def atk; end",
      "  def self.spawn; end",
      "  def more",
      "    e = Game::Enemy.new",
      `    ${body}§`,
      "  end",
      "end",
      "",
    ].join("\n");

  const EIGEN = (body: string) =>
    [
      "class Factory",
      "  def piece; end",
      "  class << self",
      "    def build; end",
      "    def make",
      "      f = Factory.new",
      `      ${body}§`,
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");

  const MODULE = (body: string) =>
    [
      "module Tools",
      "  def self.sharpen; end",
      "  def self.run",
      `    ${body}§`,
      "  end",
      "end",
      "",
    ].join("\n");

  const cases: [string, string, string[]][] = [
    ["class: self.", KID("self."), ["a", "initialize", "run"]],
    ["class: Kid.", KID("Kid."), ["make"]],
    ["class: @k.", KID("@k."), ["a", "initialize", "run"]],
    ["class: k.", KID("k."), ["a", "initialize", "run"]],
    ["class: k&.", KID("k&."), ["a", "initialize", "run"]],
    ["class: y = k.", KID("y = k."), ["a", "initialize", "run"]],
    ["class: puts k.", KID("puts k."), ["a", "initialize", "run"]],
    ["class: y = Kid.new(1).", KID("y = Kid.new(1)."), [
      "a",
      "initialize",
      "run",
    ]],
    ["class: y = (k).", KID("y = (k)."), ["a", "initialize", "run"]],
    ["nested: Enemy.new local", NESTED("p = Enemy.new; p."), ["atk", "hp"]],
    ["nested: lexical Player", NESTED("p = Player.new; p."), ["draw"]],
    ["nested: Game::Player", NESTED("p = Game::Player.new; p."), ["hp"]],
    ["nested: ::Player", NESTED("p = ::Player.new; p."), ["top"]],
    ["nested: self. in def self", NESTED("self."), ["make"]],
    ["compact: self.", COMPACT("self."), ["atk", "hp", "more"]],
    ["compact: e.", COMPACT("e."), ["atk", "hp", "more"]],
    ["compact: Game::Enemy.", COMPACT("Game::Enemy."), ["spawn"]],
    ["class << self: self.", EIGEN("self."), ["build", "make"]],
    ["class << self: f.", EIGEN("f."), ["piece"]],
    ["class << self: Factory.", EIGEN("Factory."), ["build", "make"]],
    ["module: self.", MODULE("self."), ["run", "sharpen"]],
    ["module: Tools.", MODULE("Tools."), ["run", "sharpen"]],
  ];

  for (const [name, marked, expected] of cases) {
    it(name, () => {
      assertEquals(labelsAt(withNext(marked)), expected);
      assertEquals(labelsAt(marked), expected);
    });
  }

  it("keeps the bare list of the enclosing class after `Kid::`", () => {
    const labels = labelsAt(KID("Kid::"));
    assert(labels.includes("Kid"));
    assert(labels.includes("a"));
  });

  it("completes a dot before `else`, `}` and a trailing comment", () => {
    const wrap = (lines: string[]) =>
      ["class Kid", "  def a; end", "  def run", ...lines, "  end", "end", ""]
        .join("\n");
    for (
      const lines of [
        ["    if a", "      self.§", "    else", "      1", "    end"],
        ["    [1].each { |x| self.§", "    }"],
        ["    self.§ # todo", "", "    # more"],
      ]
    ) {
      assertEquals(labelsAt(wrap(lines)), ["a", "run"], lines.join("/"));
    }
  });
});

describe("completion — a dot wherever the expression sits", () => {
  const CLASSES = [
    "class Player",
    "  def hp; end",
    "  # @return [Player]",
    "  def twin; end",
    "  def self.make; end",
    "end",
    "def tick args",
    "  pl = Player.new",
    "  @pl = Player.new",
    "",
  ].join("\n");

  /** Labels completed at `¦` in `body`, one or more lines of a method. */
  const complete = (body: string): string[] => {
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const local: Ctx = {
      ws,
      resolver,
      yard: new YardRenderer(resolver),
      engine: ctx.engine,
    };
    const before = CLASSES + "  " + body.slice(0, body.indexOf("¦"));
    const uri = "file:///test/anywhere.rb";
    ws.indexFile(uri, before + body.slice(body.indexOf("¦") + 1) + "\nend\n");
    const lines = before.split("\n");
    const pos = { line: lines.length - 1, character: lines.at(-1)!.length };
    return (completion(local, uri, pos) as { label: string }[]).map((i) =>
      i.label
    );
  };

  const completes = (bodies: string[], label = "hp") => {
    for (const body of bodies) {
      const labels = complete(body);
      assert(labels.includes(label), `${body}: ${labels.slice(0, 5)}`);
      // The receiver's methods only, not the bare-identifier list.
      assert(!labels.includes("tick"), `${body}: bare list`);
    }
  };

  it("completes after a dot with space before it", () => {
    completes([
      "pl .¦",
      "pl  &.¦",
      "pl . ¦",
      "pl .h¦",
      "x = pl .¦",
      "puts pl .¦",
      "x = { text: pl.twin() .¦ }",
      "(pl) .¦",
    ]);
    completes(["[1] .¦", "x = [1, 2] .¦"], "map");
    completes(["Player .¦"], "make");
    completes(["Geometry .¦", "Geometry\n  .¦"], "distance");
  });

  it("completes a chain continued with a leading dot", () => {
    completes([
      "pl\n  .¦",
      "pl\n.¦",
      "pl\n  &.¦",
      "pl\n  .h¦",
      "pl\n  .h¦\n  x = 1",
      "x = pl\n  .¦",
      "x = pl\n  .¦\n  y = 2",
      "pl # the player\n  .¦",
      "pl\n  # its twin\n  .¦",
      "pl\n  .twin\n  .¦",
      "pl\n  .twin\n  .h¦",
      "pl.twin()\n  .¦\n  .hp",
    ]);
    completes(["[1, 2]\n  .¦"], "map");
    completes(["pl.twin { 1 }\n  .¦"]);
  });

  it("completes nothing after a dot with no receiver", () => {
    for (
      const body of [
        // A blank line ends the statement above.
        "pl\n\n  .¦",
        "pl\n\n.¦",
        "x = .¦",
        "foo(pl, .¦)",
        "pl && .¦",
        "[1].each do\n    .¦\n  end",
      ]
    ) assertEquals(complete(body), [], body);
  });

  it("completes in a hash value", () => {
    completes([
      "x = { text: pl.¦ }",
      "x = {text:pl.¦}",
      "x = { text: pl&.¦ }",
      'x = { "a" => pl.¦ }',
      "x = { :a => pl.¦ }",
      "x = { text: pl.¦, y: 2 }",
      "x = { a: { b: pl.¦ } }",
      "x = [{ b: pl.¦ }]",
      "foo({ b: pl.¦ })",
      "args.outputs.labels << { x: 1, text: pl.¦ }",
      "x = {\n    text: pl.¦,\n    y: 2\n  }",
      "x = {\n    y: 2,\n    text: pl.¦ }",
      "x = { text: @pl.¦ }",
      "x = { text: pl.twin.¦ }",
      "x = { text: pl.twin().¦ }",
      "x = { text: pl.h¦ }",
    ]);
    completes(["x = { text: Player.¦ }"], "make");
    completes(["x = { text: [1].¦ }"], "map");
  });

  it("completes in an argument, keyword value or splat", () => {
    completes([
      "foo(pl.¦)",
      "foo(1, pl.¦, 2)",
      "foo 1, pl.¦",
      "foo(key: pl.¦)",
      "foo(1, key: pl.¦, b: 2)",
      "foo key: pl.¦",
      "foo(a: 1,\n    b: pl.¦)",
      "foo(*pl.¦)",
      "foo(**pl.¦)",
      "foo(&pl.¦)",
      "x = { a: 1, **pl.¦ }",
    ]);
  });

  it("completes in an array, interpolation, operator, block or ternary", () => {
    completes([
      "x = [1, pl.¦, 2]",
      'x = "a #{pl.¦} b"',
      'x = { t: "#{pl.¦}" }',
      "x = pl.¦",
      "x ||= pl.¦",
      "x = 1 + pl.¦",
      "x = pl.¦ + 1",
      "x = (1 + pl.¦) * 2",
      "x = a && pl.¦",
      "foo { pl.¦ }",
      "foo { |a| pl.¦ }",
      "x = -> { pl.¦ }",
      "foo do\n    pl.¦\n  end",
      "x = a ? pl.¦ : 2",
      "x = a ? 1 : pl.¦",
    ]);
  });

  it("does not take the argument of `yield(…).` as the receiver", () => {
    assert(!complete("x = { a: yield(pl).¦ }").includes("hp"));
  });
});
