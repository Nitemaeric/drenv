import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join, toFileUrl } from "@std/path";

import { Ruby } from "../ruby.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import { EngineIndex } from "../engine.ts";
import type { Ctx } from "./ctx.ts";
import { hover } from "./hover.ts";
import { definition, references } from "./navigation.ts";

let ruby: Ruby;
let base: string;
let engine: EngineIndex;

beforeAll(async () => {
  ruby = await Ruby.init();
  base = await Deno.makeTempDir({ prefix: "drenv-nav-" });
  engine = await EngineIndex.build(ruby, join(base, "no-engine"));
});

afterAll(async () => {
  await Deno.remove(base, { recursive: true }).catch(() => {});
});

const uri = (name: string) => toFileUrl(join(base, name)).href;

const ctxOf = (files: Record<string, string>): Ctx => {
  const ws = new Workspace(ruby);
  for (const [name, text] of Object.entries(files)) {
    ws.indexFile(uri(name), text);
  }
  const resolver = new Resolver(ws);
  return { ws, resolver, yard: new YardRenderer(resolver), engine };
};

const at = (text: string, needle: string, line: number) => ({
  line,
  character: text.split("\n")[line].indexOf(needle) + 1,
});

const NAV = [
  "class Base", // 0
  "  def hud", // 1
  "  end", // 2
  "end", // 3
  "", // 4
  "class Zoom < Base", // 5
  "  def tick args", // 6
  "    hud", // 7
  "    args.foo", // 8
  "  end", // 9
  "end", // 10
  "", // 11
  "class Other", // 12
  "  def hud", // 13
  "  end", // 14
  "end", // 15
].join("\n");

describe("definition", () => {
  it("jumps a parameter to its def line, not elsewhere", () => {
    const ctx = ctxOf({ "a.rb": NAV });
    const out = definition(ctx, uri("a.rb"), at(NAV, "args", 8));
    assertEquals(out.length, 1);
    assertEquals(out[0].uri, uri("a.rb"));
    assertEquals(out[0].range.start.line, 6);
  });

  it("reads `a` in an unspaced `a!=b`, and hovers it", () => {
    const src = [
      "def hp; end", // 0
      "def hp!; end", // 1
      "def tick", // 2
      "  hp!=0", // 3
      "  x.empty? ? hp! : 2", // 4
      "end", // 5
    ].join("\n");
    const ctx = ctxOf({ "a.rb": src });
    const lines = (pos: { line: number; character: number }) =>
      definition(ctx, uri("a.rb"), pos).map((l) => l.range.start.line);
    assertEquals(lines({ line: 3, character: 2 }), [0]);
    assertEquals(lines({ line: 4, character: 14 }), [1]);
    const shown = (hover(ctx, uri("a.rb"), { line: 3, character: 2 }) as {
      contents: { value: string };
    }).contents.value;
    assertStringIncludes(shown, "hp");
    assert(!shown.includes("hp!"), shown);
  });

  it("narrows a bare call through the superclass chain", () => {
    const ctx = ctxOf({ "a.rb": NAV });
    // Two `hud` defs exist (Base, Other); the call in Zoom#tick resolves to Base.
    const out = definition(ctx, uri("a.rb"), at(NAV, "hud", 7));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 1);
  });

  it("resolves a cross-file workspace def", () => {
    const ctx = ctxOf({
      "call.rb": "def tick args\n  spawn_enemy args\nend\n",
      "def.rb": "def spawn_enemy args\nend\n",
    });
    const out = definition(
      ctx,
      uri("call.rb"),
      at(
        "def tick args\n  spawn_enemy args\nend\n",
        "spawn_enemy",
        1,
      ),
    );
    assertEquals(out.length, 1);
    assertEquals(out[0].uri, uri("def.rb"));
    assertEquals(out[0].range.start.line, 0);
  });

  it("returns plain {uri, range} payloads, stripping Def extras", () => {
    const ctx = ctxOf({
      "call.rb": "def tick args\n  spawn_enemy args\nend\n",
      "def.rb": "# Spawns.\ndef spawn_enemy args\nend\n",
    });
    const out = definition(
      ctx,
      uri("call.rb"),
      at(
        "def tick args\n  spawn_enemy args\nend\n",
        "spawn_enemy",
        1,
      ),
    );
    assertEquals(Object.keys(out[0]).sort(), ["range", "uri"]);
    assert(!("container" in out[0]));
    assert(!("doc" in out[0]));
    assert(!("kind" in out[0]));
  });

  it("narrows a method call to the inferred receiver's class chain", () => {
    // Two `play` defs (Animation, Player); the call on an @anim typed to
    // Animation must resolve to Animation#play, not Player#play.
    const src = [
      "class Animation", // 0
      "  def play", // 1
      "  end", // 2
      "end", // 3
      "class Player", // 4
      "  def play", // 5
      "  end", // 6
      "end", // 7
      "class Scene", // 8
      "  def setup", // 9
      "    @anim = Animation.new", // 10
      "  end", // 11
      "  def tick", // 12
      "    @anim.play", // 13
      "  end", // 14
      "end", // 15
    ].join("\n");
    const ctx = ctxOf({ "s.rb": src });
    const out = definition(ctx, uri("s.rb"), at(src, "play", 13));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 1);
  });

  it("navigates to a singleton method def (def self.build)", () => {
    const src = [
      "class UI", // 0
      "  def self.build", // 1
      "  end", // 2
      "end", // 3
      "UI.build", // 4
    ].join("\n");
    const ctx = ctxOf({ "u.rb": src });
    const out = definition(ctx, uri("u.rb"), at(src, "build", 4));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 1);
  });

  it("returns nothing on whitespace", () => {
    const ctx = ctxOf({ "a.rb": NAV });
    assertEquals(definition(ctx, uri("a.rb"), { line: 4, character: 0 }), []);
  });

  it("resolves a bare constant only where lexical lookup reaches it", () => {
    const main = "module Main\n  def boot\n    Layout\n  end\nend\n";
    const ctx = ctxOf({
      "lib.rb":
        "module Conjuration\n  module UI\n    class Layout\n    end\n  end\nend\n",
      "main.rb": main,
    });
    // `Layout` inside Main sees Main::Layout / ::Layout — neither exists here,
    // so it must NOT jump to the unrelated Conjuration::UI::Layout.
    assertEquals(definition(ctx, uri("main.rb"), at(main, "Layout", 2)), []);
  });

  it("jumps a bare constant to its lexically-visible def", () => {
    const main =
      "module Main\n  class Layout\n  end\n  def boot\n    Layout\n  end\nend\n";
    const ctx = ctxOf({
      "lib.rb":
        "module Conjuration\n  module UI\n    class Layout\n    end\n  end\nend\n",
      "main.rb": main,
    });
    const out = definition(ctx, uri("main.rb"), at(main, "Layout", 4));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 1); // Main::Layout, not Conjuration's
  });

  it("jumps Player in compact class Game::Enemy to ::Player", () => {
    const src = [
      "module Game", // 0
      "  class Player", // 1
      "  end", // 2
      "end", // 3
      "class Player", // 4
      "end", // 5
      "class Game::Enemy", // 6
      "  def more", // 7
      "    Player.new", // 8
      "  end", // 9
      "end", // 10
    ].join("\n");
    const ctx = ctxOf({ "a.rb": src });
    const out = definition(ctx, uri("a.rb"), at(src, "Player", 8));
    assertEquals(out.map((l) => l.range.start.line), [4]);
  });

  it("narrows Foo::Bar.baz to Bar and resolves A::QUX lexically", () => {
    const src = [
      "module Foo",
      "  class Bar",
      "    def self.baz",
      "    end",
      "  end",
      "  def baz",
      "  end",
      "end",
      "class Bar",
      "  def baz",
      "  end",
      "end",
      "def tick",
      "  Foo::Bar.baz",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "q.rb": src });
    const call = src.split("\n").findIndex((l) => l.includes("Foo::Bar.baz"));
    const out = definition(ctx, uri("q.rb"), at(src, "baz", call));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 2);

    const consts = [
      "module A",
      "  class QUX",
      "  end",
      "end",
      "module B",
      "  class QUX",
      "  end",
      "end",
      "def tick",
      "  A::QUX",
      "end",
      "",
    ].join("\n");
    const cctx = ctxOf({ "c.rb": consts });
    const use = consts.split("\n").findIndex((l) => l.includes("A::QUX"));
    const q = definition(cctx, uri("c.rb"), at(consts, "QUX", use));
    assertEquals(q.length, 1);
    assertEquals(q[0].range.start.line, 1);
  });

  it("finds class Foo::Bar from the Bar in its name", () => {
    const src = [
      "module Foo",
      "end",
      "class Bar",
      "end",
      "class Foo::Bar",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "b.rb": src });
    const line = src.split("\n").findIndex((l) => l.includes("class Foo::Bar"));
    const out = definition(ctx, uri("b.rb"), at(src, "Bar", line));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, line);
  });

  it("narrows a bare Factory.build to Factory, as hover does", () => {
    const src = [
      "class Factory",
      "  def self.build",
      "  end",
      "end",
      "class Other",
      "  def self.build",
      "  end",
      "end",
      "Factory.build",
      "",
    ].join("\n");
    const ctx = ctxOf({ "f.rb": src });
    const line = src.split("\n").findIndex((l) => l.includes("Factory.build"));
    const out = definition(ctx, uri("f.rb"), at(src, "build", line));
    // Ruby calls Factory.build; hover names it. Other.build is not a target.
    assertEquals(out.map((l) => l.range.start.line), [1]);
    assertStringIncludes(
      (hover(ctx, uri("f.rb"), at(src, "build", line)) as {
        contents: { value: string };
      }).contents.value,
      "**Factory.build**",
    );
  });

  // `ruby` on the same source: Kid.new.walk is Talk#walk (last include wins
  // over the superclass's include); Kid.walk is Walk#walk (extend), and the
  // superclass's include does not reach the class side.
  const MRO = [
    "module Walk", // 0
    "  def walk; end", // 1
    "end", // 2
    "module Talk", // 3
    "  def walk; end", // 4
    "end", // 5
    "class Base", // 6
    "  include Walk", // 7
    "end", // 8
    "class Kid < Base", // 9
    "  include Talk", // 10
    "  extend Walk", // 11
    "end", // 12
    "k = Kid.new", // 13
    "k.walk", // 14
    "Kid.walk", // 15
    "class Kin < Kid", // 16
    "  def self.walk; end", // 17
    "end", // 18
    "Kin.walk", // 19
    "Kin.new.walk", // 20
  ].join("\n");

  it("jumps a typed receiver to the override Ruby calls, as hover names", () => {
    const ctx = ctxOf({ "mro.rb": MRO });
    const pos = at(MRO, "walk", 14);
    assertEquals(
      definition(ctx, uri("mro.rb"), pos).map((l) => l.range.start.line),
      [4],
    );
    const out = (hover(ctx, uri("mro.rb"), pos) as {
      contents: { value: string };
    }).contents.value;
    assertStringIncludes(out, "**Talk#walk**");
  });

  it("dispatches a constant receiver through extend before the superclass", () => {
    const ctx = ctxOf({ "mro.rb": MRO });
    const show = (line: number) => {
      const pos = at(MRO, "walk", line);
      const hov = (hover(ctx, uri("mro.rb"), pos) as {
        contents: { value: string };
      }).contents.value.split("\n")[0];
      const def = definition(ctx, uri("mro.rb"), pos).map((l) =>
        l.range.start.line
      );
      return { hov, def };
    };
    assertStringIncludes(show(15).hov, "**Walk#walk**");
    assertEquals(show(15).def, [1]);
    // Kin's own `def self.walk` wins over the inherited extend.
    assertStringIncludes(show(19).hov, "**Kin.walk**");
    assertEquals(show(19).def, [17]);
    assertStringIncludes(show(20).hov, "**Talk#walk**");
    assertEquals(show(20).def, [4]);
  });

  it("narrows (Foo::Bar).baz the same way as Foo::Bar.baz", () => {
    const src = [
      "module Foo",
      "  class Bar",
      "    def self.baz",
      "    end",
      "  end",
      "  def baz",
      "  end",
      "end",
      "class Bar",
      "  def baz",
      "  end",
      "end",
      "def tick",
      "  (Foo::Bar).baz",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "paren-scope.rb": src });
    const call = src.split("\n").findIndex((l) => l.includes("(Foo::Bar).baz"));
    const out = definition(ctx, uri("paren-scope.rb"), at(src, "baz", call));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 2);
  });

  it("keeps the instance method when a class method shares the name", () => {
    const src = [
      "class Animation",
      "  def play",
      "  end",
      "  def self.play",
      "  end",
      "end",
      "class Sprite",
      "  def tick",
      "    @anim = Animation.new",
      "    @anim.play",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "both-def.rb": src });
    const call = src.split("\n").findIndex((l) => l.includes("@anim.play"));
    const out = definition(ctx, uri("both-def.rb"), at(src, "play", call));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, 1);
  });

  it("keeps the class method on Foo::Bar.play when both defs exist", () => {
    const src = [
      "module Foo",
      "  class Bar",
      "    def play",
      "    end",
      "    def self.play",
      "    end",
      "  end",
      "  def play",
      "  end",
      "end",
      "def tick",
      "  Foo::Bar.play",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "scope-both.rb": src });
    const call = src.split("\n").findIndex((l) => l.includes("Foo::Bar.play"));
    const sing = src.split("\n").findIndex((l) => l.includes("def self.play"));
    const out = definition(ctx, uri("scope-both.rb"), at(src, "play", call));
    assertEquals(out.length, 1);
    assertEquals(out[0].range.start.line, sing);
  });

  it("narrows (R7Game)::R7Host.play to def self.play", () => {
    const src = [
      "module R7Game",
      "  class R7Host",
      "    def play",
      "    end",
      "    def self.play",
      "    end",
      "  end",
      "end",
      "def tick",
      "  (R7Game)::R7Host.play",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "paren-scope.rb": src });
    const call = src.split("\n").findIndex((l) =>
      l.includes("(R7Game)::R7Host.play")
    );
    const sing = src.split("\n").findIndex((l) => l.includes("def self.play"));
    const out = definition(ctx, uri("paren-scope.rb"), at(src, "play", call));
    assertEquals(out.map((loc) => loc.range.start.line), [sing]);
    const hostDef = src.split("\n").findIndex((l) =>
      l.includes("class R7Host")
    );
    const host = definition(
      ctx,
      uri("paren-scope.rb"),
      at(src, "R7Host", call),
    );
    assertEquals(host.map((loc) => loc.range.start.line), [hostDef]);
  });

  it("does not resolve Game::(Host)::Player as Game::Host::Player", () => {
    const src = [
      "module Game",
      "  def self.call(obj)",
      "  end",
      "  class Host",
      "    class Player",
      "      def self.play",
      "      end",
      "    end",
      "  end",
      "end",
      "class Player",
      "  def self.play",
      "  end",
      "end",
      "def tick",
      "  Game::(Host)::Player.play",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "call-path.rb": src });
    const line = src.split("\n").findIndex((l) =>
      l.includes("Game::(Host)::Player")
    );
    const out = definition(ctx, uri("call-path.rb"), at(src, "Player", line));
    assertEquals(out, []);
  });

  it("resolves a bare call inside class ((Bar))::Baz to that class", () => {
    const src = [
      "class Other",
      "  def extra",
      "  end",
      "end",
      "class Bar",
      "  class Baz",
      "    def from_baz",
      "    end",
      "  end",
      "end",
      "class ((Bar))::Baz",
      "  def extra",
      "  end",
      "  def tick",
      "    extra",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "paren-reopen.rb": src });
    const lines = src.split("\n");
    const bazExtra = lines.findIndex((line, i) =>
      line.trim() === "def extra" &&
      lines.slice(0, i).some((prev) => prev.includes("((Bar))::Baz"))
    );
    const call = lines.findIndex((line) => line.trim() === "extra");
    const out = definition(
      ctx,
      uri("paren-reopen.rb"),
      at(src, "extra", call),
    );
    assertEquals(out.map((loc) => loc.range.start.line), [bazExtra]);
    const shown = hover(ctx, uri("paren-reopen.rb"), at(src, "extra", call));
    assertStringIncludes(
      (shown as { contents?: { value?: string } })?.contents?.value ?? "",
      "**Bar::Baz#extra**",
    );
  });

  it("resolves Bar inside class :: Foo to Foo::Bar", () => {
    const src = [
      "module Game",
      "  class :: Foo",
      "    class Bar",
      "    end",
      "    def tick",
      "      Bar",
      "    end",
      "  end",
      "end",
      "class Bar",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "spaced-colon.rb": src });
    const lines = src.split("\n");
    const fooBar = lines.findIndex((line) => line.includes("class Bar"));
    const use = lines.findIndex((line) => line.trim() === "Bar");
    const out = definition(ctx, uri("spaced-colon.rb"), at(src, "Bar", use));
    assertEquals(out.map((loc) => loc.range.start.line), [fooBar]);
    const shown = hover(ctx, uri("spaced-colon.rb"), at(src, "Bar", use));
    assertStringIncludes(
      (shown as { contents?: { value?: string } })?.contents?.value ?? "",
      "**Foo::Bar**",
    );
  });

  it("resolves a bare call inside module ((Bar)) ::Baz to that module", () => {
    const src = [
      "class Baz",
      "  def extra",
      "  end",
      "  def from_baz",
      "  end",
      "end",
      "module Bar",
      "  module Baz",
      "    def from_baz",
      "    end",
      "  end",
      "end",
      "module ((Bar)) ::Baz",
      "  def extra",
      "  end",
      "  def tick",
      "    extra",
      "    from_baz",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "mod-paren-space.rb": src });
    const lines = src.split("\n");
    const extraDef = lines.findIndex((line, i) =>
      line.trim() === "def extra" &&
      lines.slice(0, i).some((prev) => prev.includes("((Bar)) ::Baz"))
    );
    const fromDef = lines.findIndex((line, i) =>
      line.trim() === "def from_baz" &&
      lines.slice(0, i).some((prev) => prev.startsWith("module Bar")) &&
      lines.slice(0, i).every((prev) => !prev.includes("((Bar))"))
    );
    const extraCall = lines.findIndex((line) => line.trim() === "extra");
    const fromCall = lines.findIndex((line) => line.trim() === "from_baz");
    const file = uri("mod-paren-space.rb");
    assertEquals(
      definition(ctx, file, at(src, "extra", extraCall)).map((loc) =>
        loc.range.start.line
      ),
      [extraDef],
    );
    assertStringIncludes(
      (hover(ctx, file, at(src, "extra", extraCall)) as {
        contents?: { value?: string };
      })?.contents?.value ?? "",
      "**Bar::Baz#extra**",
    );
    assertEquals(
      definition(ctx, file, at(src, "from_baz", fromCall)).map((loc) =>
        loc.range.start.line
      ),
      [fromDef],
    );
    assertStringIncludes(
      (hover(ctx, file, at(src, "from_baz", fromCall)) as {
        contents?: { value?: string };
      })?.contents?.value ?? "",
      "**Bar::Baz#from_baz**",
    );
  });

  it("inherits ping through class Host < (Foo::Bar) ::Baz", () => {
    const src = [
      "module Foo",
      "  class Bar",
      "    def ping",
      "    end",
      "    class Baz",
      "      def ping",
      "      end",
      "    end",
      "  end",
      "end",
      "class Host < (Foo::Bar) ::Baz",
      "  def tick",
      "    ping",
      "  end",
      "end",
      "",
    ].join("\n");
    const ctx = ctxOf({ "nest-super.rb": src });
    const lines = src.split("\n");
    const bazPing = lines.findIndex((line, i) =>
      line.trim() === "def ping" &&
      lines.slice(0, i).some((prev) => prev.includes("class Baz"))
    );
    const call = lines.findIndex((line) => line.trim() === "ping");
    const file = uri("nest-super.rb");
    assertEquals(
      definition(ctx, file, at(src, "ping", call)).map((loc) =>
        loc.range.start.line
      ),
      [bazPing],
    );
    assertStringIncludes(
      (hover(ctx, file, at(src, "ping", call)) as {
        contents?: { value?: string };
      })?.contents?.value ?? "",
      "**Foo::Bar::Baz#ping**",
    );
  });
});

describe("mixin order", () => {
  const src = [
    "module A; def m; end; end", // 0
    "module B; def m; end; end", // 1
    "module P; def m; end; end", // 2
    "class Pair; include A, B; end", // 3
    "class Wrap; prepend P; def m; end; end", // 4
    "class Ext; extend A, B; end", // 5
    "class Again; include A; include B; include A; end", // 6
    "Pair.new.m", // 7
    "Wrap.new.m", // 8
    "Ext.m", // 9
    "Again.new.m", // 10
    "",
  ].join("\n");

  it("hovers and jumps to the module Ruby calls", () => {
    // Ruby 3.4: A#m, P#m, A#m (singleton), B#m (the repeat include is a no-op).
    const ctx = ctxOf({ "mix.rb": src });
    for (
      const [line, want, defLine] of [
        [7, "**A#m**", 0],
        [8, "**P#m**", 2],
        [9, "**A#m**", 0],
        [10, "**B#m**", 1],
      ] as const
    ) {
      const pos = { line, character: src.split("\n")[line].length - 1 };
      assertStringIncludes(
        (hover(ctx, uri("mix.rb"), pos) as { contents?: { value?: string } })
          ?.contents?.value ?? "",
        want,
      );
      assertEquals(
        definition(ctx, uri("mix.rb"), pos).map((l) => l.range.start.line),
        [defLine],
        `line ${line}`,
      );
    }
  });
});

describe("a receiver whose whole chain lacks the method", () => {
  const src = [
    "module A", // 0
    "  module X", // 1
    "    def ax; end", // 2
    "  end", // 3
    "  module B", // 4
    "    module X", // 5
    "      def abx; end", // 6
    "    end", // 7
    "  end", // 8
    "end", // 9
    "module A::B", // 10
    "  class C", // 11
    "    include X", // 12
    "  end", // 13
    "end", // 14
    "class Other", // 15
    "  def only_other; end", // 16
    "end", // 17
    "class Kid; end", // 18
    "class K1 < GTK::Thing; end", // 19
    "class K2; include Missing; end", // 20
    "class K3; def method_missing(*a); end; end", // 21
    "class K4; NAMES.each { |n| define_method(n) { } }; end", // 22
    "class K5 < Hash; end", // 23
    "class K6 < Struct.new(*FIELDS); end", // 24
    "class Object; def everywhere; end; end", // 25
    "A::B::C.new.ax", // 26
    "Kid.new.only_other", // 27
    "Kid.only_other", // 28
    "K1.new.only_other", // 29
    "K2.new.only_other", // 30
    "K3.new.only_other", // 31
    "K4.new.only_other", // 32
    "K5.new.only_other", // 33
    "K6.new.only_other", // 34
    "thing.only_other", // 35
    "Kid.new.everywhere", // 36
    "A::B::C.new.abx", // 37
  ].join("\n");
  const show = (ctx: Ctx, line: number, word: string) =>
    (hover(ctx, uri("w.rb"), at(src, `.${word}`, line)) as {
      contents?: { value?: string };
    })?.contents?.value?.split("\n")[0] ?? null;
  const jump = (ctx: Ctx, line: number, word: string) =>
    definition(ctx, uri("w.rb"), {
      line,
      character: src.split("\n")[line].lastIndexOf(word) + 1,
    }).map((l) => l.range.start.line);

  it("names nothing when every class and module in the chain is known", () => {
    const ctx = ctxOf({ "w.rb": src });
    const hoverAt = (line: number, word: string) =>
      hover(ctx, uri("w.rb"), {
        line,
        character: src.split("\n")[line].lastIndexOf(word) + 1,
      });
    for (
      const [line, word] of [[26, "ax"], [27, "only_other"], [
        28,
        "only_other",
      ]] as const
    ) {
      assertEquals(hoverAt(line, word), null, `${line} ${word}`);
      assertEquals(jump(ctx, line, word), [], `${line} ${word}`);
    }
    // The method the chain does have still resolves.
    assertEquals(jump(ctx, 37, "abx"), [6]);
  });

  it("keeps the match by name when the chain has something the index cannot see", () => {
    const ctx = ctxOf({ "w.rb": src });
    // Engine superclass, unresolved include, method_missing, define_method
    // with a computed name, a core superclass, a Struct of computed members, an untyped receiver.
    for (const line of [29, 30, 31, 32, 33, 34, 35]) {
      assertEquals(jump(ctx, line, "only_other"), [16], `line ${line}`);
      assertStringIncludes(
        show(ctx, line, "only_other") ?? "",
        "Other#only_other",
        `line ${line}`,
      );
    }
    // A method the project puts on Object is on every object.
    assertEquals(jump(ctx, 36, "everywhere"), [25]);
  });
});

describe("methods a class gets from outside its body", () => {
  const HEAD = [
    "module Tools; def tool; end; end", // 0
    "class Other; def tool; end; def self.tool; end; def zap; end; end", // 1
    "class K; def own; end; end", // 2
    "k = K.new", // 3
  ];
  /** The rows `code`'s last line jumps to, and the title it hovers. */
  const ask = (code: string) => {
    const lines = [...HEAD, ...code.split("\n")];
    const ctx = ctxOf({ "w.rb": lines.join("\n") });
    const line = lines.length - 1;
    const pos = { line, character: lines[line].lastIndexOf(".") + 1 };
    const shown = hover(ctx, uri("w.rb"), pos) as {
      contents?: { value?: string };
    };
    return {
      rows: definition(ctx, uri("w.rb"), pos).map((l) => l.range.start.line),
      title: shown?.contents?.value?.match(/^\*\*(.*?)\*\*/)?.[1] ?? null,
    };
  };
  // Each row is where `method(:tool)` is in Ruby 3.4.
  const cases: [string, number, string][] = [
    ["include Tools\nk.tool", 0, "Tools#tool"],
    ["class Object; include Tools; end\nk.tool", 0, "Tools#tool"],
    ["class Module; def tool; end; end\nK.tool", 4, "Module#tool"],
    ["class Class; def tool; end; end\nK.tool", 4, "Class#tool"],
    ["def tool; end\nk.tool", 4, "tool"],
    ["K.include Tools\nk.tool", 0, "Tools#tool"],
    ["K.send(:include, Tools)\nk.tool", 0, "Tools#tool"],
    ["K.extend Tools\nK.tool", 0, "Tools#tool"],
    ["k.extend(Tools)\nk.tool", 0, "Tools#tool"],
    ["def wire(x) = x.extend(Tools)\nwire(k)\nk.tool", 0, "Tools#tool"],
    ["K.class_eval do\ndef tool; end\nend\nk.tool", 5, "K#tool"],
    ["K.instance_eval do\ndef tool; end\nend\nK.tool", 5, "K.tool"],
    ["Object.class_eval do\ndef tool; end\nend\nk.tool", 5, "Object#tool"],
    ["def K.tool; end\nK.tool", 4, "K.tool"],
    ["class << K\ndef tool; end\nend\nK.tool", 5, "K.tool"],
    ["def k.tool; end\nk.tool", 4, "tool"],
    ["K.send(:define_method, :tool) { }\nk.tool", 4, "K#tool"],
    ["K.attr_accessor :tool\nk.tool", 4, "K#tool"],
    ['class K; attr_reader "tool"; end\nk.tool', 4, "K#tool"],
    ["class K; self.attr_reader :tool; end\nk.tool", 4, "K#tool"],
    ["class K; alias tool own; end\nk.tool", 4, "K#tool"],
    [
      "class Base; module Help; def tool; end; end; end\n" +
      "class Kid < Base; include Help; end\nKid.new.tool",
      4,
      "Base::Help#tool",
    ],
    ["include Tools\n[1].tool", 0, "Tools#tool"],
    ["Array.include Tools\n[1].tool", 0, "Tools#tool"],
  ];
  for (const [code, row, title] of cases) {
    it(`are found: ${code.replaceAll("\n", "; ")}`, () => {
      assertEquals(ask(code), { rows: [row], title });
    });
  }

  it("match by name when a name or a module is not written out", () => {
    for (
      const code of [
        "class K; include MODS[0]; end",
        "T = Tools\nK.include T",
        "class K; attr_reader(*FIELDS); end",
        "K.define_method(name) { }",
        "K.class_eval(source)",
        "def make(x, n) = x.define_method(n) { }",
        "module Macro; def prop(n) = define_method(n) { }; end\n" +
        "class K; extend Macro; end",
      ]
    ) {
      assert(ask(`${code}\nk.tool`).rows.includes(1), code);
    }
  });

  it("are not taken from code about another class, or from no code", () => {
    for (
      const code of [
        "Other.include Tools",
        "class Other; define_method(name) { }; end",
        "Other.class_eval(source)",
        "class K; class << self; include Tools; end; end",
        "class K; class << self; attr_accessor :tool; end; end",
        "class K; # every alias is included here\nend",
        'class K; def label = "delegate"; end',
      ]
    ) {
      const { rows } = ask(`${code}\nk.zap`);
      assertEquals(rows, [], code);
    }
  });
});

describe("a receiver of a core class", () => {
  const src = [
    "class Square", // 0
    "  attr_accessor :x", // 1
    "  def clear; end", // 2
    "  def to_s; end", // 3
    "  def size; end", // 4
    "  def patched; end", // 5
    "end", // 6
    "class Other", // 7
    "  def size; end", // 8
    "end", // 9
    "class Array", // 10
    "  def patched; end", // 11
    "  def self.build; end", // 12
    "end", // 13
    "h = { x: 1 }", // 14
    "h.x", // 15
    "[].clear", // 16
    "n = 5", // 17
    "n.to_s", // 18
    '"x".size', // 19
    "[].patched", // 20
    "thing.clear", // 21
    "Array.build", // 22
    "sq = Square.new", // 23
    "sq.size", // 24
  ].join("\n");
  const jump = (line: number, end = false) => {
    const text = src.split("\n")[line];
    return definition(ctxOf({ "core.rb": src }), uri("core.rb"), {
      line,
      character: end ? text.length : text.lastIndexOf(".") + 1,
    }).map((l) => l.range.start.line);
  };

  it("does not jump to a same-named method of a project class", () => {
    for (const line of [15, 16, 18, 19]) {
      assertEquals(jump(line), [], `${line}`);
    }
  });

  it("jumps to a method the project adds to the core class", () => {
    assertEquals(jump(20), [11]);
    assertEquals(jump(22), [12]);
  });

  it("still matches by name when the receiver does not type", () => {
    assertEquals(jump(21), [2]);
  });

  it("reads the receiver with the cursor just past the name", () => {
    assertEquals(jump(24, true), [4]);
    for (const line of [15, 16, 18, 19]) {
      assertEquals(jump(line, true), [], `${line}`);
    }
  });
});

describe("definition on new", () => {
  const src = [
    "class Base; def initialize(a = 1); end; end", // 0
    "class Kid < Base; def self.make; new(2); end; end", // 1
    "class Own; def self.new(b); end; def initialize; end; end", // 2
    "class Bare; end", // 3
    "class Other; def new; end; def initialize; end; end", // 4
    "Base.new(1)", // 5
    "Kid.new", // 6
    "Own.new(1)", // 7
    "Bare.new", // 8
    "Kid.new.new", // 9
  ].join("\n");

  it("jumps to the initialize it runs, or the class's own new", () => {
    const ctx = ctxOf({ "n.rb": src });
    for (
      const [line, want] of [
        [1, [0]],
        [5, [0]],
        [6, [0]],
        [7, [2]],
        [8, []],
        [9, []],
      ] as const
    ) {
      const pos = {
        line,
        character: src.split("\n")[line].lastIndexOf("new") + 1,
      };
      const rows = definition(ctx, uri("n.rb"), pos)
        .map((l) => l.range.start.line);
      assertEquals(rows, [...want], `line ${line}`);
    }
  });
});

describe("a receiver whose class a tag declares", () => {
  const HEAD = [
    "class Entity; def update; end; end", // 0
    "class Boss < Entity; def roar; end; end", // 1
    "class Imp < Entity; def hiss; end; end", // 2
    "class Bat < Entity; def hiss; end; end", // 3
    "class Other; def roar; end; def hiss; end; def code; end; end", // 4
    "class GameError < StandardError; def code; end; end", // 5
    "class Grid < Array; def cell; end; end", // 6
    "# @return [Entity]", // 7
    "def spawn; end", // 8
  ];
  const ask = (code: string, word: string) => {
    const src = [...HEAD, ...code.split("\n")].join("\n");
    const ctx = ctxOf({ "w.rb": src });
    const before = src.slice(0, src.lastIndexOf(`.${word}`) + 1).split("\n");
    const pos = {
      line: before.length - 1,
      character: before.at(-1)!.length,
    };
    const shown = hover(ctx, uri("w.rb"), pos) as {
      contents?: { value?: string };
    };
    return {
      rows: definition(ctx, uri("w.rb"), pos).map((l) => l.range.start.line),
      hover: shown?.contents?.value?.split(" — ")[0] ?? null,
    };
  };

  it("has the methods of its subclasses too", () => {
    for (
      const code of [
        "e = spawn\ne.roar",
        "# @param e [Entity]\ndef poke(e)\n  e.roar\nend",
        "class W\n  # @param e [Entity]\n  def initialize(e)\n    @e = e\n" +
        "  end\n  def t\n    @e.roar\n  end\nend",
        "args.state.e = spawn\nargs.state.e.roar",
      ]
    ) {
      assertEquals(ask(code, "roar"), { rows: [1], hover: "**Boss#roar**" });
    }
    assertEquals(ask("e = spawn\ne.hiss", "hiss"), {
      rows: [2, 3],
      hover: "**hiss**",
    });
    assertEquals(ask("# @param g [Array]\ndef f(g)\n  g.cell\nend", "cell"), {
      rows: [6],
      hover: "**Grid#cell**",
    });
  });

  it("is a base class for a rescued error", () => {
    assertEquals(ask("begin\n  x\nrescue => e\n  e.code\nend", "code"), {
      rows: [5],
      hover: "**GameError#code**",
    });
  });

  it("is exact when the value is built in sight", () => {
    for (
      const code of [
        "e = Entity.new\ne.roar",
        "@e = Entity.new\n@e.roar",
        "e = spawn\ne.code",
      ]
    ) {
      const word = code.slice(code.lastIndexOf(".") + 1);
      assertEquals(ask(code, word), { rows: [], hover: null }, code);
    }
  });
});

describe("value constants", () => {
  const src = [
    "LIMIT = 9", // 0
    "class Kid", // 1
    "  # Most kids.", // 2
    "  MAX = 3", // 3
    "  Point = Struct.new(:x, :y)", // 4
    "  def run", // 5
    "    pt = Point.new(MAX, LIMIT)", // 6
    "    pt", // 7
    "  end", // 8
    "end", // 9
    "Kid::MAX", // 10
    "MAX", // 11
    "",
  ].join("\n");
  const shown = (ctx: Ctx, pos: { line: number; character: number }) =>
    (hover(ctx, uri("consts.rb"), pos) as { contents?: { value?: string } })
      ?.contents
      ?.value ?? "";

  it("hovers and jumps to a constant assigned in a class body", () => {
    const ctx = ctxOf({ "consts.rb": src });
    for (
      const [needle, line, want, defLine] of [
        ["MAX", 6, "**Kid::MAX**", 3],
        ["Point", 6, "**Kid::Point**", 4],
        ["LIMIT", 6, "**LIMIT**", 0],
        ["MAX", 10, "**Kid::MAX**", 3],
      ] as const
    ) {
      const pos = at(src, needle, line);
      assertStringIncludes(shown(ctx, pos), want);
      assertEquals(
        definition(ctx, uri("consts.rb"), pos).map((loc) =>
          loc.range.start.line
        ),
        [defLine],
        `${needle} on line ${line}`,
      );
    }
    assertStringIncludes(shown(ctx, at(src, "MAX", 6)), "Most kids.");
  });

  it("finds a qualified constant in the named scope's ancestors", () => {
    // Ruby: Game::Enemy::LIMIT -> 9 (from Player), UsesMix::MC -> 5 (from an
    // include), Game::Enemy::Inner is Player's nested class.
    const qsrc = [
      "module Game", // 0
      "  class Player", // 1
      "    LIMIT = 9", // 2
      "    class Inner; end", // 3
      "  end", // 4
      "  class Enemy < Player; end", // 5
      "end", // 6
      "module Mixc; MC = 5; end", // 7
      "class UsesMix; include Mixc; end", // 8
      "Game::Enemy::LIMIT", // 9
      "UsesMix::MC", // 10
      "Game::Enemy::Inner", // 11
      "",
    ].join("\n");
    const ctx = ctxOf({ "qual.rb": qsrc });
    for (
      const [line, want, defLine] of [
        [9, "**Game::Player::LIMIT**", 2],
        [10, "**Mixc::MC**", 7],
        [11, "**Game::Player::Inner**", 3],
      ] as const
    ) {
      const pos = { line, character: qsrc.split("\n")[line].length - 1 };
      assertStringIncludes(
        (hover(ctx, uri("qual.rb"), pos) as { contents?: { value?: string } })
          ?.contents?.value ?? "",
        want,
      );
      assertEquals(
        definition(ctx, uri("qual.rb"), pos).map((l) => l.range.start.line),
        [defLine],
        `line ${line}`,
      );
    }
  });

  it("does not reach a nested constant from outside its namespace", () => {
    const ctx = ctxOf({ "consts.rb": src });
    assertEquals(definition(ctx, uri("consts.rb"), at(src, "MAX", 11)), []);
  });
});

describe("references", () => {
  it("scopes a local's references to its method", () => {
    const src = [
      "def one x", // 0
      "  x + 1", // 1
      "end", // 2
      "def two x", // 3
      "  x + 2", // 4
      "end", // 5
    ].join("\n");
    const ctx = ctxOf({ "a.rb": src });
    const out = references(ctx, uri("a.rb"), { line: 1, character: 2 });
    assertEquals(out.length, 2);
    assert(out.every((r) => r.uri === uri("a.rb")));
    assert(out.every((r) => r.range.start.line <= 2));
  });

  it("finds a workspace def's call sites across files", () => {
    const ctx = ctxOf({
      "a.rb": "def helper\nend\nhelper\n",
      "b.rb": "helper\n",
    });
    const out = references(
      ctx,
      uri("a.rb"),
      at("def helper\nend\nhelper\n", "helper", 2),
    );
    assertEquals(out.length, 3);
    const uris = new Set(out.map((r) => r.uri));
    assert(uris.has(uri("a.rb")));
    assert(uris.has(uri("b.rb")));
  });

  it("finds a name that ends in ?", () => {
    const src = "def empty?\nend\nempty?\n";
    const ctx = ctxOf({ "a.rb": src });
    const out = references(ctx, uri("a.rb"), at(src, "empty?", 2));
    assertEquals(out.length, 2);
  });

  it("returns nothing on whitespace", () => {
    const ctx = ctxOf({ "a.rb": NAV });
    assertEquals(references(ctx, uri("a.rb"), { line: 4, character: 0 }), []);
  });
});

describe("references — names and operators", () => {
  /** `line:start-end` of every reference to `needle` on `line`. */
  const refs = (ctx: Ctx, src: string, needle: string, line: number) =>
    references(ctx, uri("r.rb"), {
      line,
      character: src.split("\n")[line].indexOf(needle),
    }).map((l) =>
      `${l.range.start.line}:${l.range.start.character}-${l.range.end.character}`
    );
  const lines = (out: string[]) => out.map((s) => Number(s.split(":")[0]));
  const check = (src: string, needle: string, line: number) =>
    lines(refs(ctxOf({ "r.rb": src }), src, needle, line));

  const NAMES = [
    "class N", // 0
    "  def name; end", // 1
    "  def name?; end", // 2
    "  def name!; end", // 3
    "  def name=(v); end", // 4
    "end", // 5
    "n.name", // 6
    "n.name?", // 7
    "n.name!", // 8
    "n.name = 1", // 9
    "n.name=(2)", // 10
    "n.name += 1", // 11
    "n.name, other = 1, 2", // 12
    "send(:name=, 3)", // 13
    "n.name!=n", // 14
  ].join("\n");

  it("finds an operator's references from `+=`, `a[0] +=` and `&:+`", () => {
    const src = [
      "class V", // 0
      "  def +(o); end", // 1
      "end", // 2
      "v + 1", // 3
      "v += 2", // 4
      "a[0] += 3", // 5
      "[v].reduce(&:+)", // 6
      "v ||= 4", // 7
    ].join("\n");
    const plus = [1, 3, 4, 5, 6];
    assertEquals(check(src, "+", 3), plus); // already worked
    assertEquals(check(src, "+=", 4), plus);
    assertEquals(check(src, "=", 4), plus); // the `=` of `+=`
    assertEquals(check(src, "+=", 5), plus);
    assertEquals(check(src, "+)", 6), plus);
    assertEquals(check(src, ":+", 6), plus);
    // `||=` is control flow, not a method.
    assertEquals(check(src, "||=", 7), []);
  });

  it("keeps name, name?, name! and name= apart", () => {
    assertEquals(check(NAMES, "name", 1), [1, 6, 11, 14]);
    assertEquals(check(NAMES, "name?", 2), [2, 7]);
    assertEquals(check(NAMES, "name!", 3), [3, 8]);
    for (const line of [4, 9, 10, 12, 13]) {
      assertEquals(check(NAMES, "name", line), [4, 9, 10, 11, 12, 13]);
    }
    // `n.name!=n` is `!=`, so the cursor on it names `name`.
    assertEquals(check(NAMES, "name", 14), [1, 6, 11, 14]);
  });

  it("counts attr_writer and attr_accessor as definitions of name=", () => {
    const src = [
      "class A", // 0
      "  attr_reader :hp", // 1
      "  attr_writer :hp", // 2
      "  attr_accessor :hp", // 3
      "end", // 4
      "a.hp = 1", // 5
    ].join("\n");
    assertEquals(check(src, "hp", 5), [2, 3, 5]);
  });

  it("keeps an unspaced assignment as a use of a local", () => {
    const src = "def go\n  total=0\n  total!=1\n  total\nend\n";
    assertEquals(check(src, "total", 3), [1, 2, 3]);
  });

  it("matches a global exactly, punctuation included", () => {
    const src = "$score = 1\n$scores = 2\nputs $score\nputs $!, $!\n";
    assertEquals(check(src, "score", 0), [0, 2]);
    assertEquals(check(src, "!", 3), [3, 3]);
  });

  const OPS = [
    "class V", // 0
    "  def +(o); end", // 1
    "  def -(o); end", // 2
    "  def -@; end", // 3
    "  def |(o); end", // 4
    "  def [](i); end", // 5
    "  def []=(i, v); end", // 6
    "  def <=>(o); end", // 7
    "  def ==(o); end", // 8
    "  def !; end", // 9
    "  def *(o); end", // 10
    "  alias plus +", // 11
    "end", // 12
    "a + b # + in a comment", // 13
    "a.+(b)", // 14
    "a += 1", // 15
    "[1].inject(:+)", // 16
    "each { |x| x | 1 }", // 17
    "a - -b", // 18
    "a -= -1", // 19
    "a[0]", // 20
    "a[0] = 1", // 21
    "a[0] += 1", // 22
    "a <=> b", // 23
    "a == b || a === b", // 24
    "!a && not_this", // 25
    "puts(*a, a * b, a ** b)", // 26
    'x = "+ | [] <=>"', // 27
  ].join("\n");

  it("finds an operator's definitions and call sites only", () => {
    assertEquals(check(OPS, "+", 1), [1, 11, 13, 14, 15, 16, 22]);
    assertEquals(check(OPS, "|", 4), [4, 17]);
    assertEquals(check(OPS, "<=>", 7), [7, 23]);
    assertEquals(check(OPS, "==", 8), [8, 24]);
    assertEquals(check(OPS, "!", 9), [9, 25]);
    assertEquals(check(OPS, "*", 10), [10, 26]);
    assertEquals(check(OPS, "[]", 5), [5, 20, 22]);
    assertEquals(check(OPS, "[]=", 6), [6, 21, 22]);
  });

  it("separates binary minus from unary minus", () => {
    assertEquals(check(OPS, "-", 2), [2, 18, 19]);
    assertEquals(check(OPS, "-@", 3), [3, 18]);
    assertEquals(check(OPS, "-b", 18), [3, 18]);
  });

  it("ranges each operator hit over the operator", () => {
    const ctx = ctxOf({ "r.rb": OPS });
    const out = refs(ctx, OPS, "+", 1);
    assertEquals(out, [
      "1:6-7",
      "11:13-14",
      "13:2-3",
      "14:2-3",
      "15:2-3",
      "16:12-13",
      "22:5-6",
    ]);
  });

  it("returns nothing for control-flow operators", () => {
    assertEquals(check(OPS, "||", 24), []);
    assertEquals(check(OPS, "&&", 25), []);
  });

  it("does not count empty? as a reference to empty", () => {
    const src = "def empty; end\ndef empty?; end\nempty\nempty?\n";
    assertEquals(check(src, "empty", 2), [0, 2]);
    assertEquals(check(src, "empty", 3), [1, 3]);
  });
});
