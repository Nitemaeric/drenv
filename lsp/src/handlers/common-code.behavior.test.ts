// Everyday Ruby and DragonRuby: does the menu list what the receiver answers,
// and do completion and hover show its documentation? The working half is
// plain tests. What is missing is a KNOWN GAP, one claim each, listed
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
    "`args.state.player` set with ||=": [
      "args.state.player ||= Player.new 1\nargs.state.player.‸",
      ["equip"],
    ],
    "`args.state.`, its assigned names": [
      "args.state.score ||= 0\nargs.state.‸",
      ["score"],
    ],
    "`Kernel.`": ["Kernel.‸", ["tick_count"]],
    "`GTK.`": ["GTK.‸", ["write_file"]],
    "`DR.`": ["DR.‸", ["write_file"]],
    "`Layout.`": ["Layout.‸", ["rect"]],
    "`Layout::rect`": ["Layout::‸", ["rect"]],
    "`Grid.`": ["Grid.‸", ["allscreen_w"]],
    "a render target": ["args.outputs[:hud].‸", ["sprites"]],
    "`args.inputs.keyboard.`": ["args.inputs.keyboard.‸", ["key_down"]],
    "`args.outputs.sprites.`": ["args.outputs.sprites.‸", ["each"]],
    "a block parameter over an array": [
      "[Player.new(1)].each { |pl| pl.‸ }",
      ["equip"],
    ],
    "the index of `times`": ["5.times { |i| i.‸ }", ["abs"]],
    "an element by index": ["ps = [Player.new(1)]\nps[0].‸", ["equip"]],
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
    "Array's `reject!`, `append` and `clear`": [
      "items = []\nitems.‸",
      ["reject!", "append", "clear"],
    ],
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
    "keywords": ["unl‸", ["unless"]],
  };
  for (const [name, [body, labels]] of Object.entries(cases)) {
    it(name, async () => {
      const s = await tick(body);
      offers(s, ...labels);
      const [first] = s.complete().items;
      const kinds: number[] = /\.‸|::‸/.test(body)
        ? [Kind.Method, Kind.Field]
        : [Kind.Variable, Kind.Class, Kind.Keyword];
      assert(kinds.includes(first.kind as number), first.label);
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

describe("common code: hash keys in `h[:`", () => {
  const keys = (menu: { items: Item[] }) =>
    menu.items.filter((i) => i.kind === Kind.Field).map((i) => i.label);
  const H = 'h = { hp: 1, :mp => 2, "name" => 3, "a b": 4 }\n';

  it("closed, unclosed, half typed, and in a longer line", async () => {
    for (const at of ["h[:‸]", "h[:‸", "x = h[:‸] + 1", "puts(h[:‸])"]) {
      assertEquals((await tick(H + at)).complete().labels, ["hp", "mp"], at);
    }
    assertEquals((await tick(`${H}h[:m‸]`)).complete().labels[0], "mp");
    const s = await tick(`${H}‸`);
    s.type("h[:");
    assertEquals(s.complete().labels, ["hp", "mp"]);
    s.type("m");
    assertEquals(s.complete().labels[0], "mp");
  });
  it("replaces only what is typed after the colon", async () => {
    const s = await tick(`${H}h[:m‸]`);
    assertEquals(s.complete().item("mp")?.textEdit, {
      range: {
        start: { line: 2, character: 3 },
        end: { line: 2, character: 4 },
      },
      newText: "mp",
    });
  });
  it("of an ivar and of a hash in `args.state`", async () => {
    assertEquals(
      keys((await tick("@h = { hp: 1 }\n@h[:‸]")).complete()),
      ["hp"],
    );
    assertEquals(
      keys(
        (await tick(
          "args.state.foe = { hp: 1 }\nargs.state.foe[:‸]",
        )).complete(),
      ),
      ["hp"],
    );
  });
  it("nothing where the receiver has no known keys", async () => {
    for (const at of ["h = {}\nh[:‸]", "foo[:‸]", "args.outputs[:‸]"]) {
      assertEquals((await tick(at)).complete().labels, [], at);
    }
  });
  it("a list that holds a symbol is not a key", async () => {
    for (const at of ["x = [:hp‸]", "puts [:hp‸]", "h ? [:hp‸] : 1"]) {
      assertEquals(keys((await tick(H + at)).complete()), [], at);
    }
  });
});

describe("common code: class bodies", () => {
  const BODY = ["attr_accessor", "attr_reader", "include", "extend", "private"];

  it("list what a class body calls, first of what Ruby gives", async () => {
    for (
      const source of [
        "class Boss\n  ‸\nend\n",
        "class Boss < Entity\n  include Movable\n  ‸\n  def go\n  end\nend\n",
        "module Util\n  ‸\nend\n",
        "class Boss\n  class << self\n    ‸\n  end\nend\n",
      ]
    ) {
      const s = await file(source);
      offers(s, ...BODY, "define_method", "alias_method", "const_get");
      assert(s.complete().ranks("attr_accessor", "puts"), source);
      assert(s.complete().ranks("attr_accessor", "const_get"), source);
    }
    const typed = await file("class Boss\n  attr_a‸\nend\n");
    assertEquals(typed.complete().filtered("attr_a")[0], "attr_accessor");
  });
  it("only a module has `module_function`, only a class `new`", async () => {
    const cls = (await file("class Boss\n  ‸\nend\n")).complete();
    assert(cls.has("new"));
    assertFalse(cls.has("module_function"));
    const mod = (await file("module Util\n  ‸\nend\n")).complete();
    assert(mod.has("module_function"));
    assertFalse(mod.has("new"));
  });
  it("a class method can call them, and `new`", async () => {
    offers(
      await file("class Boss\n  def self.make\n    ‸\n  end\nend\n"),
      "new",
      "name",
      "define_method",
    );
  });
  it("an instance method, the top level and a name being given cannot", async () => {
    for (
      const source of [
        "class Boss\n  def go\n    ‸\n  end\nend\n",
        "def go\n  ‸\nend\n",
        "‸\n",
        "class Boss < ‸\nend\n",
        "class Boss\n  def a‸\n  end\nend\n",
      ]
    ) {
      const menu = (await file(source)).complete();
      for (const name of [...BODY, "attr_dr", "const_get"]) {
        assertFalse(menu.has(name), `${name}: ${source}`);
      }
    }
  });
  it("DragonRuby's own macros, with the engine's words on them", async () => {
    const menu = (await file("class Boss\n  attr_‸\nend\n")).complete();
    assertStringIncludes(doc(menu.item("attr_dr")), "adds DragonRuby's");
    assertStringIncludes(doc(menu.item("attr_sprite")), "render a sprite");
    assert(menu.has("attr_gtk"));
    const bare = await given("class Boss\n  attr_‸\nend\n", {
      engine: false,
    });
    assertFalse(bare.complete().has("attr_dr"));
    offers(bare, "attr_accessor");
  });
  it("the project's own names come first", async () => {
    const menu = (await file(
      "class Boss\n  def self.attr_health\n  end\n  attr_‸\nend\n",
    )).complete();
    assertEquals(menu.labels[0], "attr_health");
  });
  it("`private` says that it does nothing there", async () => {
    const menu = (await file("class Boss\n  pri‸\nend\n")).complete();
    assertStringIncludes(doc(menu.item("private")), "does not hide");
  });
});

describe("common code: `module_function`", () => {
  const util = (body: string, call: string) =>
    file(
      `module Util\n  # Doubles it.\n  # @return [String]\n  def twice v\n  end\n  def once\n  end\n${body}\nend\n${call}\n`,
    );

  it("a method named to it is on the module, and stays in it", async () => {
    for (
      const body of [
        "  module_function :twice",
        "  module_function :once, :twice",
        "  module_function(:twice)",
        "  self.module_function :twice",
        "end\nmodule Util\n  module_function :twice",
      ]
    ) {
      const s = await util(body, "Util.‸");
      assertEquals(s.complete().all("twice").length, 1, body);
      assertStringIncludes(doc(s.complete().item("twice")), "Doubles it.");
    }
    offers(
      await util(
        "  module_function :twice",
        "class Boss\n  include Util\nend\nBoss.new.‸",
      ),
      "twice",
      "once",
    );
  });
  it("only that method is", async () => {
    const menu = (await util("  module_function :twice", "Util.‸")).complete();
    assertFalse(menu.has("once"));
  });
  it("around a def", async () => {
    const s = await file(
      "module Util\n  module_function def twice v\n  end\nend\nUtil.‸\n",
    );
    offers(s, "twice");
  });
  it("hover, definition, signature help and the result agree", async () => {
    const body = "  module_function :twice";
    const s = await util(body, "Util.twi‸ce 1");
    assertStringIncludes(s.hover() ?? "", "**Util.twice**");
    assertEquals(s.definition(), ["app/main.rb:4"]);
    assertEquals(
      (await util(body, "Util.twice(‸)")).signature()?.parameter,
      "v",
    );
    offers(await util(body, "Util.twice(1).‸"), "upcase");
    const own = await util("  module_function :twi‸ce", "");
    assertEquals(own.definition(), ["app/main.rb:4"]);
    assertStringIncludes(own.hover() ?? "", "**Util#twice**");
    const def = await file(
      "module Util\n  def twi‸ce v\n  end\n  module_function :twice\nend\nUtil.twice 1\n",
    );
    assertStringIncludes(def.hover() ?? "", "**Util#twice**");
    assertEquals(def.references().includes("app/main.rb:6"), true);
    assertEquals(new Set(def.references()).size, def.references().length);
  });
  it("does nothing with no name, in a class, or before the def", async () => {
    // As the 7.25 engine: `Util.twice` raises after a bare `module_function`.
    for (
      const source of [
        "module Util\n  module_function\n\n  def twice v\n  end\nend\nUtil.‸\n",
        "module Util\n  module_function :twice\n  def twice v\n  end\nend\nUtil.‸\n",
        "class Util\n  def twice v\n  end\n  module_function :twice\nend\nUtil.‸\n",
      ]
    ) assertFalse((await file(source)).complete().has("twice"), source);
    const row = (await file("module Util\n  module_f‸\nend\n")).complete()
      .item("module_function");
    assertStringIncludes(doc(row), "names");
  });
  it("brings no warning", async () => {
    const s = await util("  module_function :twice", "Util.twice 1‸");
    assertEquals(s.diagnostics(), []);
  });
});

describe("common code: keywords", () => {
  const rows = (menu: { items: Item[] }) =>
    menu.items.filter((i) => i.kind === Kind.Keyword).map((i) => i.label);

  it("each is offered where a statement or a value starts", async () => {
    for (const body of ["‸", "x = ‸", "puts(‸)", "return ‸", "x if ‸"]) {
      const menu = (await tick(body)).complete();
      for (const word of ["if", "end", "nil", "self", "yield"]) {
        assert(rows(menu).includes(word), `${word} in ${body}`);
      }
    }
  });
  it("what the engine cannot run is not", async () => {
    // `defined?`, `BEGIN` and `END` raise there; `redo` in a block is `next`.
    const menu = (await tick("‸")).complete();
    for (const word of ["defined?", "BEGIN", "END", "redo"]) {
      assertFalse(menu.has(word), word);
    }
  });
  it("one typed in full leads, a partial one comes after the project's names", async () => {
    const source = (word: string) =>
      file(`def end_turn\nend\ndef go\n  ${word}‸\nend\n`);
    assertEquals((await source("end")).complete().top(2), ["end", "end_turn"]);
    assert((await source("en")).complete().ranks("end_turn", "end"));
  });
  it("not after a dot, in a symbol, or where a name is being given", async () => {
    for (
      const line of [
        "5.‸",
        "x = :un‸",
        "Player::‸",
        "[1].each { |n‸| }",
        "[1].each do |a, n‸|\nend",
        "for n‸ in [1]\nend",
        "undef n‸",
        "# un‸",
        "'un‸'",
      ]
    ) assertEquals(rows((await tick(line)).complete()), [], line);
    for (
      const line of [
        "def n‸\nend",
        "def go n‸\nend",
        "def go(a, n‸)\nend",
        "class N‸\nend",
        "class Boss < N‸\nend",
        "module N‸\nend",
      ]
    ) assertEquals(rows((await file(line)).complete()), [], line);
  });
  it("`def self`, a default value and `for … in` are", async () => {
    assertEquals(rows((await file("def se‸\nend\n")).complete()), ["self"]);
    offers(await file("def go(a = ni‸)\nend\n"), "nil");
    offers(await tick("for n in‸ [1]\nend"), "in");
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

describe("common code: no answer rather than a wrong one", () => {
  it("`[1].map { |x| x }.` is not a Hash", async () => {
    assertFalse(
      (await tick("[1].map { |x| x }.‸")).complete().has("each_pair"),
    );
  });
  it("no brace block is a Hash, whatever the call", async () => {
    for (
      const body of [
        "5.times { |i| i }.‸",
        "[1].map { |x| x }.sel‸",
        "z = [3].select { |x| x }.‸",
        "loop { break }.‸",
        "->(x) { x }.‸",
        "[1].each_slice(2) { |x| x }&.‸",
      ]
    ) {
      const menu = (await tick(body)).complete();
      assertFalse(menu.has("each_pair"), body);
      assert(menu.has("nil?"), body);
    }
  });
  it("a hash literal still is one", async () => {
    for (
      const body of ["{ a: 1 }.‸", "z = { a: 1 }.‸", "return { a: 1 }.‸"]
    ) assert((await tick(body)).complete().has("each_pair"), body);
  });
  it("`h[:x]` hovers nothing of an unrelated class's `x`", async () => {
    assertFalse(
      (await tick("h = { x: 1 }\nh[:‸x]")).hover()?.includes("Entity#x"),
    );
  });
  it("`h.x` on a hash is not `Entity#x`", async () => {
    assertFalse(
      (await tick("h = { x: 1 }\nh.‸x")).hover()?.includes("Entity#x"),
    );
  });
  it("the key in `{ x: 1 }` is not `Entity#x`", async () => {
    assertFalse((await tick("h = { ‸x: 1 }")).hover()?.includes("Entity#x"));
  });
  it("a word in a string is not a method", async () => {
    assertEquals((await tick("puts 'the equ‸ip'")).hover(), null);
  });
  it("a word in a comment is not a method", async () => {
    assertEquals((await tick("# the equ‸ip")).hover(), null);
  });
  it("nor with the cursor just past the word", async () => {
    for (
      const body of [
        "h = { x‸: 1 }",
        "h = { x: 1 }\nh[:x‸]",
        "h = { x: 1 }\nh.x‸",
        "puts 'the equip‸'",
      ]
    ) assertEquals((await tick(body)).hover(), null, body);
  });
  it("no other text, symbol or label is a method", async () => {
    for (
      const body of [
        'puts "the equ‸ip"',
        "z = <<~T\n  the equ‸ip\nT",
        "z = %w[equ‸ip]",
        "z = %i[equ‸ip]",
        "z = /equ‸ip/",
        "z = :equ‸ip",
        'z = :"equ‸ip"',
        "z = { :equ‸ip => 1 }",
        "z = { 'equ‸ip' => 1 }",
        "go(equ‸ip: 1)",
        "z = 1 # equ‸ip",
        "=begin\nequ‸ip\n=end",
      ]
    ) assertEquals((await tick(body)).hover(), null, body);
  });
  it("code in a string, and symbols that name a method, still hover", async () => {
    for (
      const body of [
        'pl = Player.new 1\nputs "at #{pl.equ‸ip 1}"',
        "pl = Player.new 1\npl.send :equ‸ip, 1",
        "pl = Player.new 1\npl.respond_to?(:equ‸ip)",
        "[Player.new(1)].each(&:equ‸ip)",
      ]
    ) assertStringIncludes((await tick(body)).hover() ?? "", "Player#equip");
    const s = await file(
      "class Boss\n  # Its rage.\n  attr_reader :ra‸ge\nend\n",
    );
    assertStringIncludes(s.hover() ?? "", "Its rage.");
  });
  it("a class in a YARD type still hovers", async () => {
    const s = await file("# @param w [Wea‸pon] it\ndef go w\nend\n");
    assertStringIncludes(s.hover() ?? "", "Weapon");
  });
  it("a method the project adds to Hash is that one", async () => {
    const s = await given({
      "app/game.rb": GAME,
      "app/main.rb":
        "class Hash\n  # Left edge.\n  def x\n  end\nend\nh = { a: 1 }\nh.‸x\n",
    });
    assertStringIncludes(s.hover() ?? "", "**Hash#x**");
    assertStringIncludes(s.hover() ?? "", "Left edge.");
  });
  it("a local that starts as nil keeps its answer", async () => {
    assertStringIncludes(
      (await tick("pl = nil\npl.equ‸ip 1")).hover() ?? "",
      "Player#equip",
    );
  });
  it("a bare name is not documented by another class's method", async () => {
    const s = await file(
      "class Boss\n  attr_reader :hp\n  def go\n    h‸\n  end\nend\n",
    );
    assertEquals(doc(s.complete().item("hp")), "");
  });
  it("a bare name has its own comment, or the one it inherits", async () => {
    const own = await file(
      "class Boss\n  # Its own.\n  attr_reader :hp\n  def go\n    h‸\n  end\nend\n",
    );
    assertEquals(doc(own.complete().item("hp")), "Its own.");
    const kid = await file(
      "class Boss < Entity\n  def rect\n  end\n  def go\n    rec‸\n  end\nend\n",
    );
    assertStringIncludes(
      doc(kid.complete().item("rect")),
      "The box used for collisions",
    );
  });
  it("a bare class is the one Ruby finds, with its comment", async () => {
    const s = await file(
      "module Ui\n  # Swings a door.\n  class Door\n  end\nend\nmodule Game\n  class Door\n  end\n  def go\n    Doo‸\n  end\nend\n",
    );
    assertEquals(doc(s.complete().item("Door")), "");
  });
  it("functions the game defines are not methods of `args.gtk`", async () => {
    const s = await given({
      "app/main.rb": "def tick args\n  args.gtk.‸\nend\n",
    });
    const menu = s.complete();
    assert(menu.has("write_file"));
    assert(menu.has("reset"));
    assertFalse(menu.has("boot"));
  });
  it("`args.gtk.reset` documents the call, not the callback", async () => {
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
  it("a splat fills `Geometry.distance(*points)`", async () => {
    const s = await tick(
      "points = args.state.ends\nGeometry.distance(*points)‸",
    );
    assertEquals(s.diagnostics(), []);
  });
  it("splats and forwarding hide a count, but not one already too high", async () => {
    for (
      const call of [
        "distance(1, *points)",
        "distance(*points, 1)",
        "distance(*points, *points)",
        "distance(1, **points)",
      ]
    ) {
      const s = await tick(`points = args.state.ends\nGeometry.${call}‸`);
      assertEquals(s.diagnostics(), [], call);
    }
    const forwarded = await file(
      "def far(...)\n  Geometry.distance(...)‸\nend\n",
    );
    assertEquals(forwarded.diagnostics(), []);
    const many = await tick("Geometry.distance(1, 2, 3, *args.state.ends)‸");
    assertEquals(many.diagnostics().length, 1);
    assertStringIncludes(many.diagnostics()[0], "got at least 3");
    const few = await tick("Geometry.distance(1)‸");
    assertStringIncludes(few.diagnostics()[0], "got 1");
  });
  it("an alias is checked like the method it names", async () => {
    const s = await tick("Geometry.gap_between(1)‸");
    assertStringIncludes(s.diagnostics()[0], "gap_between");
    assertStringIncludes(s.diagnostics()[0], "got 1");
  });
  it("a native method in no doc or source exists, a typo of it does not", async () => {
    assertEquals(
      (await tick("Geometry.quadtree_create []‸")).diagnostics(),
      [],
    );
    assertEquals((await tick("Geometry.quadtree_creat [] ‸")).diagnostics(), [
      "`quadtree_creat` is not a method on Geometry (DragonRuby 7.25)",
    ]);
  });
  it("a method the engine defines with alias_method exists", async () => {
    assertEquals((await tick("Geometry.gap_between 1, 2‸")).diagnostics(), []);
  });
  it("`Geometry.rect`, an undocumented alias, exists", async () => {
    const s = await tick("Geometry.rect(x: 1, y: 1, w: 1, h: 1)‸");
    assertEquals(s.diagnostics(), []);
  });
  it('`def id = raise "…"` is not a syntax error', async () => {
    const s = await file('class Scene\n  def id = raise "no id"‸\nend\n');
    assertEquals(s.diagnostics(), []);
  });
  it("every endless method the engine runs is accepted", async () => {
    for (
      const def of [
        "def id() = puts 'x' # why",
        "def id(a, b = go(1)) = raise ArgumentError, 'x'",
        "def self.id = raise 'x' if $dev",
        "def id = 'a'.sub 'a', 'b'",
        "def id = raise ArgumentError,\n    'x'",
        "def id = puts format '%d', 1",
        "def id? = raise 'x' rescue 5",
      ]
    ) {
      const s = await file(
        `class Scene\n  ${def}\n\n  # Goes.\n  def go\n  end‸\nend\nScene.new.go\n`,
      );
      assertEquals(s.diagnostics(), [], def);
      const at = s.text.split("\n").findLastIndex((l) => l.includes(".go"));
      s.at({ line: at, character: "Scene.new.g".length });
      assertStringIncludes(s.hover() ?? "", "Goes.", def);
    }
  });
  it("a broken endless method is still a syntax error", async () => {
    for (
      const def of [
        'def id = raise "no id',
        "def id = raise (",
        "def id = raise 1 2",
        "def id = raise 1 do |x| x end",
        "def id = ",
      ]
    ) {
      const s = await file(`class Scene\n  ${def}‸\nend\n`);
      assert(s.diagnostics().length > 0, def);
    }
    // One good line does not hide an error elsewhere.
    const s = await file('def id = raise "x"\ndef go\n  foo(1 2)‸\nend\n');
    assert(s.diagnostics().length > 0);
  });
});

describe("common code: empty where Ruby has an answer", () => {
  // On purpose: the name alone would be a guess. See "Still open" in the audit.
  gap("`outputs.` where it is an attr_accessor or a parameter", async () => {
    offers(
      await file(
        "class Boss\n  attr_accessor :outputs\n  def go\n    outputs.‸\n  end\nend\n",
      ),
      "sprites",
    );
    offers(await file("def go outputs\n  outputs.‸\nend\n"), "sprites");
  });
});

describe("common code: documentation missing", () => {
  // Open for want of a source: the engine describes none of these.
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
  }
  it("a built-in method hovers with its class and what it returns", async () => {
    // Not what it does: neither the engine nor its docs say.
    const cases: [string, string][] = [
      [
        "items = []\nitems.sel‸ect { |i| i }",
        "**Array#select** — mruby\n\nReturns `Array`",
      ],
      [
        "name = 'a'\nname.up‸case",
        "**String#upcase** — mruby\n\nReturns `String`",
      ],
      ["h = {}\nh.fe‸tch :a", "**Hash#fetch** — mruby"],
      ["pl = Player.new 1\npl.ni‸l?", "**Kernel#nil?** — mruby"],
      ["whatever.ni‸l?", "**Kernel#nil?** — mruby"],
      ["pu‸ts 1", "**Kernel#puts** — mruby"],
      ["Inte‸ger('1')", "**Kernel#Integer** — mruby\n\nReturns `Numeric`"],
      ["Math.sq‸rt 4", "**Math.sqrt** — mruby\n\nReturns `Numeric`"],
    ];
    for (const [body, text] of cases) {
      assertEquals((await tick(body)).hover(), text, body);
    }
  });
  it("a class macro hovers with the engine's words", async () => {
    assertStringIncludes(
      (await file("class Boss\n  attr_‸dr\nend\n")).hover() ?? "",
      "adds DragonRuby's environment methods",
    );
    assertEquals(
      (await file("class Boss\n  attr_acc‸essor :a\nend\n")).hover(),
      "**Module#attr_accessor** — mruby",
    );
  });
  it("the project's own method of that name is the one shown", async () => {
    const own = await file("# Says it.\ndef puts x\nend\npu‸ts 1\n");
    assertStringIncludes(own.hover() ?? "", "Says it.");
    const s = await file(
      "class Boss\n  # Never.\n  def nil?\n  end\nend\nBoss.new.ni‸l?\n",
    );
    assertStringIncludes(s.hover() ?? "", "Never.");
  });
  it("a name that is no built-in of that class hovers nothing", async () => {
    for (
      const body of [
        "h = {}\nh.up‸case",
        "Player.new(1).pu‸ts",
        "pl = Player.new 1\npl.up‸case",
        "go(pu‸ts: 1)",
        "z = :pu‸ts",
        "attr_acc‸essor",
      ]
    ) assertEquals((await tick(body)).hover(), null, body);
  });
  it("engine prose does not stop at `Invocation variants:`", async () => {
    assertStringIncludes(
      (await tick("Geometry.inter‸sect_rect? 1, 2")).hover()!,
      "returns whether they intersect",
    );
  });
  it("`Player.new(` shows the parameters of a tagged initialize", async () => {
    assertEquals(
      (await tick("Entity.new(‸)")).signature()?.parameter,
      "x: Numeric",
    );
  });
  it("`Player.new` hovers with the `initialize` it runs", async () => {
    const hover = (await tick("Player.ne‸w 1")).hover() ?? "";
    assertStringIncludes(hover, "**Entity#initialize**");
    assertStringIncludes(hover, "left edge");
    const inClass = (line: string, init = "def initialize name\n  end") =>
      file(
        `class Foe\n  # Names it.\n  ${init}\n  def self.make\n    ${line}\n  end\nend\n`,
      );
    for (const line of ["ne‸w(1)", "self.ne‸w(1)", "Foe.ne‸w(1)"]) {
      const own = (await inClass(line)).hover() ?? "";
      assertStringIncludes(own, "**Foe#initialize**", line);
      assertStringIncludes(own, "Names it.", line);
      const made = await inClass(line, "def self.new name\n  end");
      assertStringIncludes(made.hover() ?? "", "**Foe.new**", line);
    }
    // No `initialize` in the project: nothing to say.
    assertEquals((await tick("Weapon.ne‸w")).hover(), null);
  });
  it("a method row shows its parameters, and its @return", async () => {
    const menu = (await tick("pl = Player.new 1\npl.‸")).complete();
    const detail = (name: string) => menu.item(name)?.detail;
    assertEquals(detail("equip"), "equip(weapon, slot: :right) → Weapon");
    assertEquals(detail("move!"), "move!()");
    assertEquals(detail("hp"), "hp → Integer");
    assertEquals(detail("name"), undefined);
    assertEquals(
      (await tick("Player.‸")).complete().item("find")?.detail,
      "find(name) → Player, nil",
    );
    const bare = await file("def draw_all a, *b, &blk\nend\ndraw‸\n");
    assertEquals(
      bare.complete().item("draw_all")?.detail,
      "draw_all(a, *b, &blk)",
    );
  });
  it("a row is the nearest method: its parameters, its comment", async () => {
    const s = await file(
      "class Kid < Player\n  # Drops it.\n  def equip\n  end\n  def rect scale\n  end\nend\nKid.new.‸\n",
    );
    const menu = s.complete();
    // `@return` is inherited too, as in signature help.
    assertEquals(menu.item("equip")?.detail, "equip() → Weapon");
    assertEquals(doc(menu.item("equip")), "Drops it.");
    assertEquals(menu.item("rect")?.detail, "rect(scale) → Hash");
    // An override with no comment has the one it inherits, as hover does.
    assertStringIncludes(doc(menu.item("rect")), "The box used for");
  });
  it("a local and an ivar hover with their type", async () => {
    const says = async (body: string) => (await tick(body)).hover() ?? "";
    for (
      const [body, type] of [
        ["pl = Player.new 1\np‸l.x", "[`Player`]("],
        ["p‸l = Player.new 1", "[`Player`]("],
        ["@pl = Player.new 1\n@p‸l.x", "[`Player`]("],
        ["@p‸l = Player.new 1", "[`Player`]("],
        ["w = 16 * 4\n‸w", "`Numeric`"],
        ["s = 'a'\n‸s", "`String`"],
        ["ps = [Player.new(1)]\np‸s", "`Array<Player>`"],
        ["pl = Player.find 'a'\np‸l", "[`Player`]("],
        ["[Player.new(1)].each { |pl| p‸l.x }", "[`Player`]("],
        ["[Player.new(1)].each { |p‸l| pl.x }", "[`Player`]("],
      ]
    ) assertStringIncludes(await says(body), type, body);
  });
  it("of the value it has there, and nothing when that is not certain", async () => {
    const twice = "v = 1\nv = 'a'\nputs v";
    const at = async (n: number) => {
      const lines = twice.split("\n");
      lines[n] = n === 2 ? "puts ‸v" : `‸${lines[n]}`;
      return (await tick(lines.join("\n"))).hover() ?? "";
    };
    assertStringIncludes(await at(0), "`Numeric`");
    assertStringIncludes(await at(1), "`String`");
    assertStringIncludes(await at(2), "`String`");
    assertEquals(
      (await tick("v = whatever\n‸v")).hover(),
      "**v** — local variable of `tick`",
    );
    assertEquals(
      (await tick("@v = 1\n@v = 'a'\n@‸v")).hover(),
      "**@v** — instance variable",
    );
  });
  it("a documented parameter says its type once", async () => {
    const s = await file(
      "# @param n [Integer] how many\ndef go n\n  ‸n\nend\n",
    );
    assertEquals(s.hover()!.match(/Integer/g)?.length, 1);
    assertFalse(s.hover()!.includes("Numeric"));
  });
});

describe("common code: order", () => {
  it("a class's own methods come before inherited ones", async () => {
    const menu = (await tick("pl = Player.new 1\npl.‸")).complete();
    assert(menu.ranks("equip", "x"), menu.top(8).join(" "));
    // Player, Entity, then the module Entity includes.
    assert(menu.ranks("name", "rect"), menu.top(8).join(" "));
    assert(menu.ranks("rect", "move!"), menu.top(8).join(" "));
    assert(menu.ranks("move!", "nil?"), menu.top(8).join(" "));
  });
  it("whatever order the files were indexed in", async () => {
    const menu = (await given({
      "app/a.rb": "class Foe\n  def a\n  end\n  def b\n  end\nend\n",
      "app/b.rb":
        "class Orc < Foe\n  def z\n  end\n  def b\n  end\nend\nOrc.new.‸\n",
      "app/c.rb": "class Orc\n  def y\n  end\nend\n",
    })).complete();
    assertEquals(menu.top(3).sort(), ["b", "y", "z"]);
    assertEquals(menu.labels[3], "a");
  });
  it("typing `pla` ranks the local `player` above `Player`", async () => {
    const at = async (typed: string) =>
      (await tick(`player = Player.new 1\n${typed}‸`)).complete();
    const menu = await at("pla");
    assert(menu.ranks("player", "Player"), menu.top(3).join(" "));
    assert((await at("Pla")).ranks("Player", "player"));
    assertEquals((await at("Player")).labels[0], "Player");
  });
});
