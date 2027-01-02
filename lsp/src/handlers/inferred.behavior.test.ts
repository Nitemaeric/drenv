// What the menu lists for values the code computes: `args.state` fields,
// elements, block parameters, and locals assigned from expressions. Where the
// class is not certain, only what every object answers is offered.
import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";

import { given, Kind, type Scenario } from "../testing/scenario.ts";
import { OBJECT_METHODS } from "../engine/core.ts";

const GAME = `
class Entity
  attr_accessor :x
  # @return [Weapon]
  def equip weapon
  end
end
class Player < Entity
  # @return [Player, nil]
  def self.find name
  end
end
class Enemy < Entity
  def bite
  end
end
class Weapon
  def swing
  end
end
`;

const file = (main: string, more: Record<string, string> = {}) =>
  given({ "app/game.rb": GAME, "app/main.rb": main, ...more });
/** `body` in `def tick args`. */
const tick = (body: string, more: Record<string, string> = {}) =>
  file(`def tick args\n${body}\nend\n`, more);

const lists = (s: Scenario, ...labels: string[]) => {
  const menu = s.complete();
  assertEquals(labels.filter((l) => !menu.has(l)), [], `missing: ${s.typed}`);
};
/** Only what every object answers: the class is not known. */
const unknown = (s: Scenario) => {
  const known = new Set(OBJECT_METHODS);
  assertEquals(s.complete().labels.filter((l) => !known.has(l)), [], s.typed);
};
/** Each body, in `tick`, lists its labels. */
const all = async (cases: [string, ...string[]][]) => {
  for (const [body, ...labels] of cases) lists(await tick(body), ...labels);
};
const none = async (bodies: string[]) => {
  for (const body of bodies) unknown(await tick(body));
};

describe("args.state: the fields the project assigns", () => {
  it("lists them from every file, in the project's group", async () => {
    const s = await tick("args.state.‸", {
      "app/setup.rb":
        "def setup args\n  args.state.score = 0\n  args.state.lives ||= 3\n  args.state.a, args.state.b = 1, 2\n  args.state.combo += 1\nend\n",
    });
    lists(s, "score", "lives", "a", "b", "combo");
    const item = s.complete().item("score")!;
    assertEquals(item.kind, Kind.Field);
    assertEquals(item.detail, "args.state");
    assert(s.complete().ranks("score", "nil?"));
    assertEquals(s.complete().all("score").length, 1);
  });

  it("however `args.state` is written", async () => {
    const more = {
      "app/setup.rb": "def setup args\n  args.state.hp = 1\nend\n",
    };
    for (
      const body of [
        "$args.state.‸",
        "$state.‸",
        "$gtk.args.state.‸",
        "state = args.state\n  state.‸",
        "args.state.h‸",
        'puts "#{args.state.‸}"',
      ]
    ) lists(await tick(body, more), "hp");
    lists(
      await file(
        "class Game\n  attr_gtk\n  def go\n    state.‸\n  end\nend\n",
        more,
      ),
      "hp",
    );
    // And assigned that way too.
    lists(
      await tick("args.state.‸", {
        "app/a.rb":
          "class Game\n  attr_dr\n  def go\n    state.gold = 1\n  end\nend\n",
        "app/b.rb": "def b args\n  s = args.state\n  s.gems = 1\nend\n",
        "app/c.rb": "def boot args\n  args.state = { level: 1 }\nend\n",
      }),
      "gold",
      "gems",
      "level",
    );
  });

  it("not the name being typed, nor other objects' fields", async () => {
    const typing = await tick("args.state.sco‸ = 1");
    assert(!typing.complete().has("sco"));
    const s = await tick("args.state.‸", {
      "app/a.rb":
        "def a args, state\n  args.outputs.shade = 1\n  state.mine = 1\n  pl.speed = 2\nend\n",
    });
    for (const label of ["shade", "mine", "speed"]) {
      assert(!s.complete().has(label), label);
    }
  });

  it("follows an edit", async () => {
    const s = await tick("args.state.score = 1\n‸");
    s.insert("args.state.gold = 1\nargs.state.");
    lists(s, "score", "gold");
  });

  it("lists what the engine documents on it", async () => {
    const s = await tick("args.state.‸");
    lists(s, "tick_count", "as_hash");
    assertStringIncludes(
      (await tick("args.state.tick‸_count")).hover()!,
      "current tick",
    );
  });

  it("nested fields, and the keys of the hash assigned", async () => {
    await all([
      ["args.state.pl.x ||= 0\nargs.state.pl.‸", "x"],
      ["args.state.pl.at.x ||= 0\nargs.state.‸", "pl"],
      ["args.state.pl.at.x ||= 0\nargs.state.pl.‸", "at"],
      ["args.state.pl ||= { x: 0 }\nargs.state.pl.‸", "x", "each_pair"],
      [
        "args.state.pl ||= { x: 0, at: { dx: 1 } }\nargs.state.pl.dy = 1\nargs.state.pl.at.‸",
        "dx",
        "each_pair",
      ],
      [
        "args.state.pl ||= { x: 0 }\nargs.state.pl.dy = 1\nargs.state.pl[:z] = 1\nargs.state.pl.‸",
        "x",
        "dy",
        "z",
      ],
      ["args.state.pl ||= { x: 0 }\npl = args.state.pl\npl.‸", "x", "keys"],
    ]);
  });
});

describe("args.state: the class of a field", () => {
  it("is the class assigned", async () => {
    await all([
      ["args.state.pl ||= Player.new\nargs.state.pl.‸", "equip", "x"],
      ["args.state.n = 3\nargs.state.n.‸", "times"],
      ["args.state.pl = Player.new\nargs.state.pl&.‸", "equip"],
      ["args.state.pl = Player.new\npl = args.state.pl\npl.‸", "equip"],
      ["args.state.pl = Player.new\nargs.state.pl.equip(1).‸", "swing"],
    ]);
    const s = await tick("args.state.pl = Player.new\nargs.state.pl.eq‸uip 1");
    assertStringIncludes(s.hover()!, "Entity#equip");
    assertEquals(s.definition(), ["app/game.rb:4"]);
  });

  it("across files, `nil` and `+=` aside", async () => {
    lists(
      await tick("args.state.pl.‸", {
        "app/a.rb": "def a args\n  args.state.pl = nil\nend\n",
        "app/b.rb": "def b args\n  args.state.pl ||= Player.new\nend\n",
      }),
      "equip",
    );
    await all([
      ["args.state.n ||= 0\nargs.state.n += speed\nargs.state.n.‸", "times"],
      [
        "args.state.l ||= []\nargs.state.l = args.state.l.reject { |a| a }\nargs.state.l.‸",
        "each",
      ],
    ]);
  });

  it("is not guessed", async () => {
    await none([
      "args.state.pl = Player.new\nargs.state.pl = Enemy.new\nargs.state.pl.‸",
      "args.state.pl = Player.new\nargs.state.pl = spawn 1\nargs.state.pl.‸",
      "args.state.pl.‸",
      "args.state.a = args.state.b\nargs.state.b = args.state.a\nargs.state.a.‸",
      "args.state.n += 1\nargs.state.n.‸",
    ]);
    // A parameter is not the method of that name.
    unknown(
      await file(
        "# @return [Player]\ndef foe\nend\ndef go args, foe\n  args.state.f = foe\n  args.state.f.‸\nend\n",
      ),
    );
  });
});

describe("attr_gtk and attr_dr: the readers by bare name", () => {
  const boss = (body: string, head = "attr_gtk", def = "go") =>
    file(`class Boss\n  ${head}\n  def ${def}\n    ${body}\n  end\nend\n`);

  it("lists them, documented, wherever the class gets them", async () => {
    for (const head of ["attr_gtk", "attr_dr", "include AttrDR"]) {
      const s = await boss("‸", head);
      lists(s, "args", "state", "outputs", "inputs", "gtk", "keyboard");
      lists(s, "grid", "geometry", "layout", "audio", "events", "tick_count");
    }
    const outputs = (await boss("outp‸")).complete().item("outputs");
    assertEquals(outputs?.detail, "args.outputs");
    const inherited = await file(
      "class Base\n  attr_dr\nend\nclass Boss < Base\n  def go\n    sta‸\n  end\nend\n",
    );
    lists(inherited, "state");
  });

  it("not where they do not reach", async () => {
    for (
      const s of [
        await boss("sta‸", "attr_reader :hp"),
        await boss("sta‸", "attr_gtk", "self.go"),
        await file("class Boss\n  attr_gtk\nend\nsta‸\n"),
        await tick("sta‸"),
      ]
    ) assert(!s.complete().has("state"), s.text);
  });

  it("the class's own method and a local come once, as the project's", async () => {
    const own = (await boss(
      "sta‸\n  end\n  # Its own.\n  def state",
    )).complete();
    assertEquals(own.all("state").length, 1);
    assertEquals(own.item("state")?.documentation?.value, "Its own.");
    const local = (await boss("state = 1\n    sta‸")).complete();
    assertEquals(local.all("state").map((i) => i.kind), [Kind.Variable]);
  });
});

describe("the engine's constants and objects", () => {
  it("`GTK.`, `DR.`, `Layout.`, `Grid.` and `Kernel.` list their members", async () => {
    await all([
      ["GTK.‸", "write_file", "reset"],
      ["DR.wri‸", "write_file"],
      ["Layout.‸", "rect"],
      ["Layout::‸", "rect"],
      ["Grid.‸", "allscreen_w"],
      ["::Grid.‸", "allscreen_w"],
      ["Kernel.‸", "tick_count", "global_tick_count", "rand", "puts"],
    ]);
    assertStringIncludes(
      (await tick("DR.write‸_file 1, 2")).hover()!,
      "Writes",
    );
    assert(!(await tick("args.state.‸")).complete().has("global_tick_count"));
    const bare = (await tick("‸")).complete();
    for (const name of ["GTK", "DR", "Layout", "Grid"]) {
      assertEquals(bare.all(name).length, 1, name);
    }
  });

  it("a project's own `Grid` is that one", async () => {
    const s = await file(
      "module Game\n  class Grid\n    def self.cells\n    end\n  end\n  def self.go\n    Grid.‸\n  end\nend\n",
    );
    lists(s, "cells");
    assert(!s.complete().has("allscreen_w"));
  });

  it("no new diagnostics on them", async () => {
    for (
      const body of [
        "DR.nope 1‸",
        "Grid.nope‸",
        "Kernel.nope‸",
        "GTK.reset 1, 2‸",
      ]
    ) assertEquals((await tick(body)).diagnostics(), [], body);
  });

  it("keys and buttons, from the engine's source", async () => {
    await all([
      ["args.inputs.keyboard.‸", "left", "key_down", "left_wasd"],
      ["args.inputs.keyboard.key_down.‸", "g", "space", "enter", "return_key"],
      ["$inputs.keyboard.key_held.‸", "g"],
      ["args.inputs.controller_one.key_down.‸", "a", "b", "south"],
    ]);
    const s = await tick("args.inputs.keyboard.‸");
    assert(!s.complete().has("__directional_vector__"));
    assertEquals(s.complete().all("left").length, 1);
  });

  it("what they return", async () => {
    await all([
      ["args.outputs.sprites.‸", "each", "map_2d"],
      ["args.outputs[:hud].‸", "sprites", "labels"],
      ["args.outputs[:hud].sprites.‸", "each"],
      ["args.render_target(:hud).‸", "sprites"],
      ["Kernel.tick_count.‸", "times"],
      ["args.state.tick_count.‸", "frame_index"],
      ["Grid.w.‸", "round"],
      ["args.grid.w.‸", "round"],
      ["args.inputs.mouse.x.‸", "round"],
    ]);
    lists(
      await file(
        "class Boss\n  attr_dr\n  def go\n    tick_count.‸\n  end\nend\n",
      ),
      "times",
    );
    await none(["args.inputs.keyboard.key_down.g.‸"]);
  });
});

describe("elements and block parameters", () => {
  it("an element of an array literal", async () => {
    await all([
      ["ps = [Player.new]\nps[0].‸", "equip"],
      ["ps = [Player.new]\nps[-1].‸", "equip"],
      ["ps = [Player.new, nil]\nps.first.‸", "equip"],
      ["ps = [Player.new]\nps[0]&.‸", "equip"],
      ["ps = [Player.new]\nps[0..1].‸", "each"],
      ["ps = [Player.new]\nps[0..1].last.‸", "equip"],
      ["ps = [[Player.new]]\nps[0][0].‸", "equip"],
      ["ps = [{ hp: 1 }, { hp: 2, mp: 3 }]\nps[0].‸", "hp", "mp", "keys"],
      ["ps = %w[a b]\nps[0].‸", "upcase"],
      ["ps = [Player.new]\nps.sample.‸", "equip"],
      ["ps = [Player.new]\nps.find { |pl| pl.x }.‸", "equip"],
      ["ps = [Player.new]\nps[0].equip(1).‸", "swing"],
    ]);
  });

  it("the parameters of a block, by what the method yields", async () => {
    await all([
      ["[Player.new].each { |pl| pl.‸ }", "equip"],
      ["[Player.new].each do |pl|\n  if pl\n    pl.‸\n  end\nend", "equip"],
      ["[Player.new].each { |pl| pl.eq‸ }", "equip"],
      ["[Player.new].each { _1.‸ }", "equip"],
      ["[Player.new].each_with_index { |pl, i| pl.‸ }", "equip"],
      ["[Player.new].each_with_index { |pl, i| i.‸ }", "times"],
      ["[Player.new].each_with_index.map { |pl, i| pl.‸ }", "equip"],
      ["[Player.new].each_with_index.map { |pl, i| i.‸ }", "times"],
      ["[Player.new].reject { |a| a }.sort_by { |pl| pl.‸ }", "equip"],
      ["[Player.new].each_slice(2) { |a, b| b.‸ }", "equip"],
      ["[Player.new].each_slice(2) { |a| a.‸ }", "each"],
      ["[[Player.new]].each { |(pl)| pl.‸ }", "equip"],
      ["[Player.new].each_with_object([]) { |pl, memo| memo.‸ }", "each"],
      ["Array.each([Player.new]) { |pl| pl.‸ }", "equip"],
      ["5.times { |i| i.‸ }", "abs"],
      ["1.upto(9) { |i| i.‸ }", "abs"],
      ["(0..9).each { |i| i.‸ }", "abs"],
      ["Array.new(3) { |i| i.‸ }", "abs"],
      ["'ab'.each_char { |c| c.‸ }", "upcase"],
      ["Player.new.tap { |pl| pl.‸ }", "equip"],
      ["[{ hp: 1 }].each { |h| h.‸ }", "hp"],
    ]);
    const s = await tick("[Player.new].each { |pl| pl.eq‸uip 1 }");
    assertEquals(s.definition(), ["app/game.rb:4"]);
    assertStringIncludes(s.hover()!, "Entity#equip");
  });

  it("what the project adds to a list", async () => {
    await all([
      ["ps = []\nps << Player.new\nps[0].‸", "equip"],
      [
        "ps = []\nps.push Player.new, Player.new\nps.each { |pl| pl.‸ }",
        "equip",
      ],
      [
        "args.state.ps ||= []\nargs.state.ps << { hp: 1 }\nargs.state.ps.each { |e| e.‸ }",
        "hp",
      ],
      [
        "args.state.ps ||= []\nargs.state.ps << Player.new\nps = args.state.ps\nps.first.‸",
        "equip",
      ],
      [
        "args.state.ps ||= []\nargs.state.ps += [Player.new]\nargs.state.ps.first.‸",
        "equip",
      ],
    ]);
    lists(
      await file(
        "class Game\n  def initialize\n    @ps = []\n  end\n  def add\n    @ps << Player.new\n  end\n  def go\n    @ps.each { |pl| pl.‸ }\n  end\nend\n",
      ),
      "equip",
    );
  });

  it("`@param` and `@return` of `Array<Player>`", async () => {
    const tagged = (use: string) =>
      file(
        `# @param ps [Array<Player>]\n# @return [Array<Player>]\ndef go ps\n  ${use}\nend\n`,
      );
    lists(await tagged("ps.each { |pl| pl.‸ }"), "equip");
    lists(await tagged("ps[0].‸"), "equip");
    lists(await tagged("go(1).first.‸"), "equip");
  });

  it("are not guessed", async () => {
    await none([
      "ps = [Player.new, Enemy.new]\nps[0].‸",
      "ps = [Player.new, spawn(1)]\nps[0].‸",
      "ps = [Player.new]\nps << Enemy.new\nps[0].‸",
      "ps = [Player.new]\nps[1] = Enemy.new\nps[0].‸",
      "ps = [Player.new]\nps.concat others\nps.each { |pl| pl.‸ }",
      "ps = []\nps[0].‸",
      "ps = []\nps.each { |pl| pl.‸ }",
      "ps = [Player.new]\nps[at].‸",
      "ps.each { |pl| pl.‸ }",
      "[Player.new].each { |*pl| pl.‸ }",
      "[Player.new].inject { |memo, pl| memo.‸ }",
      "{ a: 1 }.each { |k, v| v.‸ }",
      "->(pl) { pl.‸ }",
      "spawn { |pl| pl.‸ }",
      "[Player.new].each { |pl| pl = spawn 1\n pl.‸ }",
    ]);
  });
});

describe("values that are read from themselves", () => {
  it("end, and keep what the other writes say", async () => {
    await all([
      ["ps = [Player.new]\nps << ps.first\nps[0].‸", "equip"],
      ["@ps = [Player.new]\n@ps << @ps.first\n@ps[0].‸", "equip"],
      ["@ps = [Player.new]\n@ps.each { |a| @ps << a }\n@ps[0].‸", "equip"],
      [
        "args.state.ps = [Player.new]\nargs.state.ps << args.state.ps.first\nargs.state.ps[0].‸",
        "equip",
      ],
      [
        "args.state.ps = [Player.new]\nargs.state.ps.each { |a| args.state.ps << a }\nargs.state.ps[0].‸",
        "equip",
      ],
    ]);
    await none([
      "@a = [@b]\n@b = [@a]\n@a[0].foo.‸",
      "@a = []\n@a << @b\n@b = []\n@b << @a\n@a[0].foo.‸",
      "a = [b]\nb = [a]\na[0].x.‸",
      "a = a.map { |x| a }\na[0].‸",
    ]);
  });
});

describe("locals and ivars assigned from an expression", () => {
  it("have its class", async () => {
    for (const v of ["w", "@w"]) {
      await all([
        [`${v} = 16 * 4\n${v}.‸`, "times"],
        [`${v} = args.state.tick_count / 2\n${v}.‸`, "times"],
        [`${v} = [1].map { |x| x.to_s }\n${v}.‸`, "each_slice"],
        [`${v} = [1].map { |x| x.to_s }\n${v}.each { |s| s.‸ }`, "upcase"],
        [`${v} = true ? 'a' : 'b'\n${v}.‸`, "upcase"],
        [`${v} = 3 || 4\n${v}.‸`, "times"],
        [`${v} = Player.find 'a'\n${v}&.‸`, "equip", "x"],
        [`${v} = Player.new.equip(1)\n${v}.‸`, "swing"],
        [`${v} = (Player.new)\n${v}.‸`, "equip"],
        [`${v} = { hp: 1 }.dup\n${v}.‸`, "hp"],
        [`pl = Player.new\n${v} = pl\n${v}.‸`, "equip"],
        [`@list = [Player.new]\n${v} = @list.first\n${v}.‸`, "equip"],
        [`args.state.boss = Enemy.new\n${v} = args.state.boss\n${v}.‸`, "bite"],
      ]);
    }
  });

  it("follow one another, and the write before", async () => {
    await all([
      ["a = 3\nb = a * 2\nc = b.to_s\nc.‸", "upcase"],
      ["a = 3\na = a.to_s\na.‸", "upcase"],
      ["a = 3\na = a.‸", "times"],
      ["a = 'x'\na *= 3\na.‸", "upcase"],
      ["a = [1]\na += [2]\na.‸", "each_slice"],
      ["a = 3\na += 1\na.‸", "times"],
      ["a, b = 'x', 2\na.‸", "upcase"],
      ["a, b = 'x', 2\nb.‸", "times"],
      ["a = 3\n[1].each { |x| b = a + x\nb.‸ }", "times"],
    ]);
  });

  it("an ivar: every write counts, `nil` only alone", async () => {
    const boss = (body: string) => file(`class Boss\n${body}\nend\n`);
    lists(
      await boss(
        "def initialize\n@target = nil\nend\ndef go\n@target = Player.new\nend\ndef tick\n@target.‸\nend",
      ),
      "equip",
    );
    lists(
      await boss(
        "def initialize\n@hp = 3\nend\ndef go\n@hp -= 1\n@hp = @hp - 1\n@hp.‸\nend",
      ),
      "times",
    );
    lists(await tick("@a, @b = 'x', 2\n@b.‸"), "times");
    unknown(await tick("@a = 3\n@a, @b = 'x', 2\n@a.‸"));
    unknown(await boss("def go\n@hp = 3 * 2\n@hp = 'a' * 2\n@hp.‸\nend"));
    unknown(await boss("def go\n@hp = 3\n@hp = compute\n@hp.‸\nend"));
    // Another class's ivar of that name is a different one.
    unknown(
      await boss("def go\n@hp = compute\n@hp.‸\nend\nend\nclass B\n@hp = 3"),
    );
  });

  it("are not guessed", async () => {
    await none([
      "w = compute\nw.‸",
      "w = compute * 2\nw.‸",
      "w = compute ? 1 : 'a'\nw.‸",
      "w = 3\nw = compute\nw.‸",
      "w = w.‸",
      "@w = @w.‸",
      "@a = @b\n@b = @a\n@a.‸",
      "a = b\nb = a\na.‸",
      "w = 1 > 2\nw.‸",
      "a, b = compute\na.‸",
    ]);
  });

  it("a tag still decides", async () => {
    await all([
      ["# @type [Enemy]\nw = 3 * 2\nw.‸", "bite"],
      ["# @type [Enemy]\n@w = 3 * 2\n@w.‸", "bite"],
    ]);
    unknown(await tick("# @type [Nope]\nw = 3 * 2\nw.‸"));
  });

  it("end quickly however often values name each other", async () => {
    const lines = Array.from(
      { length: 60 },
      (_, i) => `v${i + 1} = v${i} > 1 ? v${i} : v${i}`,
    );
    for (const v of ["v", "@v"]) {
      const body = lines.join("\n").replaceAll("v", v);
      const s = await tick(`${v}0 = 3\n${body}\n${v}60.‸`);
      const start = performance.now();
      lists(s, "times");
      assert(performance.now() - start < 500, v);
    }
  });
});

describe("Ruby's own classes", () => {
  it("ranges, symbols and chains of core methods", async () => {
    await all([
      ["(1..5).‸", "each", "to_a", "cover?"],
      ["r = 1..5\nr.‸", "each", "to_a"],
      ["(1..5).each { |i| i.‸ }", "times"],
      ["(1..5).map { |i| i }.‸", "each_slice"],
      [":a.‸", "to_proc", "length"],
      ["'a b'.split.‸", "each_slice"],
      ["'a b'.split.first.‸", "upcase"],
      ["(16 * 4).‸", "times"],
      ["Math.sqrt(2).‸", "floor"],
      ["[].‸", "reject!", "append", "clear", "delete_at"],
      ["{}.‸", "each_value", "transform_values", "intersect_rect?"],
    ]);
    const menu = (await tick("{}.‸")).complete();
    for (const name of ["sum", "x"]) assert(!menu.has(name), name);
    assert(!(await tick("5.‸")).complete().has("pred"));
  });

  it("not another hop of `@return`", async () => {
    unknown(await tick("Player.find('a').equip(1).swing.‸"));
  });

  it("`Math.` and the core constants by name", async () => {
    await all([
      ["Math.‸", "sin", "sqrt", "atan2", "constants"],
      ["Stand‸", "StandardError"],
      ["Tim‸", "Time"],
    ]);
    assert(!(await tick("x = 'a'\nx.‸")).complete().has("StandardError"));
    const own = await file("class Time\nend\nTim‸\n");
    assertEquals(own.complete().all("Time").length, 1);
  });

  it("a rescued error", async () => {
    const more = {
      "app/boom.rb": "class Boom < StandardError\n  def code\n  end\nend\n",
    };
    for (
      const clause of ["=> err", "KeyError => err", "KeyError, Boom => err"]
    ) {
      const s = await tick(`begin\n go\nrescue ${clause}\n err.‸\nend`, more);
      lists(s, "message", "backtrace");
      assert(!s.complete().has("code"), clause);
      lists(
        await tick(`begin\n go\nrescue ${clause}\n er‸\nend`, more),
        "err",
      );
    }
    lists(
      await tick("begin\n go\nrescue Boom => err\n err.‸\nend", more),
      "code",
      "message",
    );
    lists(await tick("Boom.new.‸", more), "code", "message");
    lists(
      await file("def go\n  1\nrescue => e\n  e.message.‸\nend\n"),
      "upcase",
    );
    assert(!(await tick("Player.new.‸")).complete().has("message"));
  });

  it("a `for` variable", async () => {
    await all([
      ["for pl in [Player.new]\n pl.‸\nend", "equip"],
      ["for i in 0..3\n i.‸\nend", "times"],
      ["for i in 0..3\n go\nend\n‸", "i"],
      ["for a, b in [[1, 2]]\n b.‸\nend", "times"],
    ]);
    await none([
      "for x in compute\n x.‸\nend",
      "x = 'a'\nfor x in [1]\n go\nend\nx.‸",
    ]);
  });
});
