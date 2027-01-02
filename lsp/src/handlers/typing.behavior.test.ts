// Which method a bare call reaches, and what a local holds after branches,
// loops and blocks. Ruby's answer, or none.
import { describe, it } from "@std/testing/bdd";
import { assertEquals } from "@std/assert";

import { given } from "../testing/scenario.ts";

describe("a bare call and `self.x`: only the side `self` is on", () => {
  const SIDES = `module M
  def reset; end
end
class K
  include M
  def self.reset; end
  def self.only_class; end
  def only_instance; end
  BODY
end
`;
  /** The line hover names and definition jumps to, for `call` in `body`. */
  const goes = async (body: string) => {
    const s = await given({ "app/main.rb": SIDES.replace("BODY", body) });
    return [s.hover()?.split("**")[1] ?? null, s.definition()];
  };
  const at = (name: string, line: number) => [name, [`app/main.rb:${line}`]];

  it("an instance method calls instance methods", async () => {
    assertEquals(await goes("def go; ‸reset; end"), at("M#reset", 2));
    assertEquals(await goes("def go; self.‸reset; end"), at("M#reset", 2));
    assertEquals(
      await goes("def go; [1].each { ‸reset }; end"),
      at("M#reset", 2),
    );
    assertEquals(await goes("def go; ‸only_class; end"), [null, []]);
    assertEquals(await goes("def go; self.‸only_class; end"), [null, []]);
  });

  it("a class method and the class body call class methods", async () => {
    for (
      const body of [
        "def self.go; ‸reset; end",
        "def self.go; self.‸reset; end",
        "class << self; def go; ‸reset; end; end",
        "‸reset",
      ]
    ) assertEquals(await goes(body), at("K.reset", 6), body);
    assertEquals(await goes("def self.go; ‸only_instance; end"), [null, []]);
    assertEquals(await goes("‸only_instance"), [null, []]);
  });

  it("`define_method` runs its block on an instance", async () => {
    assertEquals(
      await goes("define_method(:go) { ‸only_instance }"),
      at("K#only_instance", 8),
    );
    assertEquals(await goes("define_method(:go) { ‸reset }"), at("M#reset", 2));
  });

  it("the name of a `def` is not a call", async () => {
    const s = await given({
      "app/main.rb": "class K\n  class << self\n    def ‸go; end\n  end\nend\n",
    });
    assertEquals(s.definition(), ["app/main.rb:3"]);
  });
});

describe("a local after branches, loops and blocks", () => {
  const CLASSES = `class Foo
  def foo; end
end
class Bar
  def bar; end
end
`;
  const LABEL = { Foo: "foo", Bar: "bar", String: "upcase", Numeric: "times" };
  /** The class the menu after the dot is for: a label only it has. */
  const typeAt = async (body: string) => {
    const s = await given({
      "app/main.rb": `${CLASSES}def tick args\n  ${
        body.replaceAll("\n", "\n  ")
      }\nend\n`,
    });
    const menu = s.complete();
    return Object.entries(LABEL).filter(([, label]) => menu.has(label))
      .map(([cls]) => cls).join() || null;
  };
  const types = (cases: [string, string | null][]) => async () => {
    for (const [body, cls] of cases) {
      assertEquals(await typeAt(body), cls, body);
    }
  };

  it(
    "no type when the writes that can have run last differ",
    types([
      ["x = Foo.new\nif c\n  x = 's'\nend\nx.‸", null],
      ["x = 1\nx = Foo.new unless c\nx.‸", null],
      [
        "x = 1\ncase c\nwhen 1 then x = 's'\nwhen 2 then x = :a\nend\nx.‸",
        null,
      ],
      ["x = 1\n[].each { x = 's' }\nx.‸", null],
      ["x = 1\nwhile c\n  x = 's'\nend\nx.‸", null],
      ["x = 1\nbegin\n  x = Foo.new\n  go\nrescue\n  x.‸\nend", null],
      ["x = Foo.new\nf = -> { x = 1 }\nf.call\nx.‸", null],
    ]),
  );

  it(
    "the one they agree on",
    types([
      [
        "if a\n  x = 'a'\nelsif b\n  x = 'b'\nelse\n  x = 'c'\nend\nx.‸",
        "String",
      ],
      ["x = nil\nx = Foo.new if c\nx.‸", "Foo"],
      ["n = 0\n[1].each { n += 1 }\nn.‸", "Numeric"],
      ["begin\n  x = Foo.new\nrescue\n  x = Foo.new\nend\nx.‸", "Foo"],
    ]),
  );

  it(
    "a write that cannot be the last one says nothing",
    types([
      ["x = 1\nif c\n  x = 's'\nelse\n  x.‸\nend", "Numeric"],
      ["x = Foo.new\nif c\n  x = 's'\n  return\nend\nx.‸", "Foo"],
      ["x = 's'\nif c\n  x = 1\nelse\n  x = 2\nend\nx.‸", "Numeric"],
      ["x = 's'\ndef inner\n  x = 5\nend\nx.‸", "String"],
      // The block's `x` is its own.
      ["[1].each { x = 's' }\nx = 1\n[1].each { x.‸ }", "Numeric"],
    ]),
  );

  it(
    "`||=` keeps an object, and `&&=` replaces it",
    types([
      ["x = Foo.new\nx ||= 's'\nx.‸", "Foo"],
      ["x = nil\nx ||= Foo.new\nx.‸", "Foo"],
      ["x = Foo.new\nx &&= 's'\nx.‸", "String"],
      ["x = [Foo.new].first\nx ||= 's'\nx.‸", null],
    ]),
  );

  it("an argument that is replaced only sometimes", async () => {
    const run = async (body: string) => {
      const s = await given({
        "app/main.rb": `# @param x [String]\ndef run(x, y)\n${body}\nend\n`,
      });
      const menu = s.complete();
      return [menu.has("upcase"), menu.has("times")];
    };
    assertEquals(await run("x = 5 if c\nx.‸"), [false, false]);
    assertEquals(await run("x ||= 's'\nx.‸"), [true, false]);
    assertEquals(await run("y ||= 's'\ny.‸"), [false, false]);
    assertEquals(await run("y = 's'\ny.‸"), [true, false]);
  });

  it("only the keys every hash has", async () => {
    const s = await given({
      "app/main.rb":
        "def tick args\n  h = { x: 2, a: 1 }\n  h = { x: 3, b: 1 } if c\n  h.‸\nend\n",
    });
    const menu = s.complete();
    assertEquals(["x", "a", "b"].filter((k) => menu.has(k)), ["x"]);
  });

  it("hover and definition still find a method of either class", async () => {
    const s = await given({
      "app/main.rb":
        `${CLASSES}def tick args\n  x = Foo.new\n  x = Bar.new if c\n  x.‸foo\nend\n`,
    });
    assertEquals(s.definition(), ["app/main.rb:2"]);
    assertEquals(s.hover()?.startsWith("**Foo#foo**"), true);
  });
});

describe("a variable seen to hold only nil", () => {
  /** `to_a` is nil's, `go` the project's. */
  const menuOf = async (main: string) => {
    const s = await given({
      "app/main.rb": `class Foo\n  def go; end\nend\n${main}`,
    });
    const menu = s.complete();
    return ["nil?", "to_a", "go"].filter((label) => menu.has(label));
  };
  const game = (body: string) =>
    `class Game\n  attr_accessor :foo\n  def initialize; @foo = nil; end\n  def tick\n    ${body}\n  end\nend\n`;

  it("has no class of its own", async () => {
    for (
      const main of [
        game("@foo.‸"),
        game("foo = @foo\n    foo.‸"),
        "def tick args\n  foo = nil\n  foo.‸\nend\n",
        "def tick args\n  foo = nil if c\n  foo.‸\nend\n",
        "def tick args\n  args.state.foo = nil\n  args.state.foo.‸\nend\n",
      ]
    ) assertEquals(await menuOf(main), ["nil?"], main);
  });

  it("is what another write puts in it", async () => {
    for (
      const main of [
        game("@foo ||= Foo.new\n    @foo.‸"),
        "def tick args\n  foo = nil\n  foo ||= Foo.new\n  foo.‸\nend\n",
        "def tick args\n  foo = nil\n  [1].each { foo = Foo.new }\n  foo.‸\nend\n",
      ]
    ) assertEquals(await menuOf(main), ["nil?", "go"], main);
  });

  it("`nil` and a constant that is nil are nil", async () => {
    for (
      const main of [
        "def tick args\n  nil.‸\nend\n",
        "NONE = nil\ndef tick args\n  NONE.‸\nend\n",
      ]
    ) assertEquals(await menuOf(main), ["nil?", "to_a"], main);
  });
});

describe("`args` and aliases of the engine's values", () => {
  const isEngine = async (main: string, ...labels: string[]) => {
    const menu = (await given({ "app/main.rb": main })).complete();
    return labels.every((label) => menu.has(label));
  };
  const all =
    (expected: boolean, label: string, cases: string[]) => async () => {
      for (const main of cases) {
        assertEquals(await isEngine(main, label), expected, main);
      }
    };
  const tick = (body: string) => `def tick args\n  ${body}\nend\n`;
  const CAM = "class Cam\n  def args; 'mine'; end\n";

  it(
    "is the engine's as the tick's argument and where that is passed on",
    all(true, "outputs", [
      tick("args.‸"),
      tick("[1].each { |i| args.‸ }"),
      `def draw(args)\n  args.‸\nend\n${tick("draw(args)")}`,
      `def draw(x, args:)\n  args.‸\nend\n${tick("draw(1, args: args)")}`,
      // Not called yet: what the name means in DragonRuby.
      "def draw(args)\n  args.‸\nend\n",
      "def go\n  args = $gtk.args\n  args.‸\nend\n",
      "GTK.on_tick_count(1) do |args|\n  args.‸\nend\n",
      `class Cam\n  attr_accessor :args\nend\n${tick("Cam.new.args.‸")}`,
    ]),
  );

  it(
    "is not where something else binds the name",
    all(false, "outputs", [
      "def log(*args)\n  args.‸\nend\n",
      "def log(args = {})\n  args.‸\nend\n",
      "# @param args [Array<String>]\ndef log(args)\n  args.‸\nend\n",
      `def log(args)\n  args.‸\nend\n${tick("log 'a'")}`,
      tick("[1, 2].each { |args| args.‸ }"),
      "def go\n  args = { x: 1 }\n  args.‸\nend\n",
      `${CAM}  def go; args.‸; end\nend\n`,
      `${CAM}end\n${tick("Cam.new.args.‸")}`,
    ]),
  );

  const kept = (params: string, value = "args") =>
    `class Cam\n  def initialize(${params}); @args = ${value}; end\n  def go; @args.‸; end\nend\n`;
  it(
    "`@args` is the engine's where nothing else is assigned to it",
    all(true, "outputs", [
      kept("args"),
      kept("args: nil"),
      `${kept("args")}${tick("Cam.new(args)")}`,
      kept("x", "compute"),
      kept("x", "nil"),
      "class Cam\n  attr_accessor :args\n  def go; @args.‸; end\nend\n",
      "class A\n  def initialize(*args); @args = args; end\nend\nclass Cam\n  def go; @args.‸; end\nend\n",
    ]),
  );
  it(
    "and not where something else is",
    all(false, "outputs", [
      kept("*args"),
      kept("args = {}"),
      kept("x", "{ x: 1 }"),
      kept("x", "x"),
      `class Cam\n  def go; @args.‸; end\nend\nclass B < Cam\n  def initialize(*args); @args = args; end\nend\n`,
    ]),
  );
  it("`@args` completes the hash it is instead", async () => {
    assertEquals(await isEngine(kept("x", "{ x: 1 }"), "x", "keys"), true);
  });

  it("completes the hash or list it is instead", async () => {
    assertEquals(
      await isEngine("def go\n  args = { x: 1 }\n  args.‸\nend\n", "x", "keys"),
      true,
    );
  });

  it(
    "an alias is what every assignment that can have run last says",
    all(true, "labels", [
      tick("o = args.outputs\n  [1].each { o.‸ }"),
      tick("o = nil\n  o ||= args.outputs\n  o.‸"),
      tick(
        "if c\n    o = args.outputs\n  else\n    o = args.outputs\n  end\n  o.‸",
      ),
    ]),
  );
  it(
    "and nothing when they differ",
    all(false, "labels", [
      tick("if c\n    o = 's'\n  else\n    o = args.outputs\n  end\n  o.‸"),
      tick("if c\n    o = args.outputs\n  else\n    o = 's'\n  end\n  o.‸"),
      tick("o = args.outputs\n  o = [1] if c\n  o.‸"),
    ]),
  );
});

describe("the cost of locals that depend on each other", () => {
  /** How often one completion after an edit asks the syntax tree for a field. */
  const work = async (lines: string[], last: string) => {
    const s = await given({
      "app/main.rb": `def tick args\n  ${
        lines.join("\n  ")
      }\n  ${last}.‸\nend\n`,
    });
    s.insert("s");
    const node = Object.getPrototypeOf(
      s.ctx.ws.fileTree(s.uri)!.rootNode,
    ) as { childForFieldName: (name: string) => unknown };
    const real = node.childForFieldName;
    let count = 0;
    node.childForFieldName = function (name) {
      count++;
      return real.call(this, name);
    };
    try {
      assertEquals(s.complete().has("select"), true, `${last} is a list`);
    } finally {
      node.childForFieldName = real;
    }
    return count;
  };
  const times = (n: number, line: (i: number) => string) =>
    Array.from({ length: n }, (_, i) => line(i));

  it("a chain of hundreds keeps its type", async () => {
    const lines = times(400, (i) => `v${i + 1} = v${i}.map { |x| x }`);
    await work(["v0 = [1]", ...lines], "v400");
  });

  for (
    const [name, program] of Object.entries({
      "a chain of locals": (n: number) =>
        [
          ["v0 = [1]", ...times(n, (i) => `v${i + 1} = v${i}.map { |x| x }`)],
          `v${n}`,
        ] as const,
      "one local written again and again": (n: number) =>
        [["v = [1]", ...times(n, () => "v = v + [1]")], "v"] as const,
    })
  ) {
    it(`grows with their number, not its square: ${name}`, async () => {
      const [lines, last] = program(15);
      const [more, end] = program(60);
      const few = await work([...lines], last);
      const many = await work([...more], end);
      // Four times the lines: four times the work, and a little to spare.
      assertEquals(many < few * 6, true, `${few} -> ${many}`);
    });
  }
});

describe("an instance variable belongs to one object", () => {
  /** What the menu after the dot is for. */
  const typeAt = async (main: string) => {
    const menu = (await given({ "app/main.rb": main })).complete();
    return Object.entries({ String: "upcase", Numeric: "times", Foo: "foo" })
      .filter(([, label]) => menu.has(label)).map(([cls]) => cls).join() ||
      null;
  };
  const all = async (cases: [string, string | null][]) => {
    for (const [main, cls] of cases) {
      assertEquals(await typeAt(main), cls, main);
    }
  };
  const G = (body: string) =>
    `class G\n  ${body.replaceAll("\n", "\n  ")}\nend\n`;

  it("the class and its instances do not share it", () =>
    all([
      [G("@x = 's'\ndef go; @x.‸; end"), null],
      [G("def self.setup; @x = 's'; end\ndef go; @x.‸; end"), null],
      [
        G("class << self\n  def up; @x = 's'; end\nend\ndef go; @x.‸; end"),
        null,
      ],
      [
        G("@x = 's'\ndef initialize; @x = 1; end\ndef go; @x.‸; end"),
        "Numeric",
      ],
      [
        G("@x = 's'\ndef initialize; @x = 1; end\ndef self.go; @x.‸; end"),
        "String",
      ],
      [G("@x = 's'\nclass << self\n  def go; @x.‸; end\nend"), "String"],
      // `define_method` runs its block on an instance.
      [
        G("def initialize; @x = 1; end\ndefine_method(:go) { @x.‸ }"),
        "Numeric",
      ],
      // Each class has its own.
      [`${G("@x = 's'")}class H < G\n  def self.go; @x.‸; end\nend\n`, null],
    ]));

  it("a module that is its own `self` does", () =>
    all([
      [
        "module M\n  extend self\n  @x = 's'\n  def go; @x.‸; end\nend\n",
        "String",
      ],
      [
        "module M\n  @x = 's'\n  def go; @x.‸; end\n  module_function :go\nend\n",
        "String",
      ],
      [
        "module M\n  def go; @x.‸; end\nend\nclass G\n  extend M\n  @x = 's'\nend\n",
        "String",
      ],
    ]));

  it("a subclass writes its parent's", () =>
    all([
      [
        `${
          G("def initialize; @x = 1; end\ndef go; @x.‸; end")
        }class H < G\n  def initialize; @x = 's'; end\nend\n`,
        null,
      ],
      [
        `${
          G("def go; @x.‸; end")
        }class H < G\n  def initialize; @x = 's'; end\nend\n`,
        "String",
      ],
      [
        "module M\n  def go; @x.‸; end\nend\nclass G\n  include M\n  def initialize; @x = 's'; end\nend\n",
        "String",
      ],
      // Another subclass's is another object's.
      [
        `class G; end\nclass H < G\n  def initialize; @x = 1; end\nend\nclass I < G\n  def initialize; @x = 's'; end\n  def go; @x.‸; end\nend\n`,
        "String",
      ],
    ]));

  describe("its `attr_accessor` writes it too", () => {
    const FOO =
      "class Foo\n  def foo; end\nend\nclass Bar\n  def bar; end\nend\n";
    /** A class whose `@x` starts as `value`, and what `tick` does to it. */
    const game = (value: string, body: string, rest = "") =>
      `${FOO}class G\n  attr_accessor :x\n  def initialize; @x = ${value}; end\n  def go; @x.‸; end\n${rest}end\ndef tick args\n  ${body}\nend\n`;

    it("a write from outside", () =>
      all([
        [game("1", "g = G.new\n  g.x = 's'"), null],
        [game("1", "G.new.x = compute"), null],
        [game("1", "g = G.new\n  g.x += 1"), "Numeric"],
        [game("nil", "g = G.new\n  g.x = 's'"), "String"],
        [
          game("nil", "args.state.g = G.new\n  args.state.g.x = Foo.new"),
          "Foo",
        ],
        // What `g` is, is not known: it can be a `G`.
        [game("1", "", "  def hit(g); g.x = 's'; end\n"), null],
        [game("1", "", "  def hit(g); g.x = compute; end\n"), "Numeric"],
      ]));

    it("`self.x =` in the class", () =>
      all([
        [game("Foo.new", "", "  def swap; self.x = Bar.new; end\n"), null],
        [game("Foo.new", "", "  def swap; self.x = Foo.new; end\n"), "Foo"],
        [
          game("Foo.new", "", "  def self.swap; self.x = Bar.new; end\n"),
          "Foo",
        ],
      ]));

    it("hover and definition then find the other class's method", async () => {
      const s = await given({
        "app/main.rb": game(
          "Foo.new",
          "",
          "  def swap; self.x = Bar.new; end\n",
        )
          .replace("@x.‸", "@x.‸bar"),
      });
      assertEquals(s.definition(), ["app/main.rb:5"]);
      assertEquals(s.hover()?.startsWith("**Bar#bar**"), true);
    });

    it("not a write to something else", () =>
      all([
        [game("1", "f = Foo.new\n  f.x = 's'"), "Numeric"],
        [game("1", "h = {}\n  h.x = 's'"), "Numeric"],
        [game("1", "args.state.x = 's'"), "Numeric"],
        [game("1", "args.state.foo.x = 's'"), "Numeric"],
        [game("1", "args.outputs.x = 's'"), "Numeric"],
        [game("1", "x = 's'"), "Numeric"],
        // No `attr_accessor`: nothing outside writes it.
        [
          game("1", "compute.x = 's'").replace("attr_accessor", "attr_reader"),
          "Numeric",
        ],
      ]));

    it("a list it reads is added to", async () => {
      const list = (body: string, inside = "") =>
        `class G\n  attr_reader :x\n  def initialize; @x = [1]; end\n  def go; @x.last.‸; end\n${inside}end\ndef tick args\n  g = G.new\n  ${body}\nend\n`;
      await all([
        [list(""), "Numeric"],
        [list("g.x << 2"), "Numeric"],
        [list("g.x << 's'"), null],
        [list("g.x.push 's'"), null],
        [list("", "  def add; x << 's'; end\n"), null],
        [list("", "  def add; x = []; x << 's'; end\n"), "Numeric"],
      ]);
    });
  });
});

describe("`args.outputs.debug`", () => {
  const tick = (body: string) =>
    given({ "app/main.rb": `def tick args\n  ${body}\nend\n` });

  it("is an Array that also has `watch`", async () => {
    for (
      const body of ["args.outputs.debug.‸", "o = args.outputs.debug\n  o.‸"]
    ) {
      const menu = (await tick(body)).complete();
      assertEquals(
        ["watch", "watch_fps", "each_slice", "nil?", "push"].filter((l) =>
          menu.all(l).length !== 1
        ),
        [],
        body,
      );
      assertEquals(menu.top(2), ["watch", "watch_fps"]);
    }
  });

  it("has hover on its own methods and on Array's", async () => {
    const title = async (body: string) =>
      (await tick(body)).hover()?.split("**")[1];
    assertEquals(
      await title("args.outputs.debug.‸watch 1"),
      "args.outputs.debug.watch",
    );
    assertEquals(await title("args.outputs.debug.‸reverse"), "Array#reverse");
  });

  it("`sprites` and the like have no `watch`", async () => {
    const menu = (await tick("args.outputs.sprites.‸")).complete();
    assertEquals([menu.has("watch"), menu.has("each_slice")], [false, true]);
  });
});

describe("a hash key named like a method of Hash", () => {
  const tick = (body: string) =>
    given({ "app/main.rb": `def tick args\n  ${body}\nend\n` });
  const H = "{ size: 'big', count: 2, hp: 's' }";

  it("the method answers `h.size`", async () => {
    for (
      const [body, cls] of [
        [`args.state.h ||= ${H}\n  args.state.h.size.‸`, "times"],
        [`args.state.h = ${H}\n  n = args.state.h.size\n  n.‸`, "times"],
        [`h = ${H}\n  h.size.‸`, "times"],
        [`args.state.h = ${H}\n  args.state.h.hp.‸`, "upcase"],
        // An entity reads the field.
        ["args.state.e.size = 'big'\n  args.state.e.size.‸", "upcase"],
      ]
    ) {
      const menu = (await tick(body)).complete();
      assertEquals(
        ["times", "upcase"].filter((l) => menu.has(l)),
        [cls],
        body,
      );
    }
  });

  it("is listed once after a dot, as the method, and as a key after `[:`", async () => {
    for (
      const [set, on] of [["h =", "h"], ["args.state.h =", "args.state.h"]]
    ) {
      const dot = (await tick(`${set} ${H}\n  ${on}.‸`)).complete();
      for (const name of ["size", "count", "hp"]) {
        assertEquals(dot.all(name).length, 1, name);
      }
      assertEquals([dot.item("size")?.kind, dot.item("hp")?.kind], [2, 5]);
      const keys = (await tick(`${set} ${H}\n  ${on}[:‸]`)).complete();
      assertEquals(keys.labels.toSorted(), ["count", "hp", "size"]);
    }
  });

  it("what its key holds is not offered on what the method returns", async () => {
    const menu = (await tick(
      "args.state.h = { values: { deep: 1 } }\n  args.state.h.values.‸",
    )).complete();
    assertEquals([menu.has("deep"), menu.has("each_slice")], [false, true]);
  });
});

describe("a Float has no Integer methods", () => {
  const tick = (body: string) =>
    given({ "app/main.rb": `def tick args\n  ${body}\nend\n` });
  /** Whether the menu has `times`. `floor` is always there. */
  const counts = async (body: string) => {
    const menu = (await tick(body)).complete();
    assertEquals(menu.has("floor"), true, body);
    return menu.has("times");
  };

  it("where it is certainly one", async () => {
    for (
      const body of [
        "1.5.‸",
        "x = 1.5\n  x.‸",
        "x = -1.5\n  x.‸",
        "x = 1.5 * 2\n  x.‸",
        "x = 2 * 1.5\n  x.‸",
        "x = 1.5\n  x += 1\n  x.‸",
        "x = 3.to_f\n  x.‸",
        "x = Math.sqrt(4)\n  x.‸",
        "x = Math::PI\n  x.‸",
        "[1.5, 2.5].each { |x| x.‸ }",
        "x = 1.5\n  x = 2.5 if c\n  x.‸",
      ]
    ) assertEquals(await counts(body), false, body);
  });

  it("not where it can be an Integer", async () => {
    for (
      const body of [
        "1.‸",
        "x = 1\n  x.‸",
        "x = 3 / 2\n  x.‸",
        "x = 1.5.floor\n  x.‸",
        "x = 1.5\n  x = 2 if c\n  x.‸",
        "x = 2\n  x = 1.5 if c\n  x.‸",
        "x = c ? 1.5 : 2\n  x.‸",
        "[1.5, 2].each { |x| x.‸ }",
        "x = Math.pow(2, 2)\n  x.‸",
      ]
    ) assertEquals(await counts(body), true, body);
  });

  it("nor hover on one", async () => {
    assertEquals((await tick("x = 1.5\n  x.‸times { }")).hover(), null);
    const title = (await tick("x = 2\n  x.‸times { }")).hover()?.split("**")[1];
    assertEquals(title, "Numeric#times");
  });
});

describe("a hash that gets the missing keys later", () => {
  const warns = async (line: string) =>
    (await given({
      "app/main.rb":
        `def tick args\n  p = { x: 1 }\n  ${line}\n  Geometry.distance(p, { x: 1, y: 2 })‸\nend\n`,
    })).diagnostics().length;

  it("brings no warning about its shape", async () => {
    assertEquals(await warns(""), 1);
    for (const line of ["p.y = 2", "p[:y] = 2", "p.update(y: 2)"]) {
      assertEquals(await warns(line), 0, line);
    }
  });
});

describe("a local that holds a hash, or something unknown", () => {
  const menuOf = async (body: string) =>
    (await given({
      "app/main.rb": `def tick args\n  ${body.replaceAll("\n", "\n  ")}\nend\n`,
    })).complete();
  const LOOP = (start: string, on: string) =>
    `min = ${start}\nfor p in points\n  min = p if p.x < 1\nend\n${on}`;

  it("offers the hash's keys, and no class", async () => {
    const menu = await menuOf(LOOP("{ x: 1, y: 2 }", "min.‸"));
    assertEquals(menu.top(2), ["x", "y"]);
    assertEquals([menu.has("nil?"), menu.has("each_pair")], [true, false]);
    assertEquals(
      (await menuOf("h = { x: 1, a: 1 }\nh = { x: 2 } if c\nh = go if d\nh.‸"))
        .top(2),
      ["x", "nil?"],
    );
  });

  it("not where another value is no hash", async () => {
    for (
      const body of [
        "h = { x: 1 }\nh = 's' if c\nh = go if d\nh.‸",
        LOOP("compute", "min.‸"),
        "h = { x: 1 }\nh = go\nh.‸",
      ]
    ) assertEquals((await menuOf(body)).has("x"), false, body);
  });
});

describe("numbers and lists, by DragonRuby's own methods", () => {
  const menuOf = async (body: string) =>
    (await given({ "app/main.rb": `def tick args\n  ${body}\nend\n` }))
      .complete();

  it("have the class the engine returns", async () => {
    for (
      const [body, label] of [
        ["x = 3.idiv(2)\n  x.‸", "times"],
        ["x = 3.greater(2)\n  x.‸", "floor"],
        ["x = 3.lerp(5, 0.1)\n  x.‸", "floor"],
        ["3.map { |i| i.to_s }.‸", "each_slice"],
        ["3.map { |i| i.to_s }.first.‸", "upcase"],
        ["3.times.map { |i| i }.‸", "each_slice"],
        ["3.times.map { |i| i.‸ }", "times"],
        ["[1, 2].sum.‸", "times"],
        ["['a'].sum { |s| s.length }.‸", "times"],
        ["[1].map_with_index { |x, i| x.to_s }.last.‸", "upcase"],
        ["l = []\n  l.push_back 's'\n  l.pop_front.‸", "upcase"],
      ]
    ) assertEquals((await menuOf(body!)).has(label!), true, body);
  });

  it("not where it depends on what is not known", async () => {
    for (
      const body of ["[go].sum.‸", "[1].sum { |x| go }.‸", "[1].sum(go).‸"]
    ) {
      assertEquals((await menuOf(body)).has("floor"), false, body);
    }
  });

  it("are listed", async () => {
    const list = await menuOf("[].‸");
    for (const name of ["label", "sprite", "pop_back", "map_with_index"]) {
      assertEquals(list.all(name).length, 1, name);
    }
    assertEquals((await menuOf("3.‸")).has("each"), true);
  });
});

describe("an `attr` reader", () => {
  const menuOf = async (body: string, rest = "") =>
    (await given({
      "app/main.rb":
        `class Foo\n  def foo; end\nend\nclass Pl\n  attr_accessor :hp, :foo, :list\n  attr_reader :none\n  def initialize\n    @hp = 10\n    @foo = Foo.new\n    @list = [Foo.new]\n    @none = nil\n  end\n${rest}end\nclass Kid < Pl; end\ndef tick args\n  pl = Pl.new\n  ${body}\nend\n`,
    })).complete();

  it("returns what its variable holds", async () => {
    for (
      const [body, label] of [
        ["pl.hp.‸", "times"],
        ["n = pl.hp\n  n.‸", "times"],
        ["pl.foo.‸", "foo"],
        ["Kid.new.foo.‸", "foo"],
        ["pl.list.each { |f| f.‸ }", "foo"],
        ["args.state.pl = Pl.new\n  args.state.pl.hp.‸", "times"],
        ["(pl.hp + 1).‸", "times"],
      ]
    ) assertEquals((await menuOf(body!)).has(label!), true, body);
  });

  it("nothing where that is not certain", async () => {
    for (
      const [body, rest] of [
        ["pl.hp = 's'\n  pl.hp.‸"],
        ["pl.none.‸"],
        ["pl.hp.‸", "  def hp; go; end\n"],
        ["pl.hp.‸", "  def hurt; @hp = go; end\n"],
        // `go` can be anything that has an `hp`.
        ["go.hp.‸"],
      ]
    ) {
      const menu = await menuOf(body!, rest);
      assertEquals([menu.has("times"), menu.has("nil?")], [false, true], body);
    }
  });
});

describe("`it`, the argument of a block without parameters", () => {
  const typed = async (body: string) =>
    (await given({ "app/main.rb": `def tick args\n  ${body}\nend\n` }))
      .complete().has("times");

  it("is what the block is given", async () => {
    for (
      const body of [
        "[1].each { it.‸ }",
        "[1].each do\n    it.‸\n  end",
        "[[1]].each { it.each { it.‸ } }",
        "[1].each_with_index { it.‸ }",
        "[1].map { it + 1 }.first.‸",
      ]
    ) assertEquals(await typed(body), true, body);
  });

  it("not where it is something else", async () => {
    for (
      const body of [
        "it.‸",
        "[1].each { |x| it.‸ }",
        "it = 's'\n  [1].each { it.‸ }",
        "go { it.‸ }",
        "['s'].each { it.‸ }",
      ]
    ) assertEquals(await typed(body), false, body);
  });
});

describe("an instance of a class with `attr_gtk`", () => {
  it("has its readers after a dot", async () => {
    const menuOf = async (body: string) =>
      (await given({
        "app/main.rb":
          `class Game\n  attr_gtk\n  def outputs; 1; end\nend\nclass Foo; end\ndef tick args\n  ${body}.‸\nend\n`,
      })).complete();
    const menu = await menuOf("Game.new");
    assertEquals(menu.item("args")?.detail, "args");
    assertEquals(menu.item("state")?.detail, "args.state");
    assertEquals(menu.all("outputs").length, 1);
    assertEquals(menu.item("outputs")?.detail === "args.outputs", false);
    assertEquals((await menuOf("Foo.new")).has("state"), false);
  });
});
