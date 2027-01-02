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
