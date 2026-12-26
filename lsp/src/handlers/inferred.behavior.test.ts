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
