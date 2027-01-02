// Which method a call reaches, where hover, definition, completion and
// signature help have to say the same. Every expectation is what
// `recv.method(:name)` gives in Ruby 3.4.
import { describe, it } from "@std/testing/bdd";
import { assertEquals } from "@std/assert";

import { CURSOR, given, MAIN } from "../testing/scenario.ts";

/** What each feature says of the call at the cursor: the method hover names,
 * the places definition jumps to, whether completion lists it, and the
 * signature once `(` is typed. */
const ask = async (files: string | Record<string, string>) => {
  const all = typeof files === "string" ? { [MAIN]: files } : files;
  const s = await given(all);
  const word = Object.values(all).join("\n").split(CURSOR)[1]
    .match(/^\w+[?!]?/)![0];
  const typed = (to: string) =>
    Object.fromEntries(
      Object.entries(all).map(([path, text]) => [
        path,
        text.replace(new RegExp(`${CURSOR}${word}(\\(\\))?`), to),
      ]),
    );
  return {
    hover: s.hover()?.match(/^\*\*(.*?)\*\*/)?.[1] ?? null,
    def: s.definition().map((d) => d.replace(`${MAIN}:`, "")),
    menu: (await given(typed(`${word}${CURSOR}`))).complete().has(word),
    sign: (await given(typed(`${word}(${CURSOR})`))).signature()?.label ?? null,
  };
};

const NOTHING = { hover: null, def: [], menu: false, sign: null };

describe("a method of the other side", () => {
  const HEAD = `module M; def mixed(a); end; end
class K; include M; def inst(a); end; def self.cls(a); end; end
class Kid; extend M; end
Point = Struct.new(:x)
HERO = K.new
class Other; def inst(a); end; def self.cls(a); end; end
`;
  for (
    const call of [
      "K.‸inst",
      "K.‸mixed",
      "K.new.‸cls",
      "HERO.‸cls",
      "Kid.new.‸mixed",
      "Point.‸x",
      "# @param k [K]\ndef go(k)\n  k.‸cls\nend",
    ]
  ) {
    it(`answers nothing: ${call.replaceAll("\n", "; ")}`, async () => {
      assertEquals(await ask(HEAD + call), NOTHING);
    });
  }

  it("answers on its own side", async () => {
    assertEquals(await ask(`${HEAD}K.new.‸mixed`), {
      hover: "M#mixed",
      def: ["1"],
      menu: true,
      sign: "K.new.mixed(a)",
    });
    assertEquals(await ask(`${HEAD}Kid.‸mixed`), {
      hover: "M#mixed",
      def: ["1"],
      menu: true,
      sign: "Kid.mixed(a)",
    });
  });

  it("does not answer by name on a chain that is not all known", async () => {
    assertEquals(
      await ask("class K < Unknown; def inst(a); end; end\nK.‸inst"),
      NOTHING,
    );
  });
});

describe("a method a class gets from outside its body: all four agree", () => {
  const HEAD = `module Tools; def tool(a, b = 1); end; end
class Other; def tool(z); end; def self.tool(z); end; end
class K; def own(o); end; end
k = K.new
`;
  const cases: [string, string, string, string][] = [
    ["include Tools\nk.‸tool", "Tools#tool", "1", "k.tool(a, b = 1)"],
    ["K.include Tools\nk.‸tool", "Tools#tool", "1", "k.tool(a, b = 1)"],
    ["K.extend Tools\nK.‸tool", "Tools#tool", "1", "K.tool(a, b = 1)"],
    ["k.extend(Tools)\nk.‸tool", "Tools#tool", "1", "k.tool(a, b = 1)"],
    ["Array.include Tools\n[1].‸tool", "Tools#tool", "1", "[1].tool(a, b = 1)"],
    [
      "class Object; def tool(q); end; end\nk.‸tool",
      "Object#tool",
      "5",
      "k.tool(q)",
    ],
    [
      "class Array; def tool(q); end; end\n[1].‸tool",
      "Array#tool",
      "5",
      "[1].tool(q)",
    ],
    [
      "K.class_eval do\n  def tool(q); end\nend\nk.‸tool",
      "K#tool",
      "6",
      "k.tool(q)",
    ],
    ["def K.tool(q); end\nK.‸tool", "K.tool", "5", "K.tool(q)"],
    [
      "module Deep\n  K.class_eval do\n    def tool(q); end\n  end\nend\nk.‸tool",
      "K#tool",
      "7",
      "k.tool(q)",
    ],
    [
      "class Zed\n  def K.tool(q); end\nend\nK.‸tool",
      "K.tool",
      "6",
      "K.tool(q)",
    ],
    [
      "K.send(:define_method, :tool) { |q| q }\nk.‸tool",
      "K#tool",
      "5",
      "k.tool(q)",
    ],
    [
      "module Hook\n  def self.included(base); base.extend(Tools); end\nend\n" +
      "class K; include Hook; end\nK.‸tool",
      "Tools#tool",
      "1",
      "K.tool(a, b = 1)",
    ],
  ];
  for (const [code, title, line, label] of cases) {
    it(code.replaceAll("\n", "; "), async () => {
      assertEquals(await ask(HEAD + code), {
        hover: title,
        def: [line],
        menu: true,
        sign: label,
      });
    });
  }

  it("a bare call completes and signs them too", async () => {
    for (
      const code of [
        "K.include Tools\nclass K; def go; ‸tool; end; end",
        "K.extend Tools\nclass K; def self.go; ‸tool; end; end",
        "include Tools\n‸tool",
      ]
    ) {
      const { menu, sign } = await ask(HEAD + code);
      assertEquals([menu, sign], [true, "tool(a, b = 1)"], code);
    }
  });

  it("a comment above one is its documentation", async () => {
    const s = await given(
      `${HEAD}module Deep\n  # Lifts it.\n  def K.tool(q); end\nend\nK.‸tool`,
    );
    assertEquals(s.hover()?.includes("Lifts it."), true);
  });

  it("a hook adds to the classes that include its module only", async () => {
    const hook =
      "module Hook\n  def self.included(base); base.extend(Tools); end\nend\n";
    assertEquals(await ask(`${HEAD}${hook}K.‸tool`), NOTHING);
    assertEquals(
      await ask(`${HEAD}${hook}class K; include Hook; end\nk.‸tool`),
      NOTHING,
    );
  });

  it("`module_function` in another file than the def", async () => {
    assertEquals(
      await ask({
        "app/a.rb": "module Util; def help(a); end; end\n",
        [MAIN]: "module Util; module_function :help; end\nUtil.‸help",
      }),
      {
        hover: "Util.help",
        def: ["app/a.rb:1"],
        menu: true,
        sign: "Util.help(a)",
      },
    );
  });

  it("an addition that may be to another class is not in the menu", async () => {
    // `thing` does not type: hover says what the name is, completion does not
    // offer it after every dot.
    const { hover, menu } = await ask(`${HEAD}thing.extend(Tools)\nk.‸tool`);
    assertEquals([hover, menu], ["Tools#tool", false]);
  });
});

describe("a bare call", () => {
  const CAMERA = "class Camera; def clamp_to(a, b); end; end\n";

  it("reaches the top-level def, not a class's of the same name", async () => {
    const top = { hover: "clamp_to", menu: true, sign: "clamp_to(v)" };
    for (
      const [code, line] of [
        ["def clamp_to(v); end\n‸clamp_to", "2"],
        ["def clamp_to(v); end\nclass P; def t; ‸clamp_to; end; end", "2"],
        ["class P; def t; ‸clamp_to; end; end\ndef clamp_to(v); end", "3"],
        [
          "module P; def t; [1].each { ‸clamp_to }; end; end\n" +
          "def clamp_to(v); end",
          "3",
        ],
      ]
    ) {
      assertEquals(await ask(CAMERA + code), { ...top, def: [line] }, code);
    }
    assertEquals(
      await ask({
        "app/camera.rb": CAMERA,
        "app/helpers.rb": "def clamp_to(v); end\n",
        [MAIN]: "class P; def t; ‸clamp_to; end; end\n",
      }),
      { ...top, def: ["app/helpers.rb:1"] },
    );
  });

  it("does not reach an unrelated class's method", async () => {
    for (const code of ["‸clamp_to", "class P; def t; ‸clamp_to; end; end"]) {
      assertEquals(await ask(CAMERA + code), NOTHING, code);
    }
  });

  it("reaches what a subclass or the includer defines", async () => {
    for (const base of ["class Base", "module Base"]) {
      const kid = base[0] === "c"
        ? "class Kid < Base"
        : "class Kid\ninclude Base";
      const { hover, def } = await ask(
        `${CAMERA}${base}; def t; ‸clamp_to; end; end\n` +
          `${kid}\ndef clamp_to(k); end\nend`,
      );
      assertEquals(hover, "Kid#clamp_to", base);
      assertEquals(def.length, 1, base);
    }
  });

  it("reaches what is added from outside the class", async () => {
    assertEquals(
      await ask(
        `${CAMERA}module M; def clamp_to(m); end; end\nP.include M\n` +
          "class P; def t; ‸clamp_to; end; end",
      ),
      { hover: "M#clamp_to", def: ["2"], menu: true, sign: "clamp_to(m)" },
    );
  });

  it("at top level reaches `def self.x` of the main object", async () => {
    const { hover, def } = await ask(
      `${CAMERA}def self.go; ‸clamp_to; end\ndef self.clamp_to(v); end`,
    );
    assertEquals([hover, def], ["clamp_to", ["3"]]);
  });
});

describe("the block of `Struct.new do` and the like is a class body", () => {
  const OTHER = "class Other; def x(z); end; def norm(z); end; end\n";
  for (
    const [code, hover, line, sign] of [
      [
        "module Game\n  def self.norm(m); end\n" +
        "  Point = Struct.new(:x) do\n    def norm(a); end\n" +
        "    def far; ‸norm; end\n  end\nend",
        "Game::Point#norm",
        "5",
        "norm(a)",
      ],
      [
        "Point = Struct.new(:x) do\n  def norm(a); end\n" +
        "  def far; self.‸norm; end\nend",
        "Point#norm",
        "3",
        "self.norm(a)",
      ],
      [
        "Point = Struct.new(:x) do\n  def far; ‸x; end\nend",
        "Point#x",
        "2",
        "x()",
      ],
      [
        "Point = Struct.new(:x) do\n  def self.norm(s); end\n  ‸norm\nend",
        "Point.norm",
        "3",
        "norm(s)",
      ],
      [
        "class Base; def norm(b); end; end\n" +
        "Kid = Class.new(Base) do\n  def far; ‸norm; end\nend",
        "Base#norm",
        "2",
        "norm(b)",
      ],
      ["Pt = Data.define(:x)\npt = Pt.new(1)\npt.‸x", "Pt#x", "2", "pt.x()"],
      [
        "class Pt < Data.define(:x); end\npt = Pt.new(1)\npt.‸x",
        "Pt#x",
        "2",
        "pt.x()",
      ],
      [
        "Mix = Module.new do\n  def norm(m); end\nend\n" +
        "class K; include Mix; end\nK.new.‸norm",
        "Mix#norm",
        "3",
        "K.new.norm(m)",
      ],
    ]
  ) {
    it(code.replaceAll("\n", "; "), async () => {
      assertEquals(await ask(OTHER + code), {
        hover,
        def: [line],
        menu: true,
        sign,
      });
    });
  }

  it("its constants and classes are outside it", async () => {
    const src = "module Game\n  Point = Struct.new(:x) do\n    LIM = 1\n" +
      "    class Inner; end\n  end\nend\n";
    const goes = async (call: string) => (await given(src + call)).definition();
    assertEquals(await goes("Game::‸LIM"), [`${MAIN}:3`]);
    assertEquals(await goes("Game::‸Inner"), [`${MAIN}:4`]);
    assertEquals(await goes("Game::Point::‸LIM"), []);
    assertEquals(await goes("Game::Point::‸Inner"), []);
  });

  it("gives its superclass to a `class` indexed before it", async () => {
    const { hover, def } = await ask({
      [MAIN]: "class Kid; end\nKid.new.‸norm\n",
      "app/z.rb": `${OTHER}class Base; def norm(b); end; end\n` +
        "Kid = Class.new(Base) do\nend\n",
    });
    assertEquals([hover, def], ["Base#norm", ["app/z.rb:2"]]);
  });

  it("a Struct's or a Data's own methods are no other class's", async () => {
    const own = "class Other; def to_a; end; def x=(v); end; end\n";
    for (
      const code of [
        "Point = Struct.new(:x)\nPoint.new(1).‸to_a",
        "class P < Struct.new(:x); end\nP.new(1).‸to_a",
        "Pt = Data.define(:x)\nPt.new(1).‸x = 2",
      ]
    ) {
      const { hover, def } = await ask(own + code);
      assertEquals([hover, def], [null, []], code);
    }
  });
});

describe("an operator is a call on its receiver", () => {
  const HEAD = `class Other
  def +(o); end
  def [](i); end
  def []=(i, v); end
  def -@; end
  def ==(o); end
  def <<(o); end
end
class Vec
  def +(o); end
  def [](i); end
  def []=(i, v); end
  def -@; end
  def ==(o); end
  def <<(o); end
  def go; BODY; end
end
class Plain; end
v = Vec.new
pl = Plain.new
`;
  const goes = async (code: string, body = "") => {
    const s = await given(`${HEAD.replace("BODY", body)}${code}`);
    return [
      s.hover()?.match(/^\*\*(.*?)\*\*/)?.[1] ?? null,
      s.definition().map((d) => d.replace(`${MAIN}:`, "")),
    ];
  };

  it("of the class the receiver is", async () => {
    for (
      const [code, name, line] of [
        ["v ‸+ v", "+", "10"],
        ["(v) ‸+ 1", "+", "10"],
        ["v ‸+= v", "+", "10"],
        ["v‸[0]", "[]", "11"],
        ["v‸[0] = 1", "[]=", "12"],
        ["v‸[0], b = 1, 2", "[]=", "12"],
        ["‸-v", "-@", "13"],
        ["v ‸== v", "==", "14"],
        ["v ‸!= v", "==", "14"],
        ["v ‸<< 1", "<<", "15"],
      ]
    ) assertEquals(await goes(code), [`Vec#${name}`, [line]], code);
    assertEquals(await goes("", "self ‸+ 1"), ["Vec#+", ["10"]]);
    assertEquals(await goes("", "‸-self"), ["Vec#-@", ["13"]]);
  });

  it("answers nothing where that class has none", async () => {
    for (
      const code of [
        "pl ‸+ v",
        "pl‸[0]",
        "‸-pl",
        "pl ‸== v",
        "1 ‸+ v",
        "[]‸[0]",
        "[] ‸<< v",
        "‸-1",
        "v ‸&& v",
      ]
    ) assertEquals(await goes(code), [null, []], code);
  });

  it("lists every class's on a receiver that does not type", async () => {
    assertEquals(await goes("thing ‸+ v"), ["+", ["2", "10"]]);
    assertEquals(await goes("‸-thing"), ["-@", ["5", "13"]]);
    // `[` is next to the name before it, which is what is asked about.
    assertEquals(await goes("thing‸[0]"), [null, []]);
  });
});

describe("constants", () => {
  const goes = async (src: string) =>
    (await given(src)).definition().map((d) => d.replace(`${MAIN}:`, ""));

  it("written in `class Object` are top-level ones", async () => {
    const src = "class Object\n  MAX = 1\n  class Deep; LOW = 2; end\nend\n" +
      "module Game; class K; def go; BODY; end; end; end\n";
    for (
      const [body, line] of [
        ["‸MAX", "2"],
        ["::‸MAX", "2"],
        ["‸Deep", "3"],
        ["Deep::‸LOW", "3"],
      ]
    ) assertEquals(await goes(src.replace("BODY", body)), [line], body);
    assertEquals(await goes(src.replace("BODY", "Game::‸MAX")), []);
  });

  it("in `class << self`: top level before what is inherited", async () => {
    const src = (top: string, body: string) =>
      `class Base; MAX = 1; end\n${top}\n` +
      `class K < Base\n  OWN = 3\n  class << self\n    ${body}\n  end\nend\n`;
    for (const body of ["‸MAX", "def go; ‸MAX; end"]) {
      assertEquals(await goes(src("MAX = 2", body)), ["2"], body);
      // A NameError in CRuby. DragonRuby 7.25 finds it.
      assertEquals(await goes(src("", body)), ["1"], body);
    }
    assertEquals(await goes(src("OWN = 2", "‸OWN")), ["4"]);
  });
});

describe("the order of mixins", () => {
  const M = "module M; def go(m); end; end\n";

  it("a base class that includes the module after its subclass", async () => {
    const base = "class Base; def go(b); end; end\n";
    const kid = "class Kid < Base; include M; end\n";
    const late = "class Base; include M; end\n";
    assertEquals(await ask(`${M}${base}${kid}${late}Kid.new.‸go`), {
      hover: "M#go",
      def: ["1"],
      menu: true,
      sign: "Kid.new.go(m)",
    });
    // Included first in the base, a second `include` does nothing.
    assertEquals(
      (await ask(`${M}${base}${late}${kid}Kid.new.‸go`)).hover,
      "Base#go",
    );
  });

  it("`prepend` in `class << self` is before the class's own", async () => {
    assertEquals(
      await ask(
        `${M}class K; def self.go(k); end; class << self; prepend M; end; end\n` +
          "K.‸go",
      ),
      { hover: "M#go", def: ["1"], menu: true, sign: "K.go(m)" },
    );
  });

  it("`def self.go` is before the `def go` that `extend self` adds", async () => {
    assertEquals(
      await ask(
        "module U\n  extend self\n  def go(i); end\n  def self.go(s); end\nend\n" +
          "U.‸go",
      ),
      { hover: "U.go", def: ["4"], menu: true, sign: "U.go(s)" },
    );
  });
});

describe("methods a list, a block or `undef` adds and takes away", () => {
  const OTHER = "class Other; def hp(z); end; def go(z); end; end\n";
  const at = (hover: string, line: string, sign: string) => ({
    hover,
    def: [line],
    menu: true,
    sign,
  });

  it("`attr_reader(*FIELDS)` with a list written out", async () => {
    for (
      const list of [
        "FIELDS = [:mp, :hp]",
        "FIELDS = %i[mp hp].freeze",
        'FIELDS = ["mp", "hp"]',
      ]
    ) {
      assertEquals(
        await ask(
          `${OTHER}class K\n  ${list}\n  attr_reader(*FIELDS)\nend\nK.new.‸hp`,
        ),
        at("K#hp", "4", "K.new.hp()"),
        list,
      );
    }
    // Every name is known, so no other class's method stands in.
    assertEquals(
      await ask(
        `${OTHER}FIELDS = [:mp]\nclass K; attr_reader(*FIELDS); end\nK.new.‸hp`,
      ),
      NOTHING,
    );
    assertEquals(
      await ask({
        "app/fields.rb": "FIELDS = [:hp]\n",
        [MAIN]: `${OTHER}class K; attr_reader(*FIELDS); end\nK.new.‸hp`,
      }),
      at("K#hp", "2", "K.new.hp()"),
    );
  });

  it("a def in `K.class_eval` is `K`'s, not a top-level one", async () => {
    const src =
      `${OTHER}class K; end\nK.class_eval do\n  def go(a); end\nend\n`;
    assertEquals(await ask(`${src}‸go`), NOTHING);
    assertEquals(await ask(`${src}class P; def t; ‸go; end; end`), NOTHING);
    assertEquals(await ask(`${src}K.new.‸go`), at("K#go", "4", "K.new.go(a)"));
    assertEquals(
      await ask(`${src}class K; def t; ‸go; end; end`),
      at("K#go", "4", "go(a)"),
    );
    // Of a class that is not known: by name only, and not in the menu.
    const some =
      "def patch(k)\n  k.class_eval do\n    def go(a); end\n  end\nend\n";
    assertEquals((await ask(`${some}‸go`)).menu, false);
    assertEquals((await ask(`${some}thing.‸go`)).def, ["3"]);
  });

  it("`undef_method` and `undef` end the lookup", async () => {
    const base = `${OTHER}def go(t); end\nclass Base; def go(b); end; end\n`;
    for (const gone of ["undef_method :go", "undef go"]) {
      const kid = `${base}class Kid < Base; ${gone}; end\n`;
      assertEquals(await ask(`${kid}Kid.new.‸go`), NOTHING, gone);
      assertEquals((await ask(`${kid}Base.new.‸go`)).def, ["3"], gone);
    }
    assertEquals(
      await ask(
        `${base}class Kid < Base\n  undef_method :go\n  def go(k); end\nend\n` +
          "Kid.new.‸go",
      ),
      at("Kid#go", "6", "Kid.new.go(k)"),
    );
    assertEquals(
      await ask(
        `${OTHER}class K\n  def self.go(s); end\n` +
          "  class << self; undef_method :go; end\nend\nK.‸go",
      ),
      NOTHING,
    );
  });

  it("`remove_method` uncovers the inherited one", async () => {
    assertEquals(
      await ask(
        `${OTHER}class Base; def go(b); end; end\n` +
          "class Kid < Base\n  def go(k); end\n  remove_method :go\nend\n" +
          "Kid.new.‸go",
      ),
      at("Base#go", "2", "Kid.new.go(b)"),
    );
  });

  it("`self.class.x` and `k.class.x` are calls on the class", async () => {
    const src = `${OTHER}class K\n  def self.go(s); end\n  def go(i); end\n` +
      "  def t; BODY; end\nend\n";
    assertEquals(
      await ask(src.replace("BODY", "self.class.‸go")),
      at("K.go", "3", "self.class.go(s)"),
    );
    assertEquals(
      await ask(`${src}k = K.new\nk.class.‸go`),
      at("K.go", "3", "k.class.go(s)"),
    );
  });
});
