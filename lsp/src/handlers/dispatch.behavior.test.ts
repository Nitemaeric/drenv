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
