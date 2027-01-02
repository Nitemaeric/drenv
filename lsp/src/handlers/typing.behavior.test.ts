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
