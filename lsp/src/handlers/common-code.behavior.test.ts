// Everyday Ruby and DragonRuby: does the menu list what the receiver answers,
// and do completion and hover show its documentation? The working half is
// plain tests. What is wrong or missing is a KNOWN GAP, one claim each, listed
// in lsp/TEST_AUDIT.md under "Common code: completion and documentation".
import { describe, it } from "@std/testing/bdd";
import {
  assert,
  assertEquals,
  assertFalse,
  assertStringIncludes,
} from "@std/assert";

import {
  given,
  type Item,
  Kind,
  knownGap,
  type Scenario,
} from "../testing/scenario.ts";

const GAME = `
  module Movable
    # Moves by the current velocity.
    def move!
      @x += 1
    end
  end

  # Anything that lives in the world.
  class Entity
    include Movable
    # Horizontal position in pixels.
    attr_accessor :x
    # @return [Integer] remaining hit points
    attr_reader :hp

    # @param x [Numeric] left edge
    def initialize x
      @x = x
    end

    # The box used for collisions.
    # @return [Hash] x and y
    def rect
      { x: @x, y: 0 }
    end
  end

  # The hero.
  class Player < Entity
    attr_accessor :name

    # Finds a player.
    # @param name [String]
    # @return [Player, nil]
    def self.find name
    end

    # Picks up a weapon.
    # @param weapon [Weapon] what to hold
    # @param slot [Symbol] which hand
    # @return [Weapon]
    # @example
    #   player.equip sword
    def equip weapon, slot: :right
      @weapon = weapon
    end
  end

  class Weapon
    # Swings it.
    def swing
    end
  end
`;

/** `body` in `def tick args`, beside the game's classes. */
const tick = (body: string): Promise<Scenario> =>
  given({
    "app/game.rb": GAME,
    "app/main.rb": `def tick args\n${body}\nend\n`,
  });
const file = (main: string): Promise<Scenario> =>
  given({ "app/game.rb": GAME, "app/main.rb": main });

const doc = (item: Item | undefined): string =>
  item?.documentation?.value ?? "";

const offers = (s: Scenario, ...labels: string[]) => {
  const menu = s.complete();
  assertEquals(labels.filter((l) => !menu.has(l)), [], "missing rows");
};

const gap = (name: string, body: () => Promise<void>) =>
  it(`KNOWN GAP: ${name}`, knownGap(body));

describe("common code: what completes", () => {
  const cases: Record<string, [string, string[]]> = {
    "an array": ["items = []\nitems.‸", ["each", "map", "select", "first"]],
    "a number": ["n = 5\nn.‸", ["times", "abs", "frame_index"]],
    "an interpolated string": ['s = "hp #{1}"\ns.‸', ["upcase", "split"]],
    "a hash, its keys first": ["h = { hp: 3 }\nh.‸", ["hp", "each", "fetch"]],
    "an instance": ["pl = Player.new 1\npl.‸", ["equip", "rect", "move!"]],
    "an instance in interpolation": [
      'pl = Player.new 1\nputs "at #{pl.‸}"',
      ["equip", "x"],
    ],
    "safe navigation": ["pl = Player.new 1\npl&.‸", ["equip", "x"]],
    "an ivar set with ||=": ["@pl ||= Player.new 1\n@pl.‸", ["equip"]],
    "the subject of a case": [
      "pl = Player.new 1\ncase pl.‸\nwhen 1\nend",
      ["hp"],
    ],
    "an arm of a ternary": [
      "pl = Player.new 1\nz = pl ? pl.‸ : nil",
      ["equip"],
    ],
    "a call with @return": ["pl = Player.new 1\npl.equip(1).‸", ["swing"]],
    "args.outputs": ["args.outputs.‸", ["solids", "sprites", "labels"]],
    "args.inputs": ["args.inputs.‸", ["up", "mouse", "keyboard"]],
  };
  for (const [name, [body, labels]] of Object.entries(cases)) {
    it(name, async () => {
      const s = await tick(body);
      offers(s, ...labels);
      const [first] = s.complete().items;
      assert([Kind.Method, Kind.Field].includes(first.kind as 2 | 5));
    });
  }

  it("block parameters and destructured locals, bare", async () => {
    offers(
      await tick("h = {}\nh.each do |key, value|\n  a, b = 1, 2\n  ‸\nend"),
      "h",
      "key",
      "value",
      "a",
      "b",
    );
  });

  it("superclasses and mixins by name", async () => {
    const parent = (await file("class Boss < Ent‸\nend\n")).complete();
    assertEquals(parent.labels[0], "Entity");
    assertEquals(parent.items[0].kind, Kind.Class);
    const mixin = (await file("class Boss\n  include Mov‸\nend\n")).complete();
    assertEquals(mixin.labels[0], "Movable");
    assertEquals(mixin.items[0].kind, Kind.Module);
  });
});

describe("common code: what is documented", () => {
  it("a YARD method reads the same in completion, hover and signature help", async () => {
    const s = await tick("pl = Player.new 1\npl.equ‸ip 1, slot: :left");
    const item = s.complete().item("equip");
    assertEquals(item?.kind, Kind.Method);
    const text = doc(item);
    for (
      const part of [
        "Picks up a weapon.",
        "**Parameters**\n- `weapon` ([`Weapon`](",
        ") — what to hold\n- `slot` (`Symbol`) — which hand",
        "**Returns** ([`Weapon`](",
        "```ruby\nplayer.equip sword\n```",
      ]
    ) assertStringIncludes(text, part);
    assertEquals(
      s.hover(),
      `**Player#equip** — defined in app/game.rb\n\n---\n\n${text}`,
    );
    assertEquals(
      s.signature()?.label,
      "pl.equip(weapon: Weapon, slot: Symbol) → Weapon",
    );
  });

  it("a plain comment, lists and all, is the documentation", async () => {
    const s = await file(
      "# Draws it.\n#\n# - first\n# - second\ndef draw_all a\nend\ndraw‸_all 1\n",
    );
    const text = "Draws it.\n\n- first\n- second";
    assertEquals(doc(s.complete().item("draw_all")), text);
    assertEquals(
      s.hover(),
      `**draw_all** — defined in app/main.rb\n\n---\n\n${text}`,
    );
  });

  it("inherited, mixed-in, attr and class methods, and classes", async () => {
    const menu = (await tick("pl = Player.new 1\npl.‸")).complete();
    assertStringIncludes(doc(menu.item("rect")), "The box used for collisions");
    assertEquals(doc(menu.item("move!")), "Moves by the current velocity.");
    assertEquals(doc(menu.item("x")), "Horizontal position in pixels.");
    assertStringIncludes(
      (await tick("Player.fi‸nd 'a'")).hover()!,
      "**Player.find** — defined in app/game.rb\n\n---\n\nFinds a player.",
    );
    assertStringIncludes((await tick("Play‸er.new 1")).hover()!, "The hero.");
  });

  it("a documented engine method, on a chain and on a literal's class", async () => {
    assertEquals(
      (await tick("args.outputs.spri‸tes << {}")).hover(),
      "**args.outputs.sprites** — DragonRuby 7.25\n\nAdd sprites to the screen.",
    );
    const times = await tick("5.ti‸mes { |i| i }");
    const text = "Executes a block a number of times.";
    assertEquals(doc(times.complete().item("times")), text);
    assertEquals(
      times.hover(),
      `**Numeric#times** — DragonRuby 7.25\n\n${text}`,
    );
  });

  it("a parameter hovers with its @param line", async () => {
    const s = await file(
      "# @param n [Integer] how many\ndef go n\n  ‸n\nend\n",
    );
    assertStringIncludes(s.hover()!, "(`Integer`) how many");
  });
});

describe("common code: wrong answers", () => {
  gap("`[1].map { |x| x }.` is not a Hash", async () => {
    assertFalse(
      (await tick("[1].map { |x| x }.‸")).complete().has("each_pair"),
    );
  });
  gap("`h[:x]` hovers nothing of an unrelated class's `x`", async () => {
    assertFalse(
      (await tick("h = { x: 1 }\nh[:‸x]")).hover()?.includes("Entity#x"),
    );
  });
  gap("`h.x` on a hash is not `Entity#x`", async () => {
    assertFalse(
      (await tick("h = { x: 1 }\nh.‸x")).hover()?.includes("Entity#x"),
    );
  });
  gap("the key in `{ x: 1 }` is not `Entity#x`", async () => {
    assertFalse((await tick("h = { ‸x: 1 }")).hover()?.includes("Entity#x"));
  });
  gap("a word in a string is not a method", async () => {
    assertEquals((await tick("puts 'the equ‸ip'")).hover(), null);
  });
  gap("a word in a comment is not a method", async () => {
    assertEquals((await tick("# the equ‸ip")).hover(), null);
  });
  gap("a bare name is not documented by another class's method", async () => {
    const s = await file(
      "class Boss\n  attr_reader :hp\n  def go\n    h‸\n  end\nend\n",
    );
    assertEquals(doc(s.complete().item("hp")), "");
  });
  gap("`args.gtk.reset` documents the call, not the callback", async () => {
    assertStringIncludes(
      (await tick("args.gtk.res‸et")).hover()!,
      "Resets DragonRuby's internal state.",
    );
  });
});

// Patterns met in the engine's own samples, which all run: any warning on them
// is a false positive.
describe("common code: diagnostics", () => {
  it("everyday game code has none", async () => {
    const s = await file(`
      class Game
        attr_dr

        def tick
          state.foes ||= []
          state.foes << { x: 0, y: 0 } if inputs.up
          state.foes.reject! { |foe| foe.x > 1280 }
          near = state.foes.find { |foe| Geometry.distance(foe, state.hero) < 9 }
          outputs.labels << { x: 9, y: 9, text: "near: #{near&.x}" }
        rescue => err
          puts err.message
        end
      end

      def tick args
        $game ||= Game.new
        $game.args = args
        $game.tick‸
      end
    `);
    assertEquals(s.diagnostics(), []);
  });
  gap("a splat fills `Geometry.distance(*points)`", async () => {
    const s = await tick(
      "points = args.state.ends\nGeometry.distance(*points)‸",
    );
    assertEquals(s.diagnostics(), []);
  });
  gap("a method the engine defines with alias_method exists", async () => {
    assertEquals((await tick("Geometry.gap_between 1, 2‸")).diagnostics(), []);
  });
  gap("`Geometry.rect`, native and undocumented, exists", async () => {
    const s = await tick("Geometry.rect(x: 1, y: 1, w: 1, h: 1)‸");
    assertEquals(s.diagnostics(), []);
  });
  gap('`def id = raise "…"` is not a syntax error', async () => {
    const s = await file('class Scene\n  def id = raise "no id"‸\nend\n');
    assertEquals(s.diagnostics(), []);
  });
});

describe("common code: empty where Ruby has an answer", () => {
  const missing: Record<string, [string, string[]]> = {
    "a block parameter over an array": [
      "[Player.new(1)].each { |pl| pl.‸ }",
      ["equip"],
    ],
    "the index of `times`": ["5.times { |i| i.‸ }", ["abs"]],
    "an element by index": ["ps = [Player.new(1)]\nps[0].‸", ["equip"]],
    "`args.state.player` set with ||=": [
      "args.state.player ||= Player.new 1\nargs.state.player.‸",
      ["equip"],
    ],
    "`args.state.`, its assigned names": [
      "args.state.score ||= 0\nargs.state.‸",
      ["score"],
    ],
    "a local from arithmetic": ["w = 16 * 4\nw.‸", ["times"]],
    "an ivar from arithmetic": ["@w = 1280 / 2\n@w.‸", ["times"]],
    "a local from `map`": ["w = [1].map { |x| x }\nw.‸", ["each"]],
    "a local from a ternary": ["w = true ? 'a' : 'b'\nw.‸", ["upcase"]],
    "a local from a `[Player, nil]` call": [
      "pl = Player.find 'a'\npl&.‸",
      ["equip"],
    ],
    "a chain after `split`": ["'a b'.split.‸", ["each"]],
    "a range": ["(1..5).‸", ["each", "to_a"]],
    "a symbol": [":a.‸", ["to_proc"]],
    "`Math.`": ["Math.‸", ["sin", "sqrt"]],
    "`Kernel.`": ["Kernel.‸", ["tick_count"]],
    "`GTK.`": ["GTK.‸", ["write_file"]],
    "`DR.`": ["DR.‸", ["write_file"]],
    "`Layout.`": ["Layout.‸", ["rect"]],
    "`Layout::rect`": ["Layout::‸", ["rect"]],
    "`Grid.`": ["Grid.‸", ["allscreen_w"]],
    "a render target": ["args.outputs[:hud].‸", ["sprites"]],
    "Array's `reject!`, `append` and `clear`": [
      "items = []\nitems.‸",
      ["reject!", "append", "clear"],
    ],
    "`args.inputs.keyboard.`": ["args.inputs.keyboard.‸", ["key_down"]],
    "`args.outputs.sprites.`": ["args.outputs.sprites.‸", ["each"]],
    "a rescued error, bare": [
      "begin\n  go\nrescue => err\n  ‸\nend",
      ["err"],
    ],
    "a rescued error's methods": [
      "begin\n  go\nrescue => err\n  err.‸\nend",
      ["message"],
    ],
    "an exception class": [
      "begin\n  go\nrescue Stand‸\nend",
      ["StandardError"],
    ],
    "a `for` variable": ["for idx in [1]\n  id‸\nend", ["idx"]],
    "hash keys in `h[:`": ["h = { hp: 1 }\nh[:‸]", ["hp"]],
    "keywords": ["unl‸", ["unless"]],
  };
  for (const [name, [body, labels]] of Object.entries(missing)) {
    gap(name, async () => offers(await tick(body), ...labels));
  }
  gap("`attr_accessor` and `include` in a class body", async () =>
    offers(
      await file("class Boss\n  ‸\nend\n"),
      "attr_accessor",
      "include",
    ));
  gap("`outputs.` where it is an attr_accessor or a parameter", async () => {
    offers(
      await file(
        "class Boss\n  attr_accessor :outputs\n  def go\n    outputs.‸\n  end\nend\n",
      ),
      "sprites",
    );
    offers(await file("def go outputs\n  outputs.‸\nend\n"), "sprites");
  });
  gap("`state` bare under attr_dr", async () =>
    offers(
      await file("class Boss\n  attr_dr\n  def go\n    sta‸\n  end\nend\n"),
      "state",
    ));
  gap("`outputs` bare under attr_gtk", async () =>
    offers(
      await file("class Boss\n  attr_gtk\n  def go\n    outp‸\n  end\nend\n"),
      "outputs",
    ));
  gap("a `module_function` method on its module", async () =>
    offers(
      await file(
        "module Util\n  module_function\n  def twice v\n  end\nend\nUtil.‸\n",
      ),
      "twice",
    ));
});

describe("common code: documentation missing", () => {
  // `mruby `Array#select`` names the method again. It says nothing about it.
  const says = (item: Item | undefined) => {
    assert(item, "the row is listed");
    assertFalse(/^mruby `[^`]+`$/.test(doc(item)), doc(item));
  };
  const builtin: Record<string, [string, string]> = {
    "`items.select`": ["items = []\nitems.sel‸ect { |i| i }", "select"],
    "`name.upcase`": ["name = 'a'\nname.up‸case", "upcase"],
    "`h.fetch`": ["h = {}\nh.fe‸tch :a", "fetch"],
    "`pl.nil?`": ["pl = Player.new 1\npl.ni‸l?", "nil?"],
    "`puts`": ["pu‸ts 1", "puts"],
  };
  for (const [name, [body, label]] of Object.entries(builtin)) {
    gap(
      `${name} has a description in the menu`,
      async () => says((await tick(body)).complete().item(label)),
    );
    gap(`${name} hovers`, async () => {
      assert((await tick(body)).hover());
    });
  }
  gap("engine prose does not stop at `Invocation variants:`", async () => {
    assertStringIncludes(
      (await tick("Geometry.inter‸sect_rect? 1, 2")).hover()!,
      "returns whether they intersect",
    );
  });
  gap("`Player.new(` shows the parameters of a tagged initialize", async () => {
    assertEquals(
      (await tick("Entity.new(‸)")).signature()?.parameter,
      "x: Numeric",
    );
  });
  gap("`Player.new` hovers", async () => {
    assert((await tick("Player.ne‸w 1")).hover());
  });
  gap("a method row shows its parameters", async () => {
    const menu = (await tick("pl = Player.new 1\npl.‸")).complete();
    assertStringIncludes(menu.item("equip")?.detail ?? "", "slot:");
  });
  gap("a local hovers with its type", async () => {
    assertStringIncludes(
      (await tick("pl = Player.new 1\np‸l.x")).hover()!,
      "Player",
    );
  });
  gap("an ivar hovers with its type", async () => {
    assertStringIncludes(
      (await tick("@pl = Player.new 1\n@p‸l.x")).hover()!,
      "Player",
    );
  });
});

describe("common code: order", () => {
  gap("a class's own methods come before inherited ones", async () => {
    const menu = (await tick("pl = Player.new 1\npl.‸")).complete();
    assert(menu.ranks("equip", "x"), menu.top(8).join(" "));
  });
  gap("typing `pla` ranks the local `player` above `Player`", async () => {
    const menu = (await tick("player = Player.new 1\npla‸")).complete();
    assert(menu.ranks("player", "Player"), menu.top(3).join(" "));
  });
});
