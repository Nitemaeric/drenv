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
