import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";

import { Ruby } from "../ruby.ts";
import {
  classMethodBullets,
  codeFences,
  docOnlySignature,
  firstProse,
  leadingIdent,
  memberNames,
  parseHeadings,
} from "./md.ts";

describe("md.leadingIdent", () => {
  it("takes the leading identifier, discarding signature/arg text", () => {
    assertEquals(leadingIdent("rect(offset: nil)"), "rect");
    assertEquals(leadingIdent("inside_rect? rect"), "inside_rect?");
    assertEquals(leadingIdent("map!"), "map!");
  });

  it("rejects tokens that don't start with a lowercase identifier", () => {
    assertEquals(leadingIdent("Array"), null);
    assertEquals(leadingIdent("(left|right)_analog"), null);
  });
});

describe("md.memberNames", () => {
  it("extracts one name per backticked token, splitting on , and OR", () => {
    assertEquals(memberNames("`angle_to`, `angle`"), ["angle_to", "angle"]);
    assertEquals(
      memberNames("`click` OR `down`, `previous_click`, `up`"),
      ["click", "down", "previous_click", "up"],
    );
  });

  it("yields nothing for backtick-free category headings", () => {
    assertEquals(memberNames("Collection Render Orders"), []);
    assertEquals(memberNames("Status"), []);
  });
});

describe("md.parseHeadings", () => {
  it("ignores heading-like lines inside code fences", () => {
    const text = [
      "# Real (`args.outputs`)",
      "prose",
      "```ruby",
      "# mygame/app/main.rb",
      "def tick args",
      "end",
      "```",
      "## `sprites`",
      "more",
    ].join("\n");
    const hs = parseHeadings(text);
    assertEquals(hs.map((h) => h.text), [
      "Real (`args.outputs`)",
      "`sprites`",
    ]);
  });
});

describe("md.firstProse", () => {
  it("returns the first paragraph, stopping at a blank line or fence", () => {
    assertEquals(
      firstProse(["", "One line.", "still.", "", "later"]),
      "One line.\nstill.",
    );
    assertEquals(firstProse(["```ruby", "code", "```"]), "");
  });

  const prose = (text: string) => firstProse(text.split("\n"));

  it("goes on past a lead-in, with its list, to what the text says", () => {
    const variants = "Invocation variants:\n\n- `a.gap(b)`\n- `gap(a, b)`";
    const says = "Returns the gap.";
    assertEquals(
      prose(`${variants}\n\n${says}\n\nMore.`),
      `${variants}\n\n${says}`,
    );
    // No blank line before the list, and a list with no lead-in.
    const tight = "Parameters:\n- `a`: a point";
    assertEquals(prose(`${tight}\n\n${says}`), `${tight}\n\n${says}`);
    assertEquals(
      prose(`- \`gap(a, b)\`\n\n${says}\n\nMore.`),
      `- \`gap(a, b)\`\n\n${says}`,
    );
  });
  it("a list the text introduces belongs to it", () => {
    assertEquals(
      prose("Takes one of:\n\n- a point\n- a rect\n\n```ruby\ncode\n```"),
      "Takes one of:\n\n- a point\n- a rect",
    );
  });
  it("keeps a short example it introduces, and drops the colon of a long one", () => {
    const fence = (n: number) => "```ruby\n" + "line\n".repeat(n) + "```";
    assertEquals(
      prose(`Returns this form:\n\n${fence(3)}\n\nMore.`),
      `Returns this form:\n\n${fence(3)}`,
    );
    assertEquals(
      prose(`Returns an angle:\n\n${fence(30)}`),
      "Returns an angle.",
    );
  });
  it("drops the sentence about an example that is left out", () => {
    const long = "```ruby\n" + "line\n".repeat(30) + "```";
    assertEquals(
      prose(`Lerps a value. Here's an example of\nstretching it:\n\n${long}`),
      "Lerps a value.",
    );
  });
  it("drops a lead-in with nothing after it", () => {
    const list = "Variants:\n\n- `a`";
    assertEquals(
      prose(`${list}\n\nExample:\n\n${"```\n" + "x\n".repeat(30) + "```"}`),
      list,
    );
    assertEquals(
      prose(`Example:\n\n${"```\n" + "x\n".repeat(30) + "```"}`),
      "",
    );
  });
});

describe("md.classMethodBullets", () => {
  it("reads the `Class` Class Methods bullet list only", () => {
    const text =
      "# Array\n\n## `map_2d`\n\ninstance.\n\n## `Array` Class Methods\n\n- `filter_map`\n- `each`\n\n## `other`\n\n- `ignored`\n";
    assertEquals(classMethodBullets(text, "Array"), ["filter_map", "each"]);
    assertEquals(classMethodBullets(text, "Hash"), []);
  });
});

describe("md.codeFences / docOnlySignature", () => {
  it("collects ruby fence bodies", () => {
    const body = ["a", "```ruby", "def x", "end", "```", "b"];
    assertEquals(codeFences(body), ["def x\nend"]);
  });

  it("synthesizes a signature from exactly one unambiguous def", async () => {
    const ruby = await Ruby.init();
    const body = [
      "Does a thing.",
      "```ruby",
      "def thing(a, b, scale: 1)",
      "  a",
      "end",
      "```",
    ];
    const sig = docOnlySignature(ruby, body, "thing");
    assert(sig);
    assertEquals(sig.signature, "thing(a, b, scale: 1)");
    assertEquals(sig.params.map((p) => p.name), ["a", "b", "scale"]);
  });

  it("returns null when the fences are ambiguous (multiple defs)", async () => {
    const ruby = await Ruby.init();
    const body = [
      "```ruby",
      "def thing(a)",
      "end",
      "```",
      "```ruby",
      "def thing(a, b)",
      "end",
      "```",
    ];
    assertEquals(docOnlySignature(ruby, body, "thing"), null);
  });

  it("returns null when no def for the method is present", async () => {
    const ruby = await Ruby.init();
    assertEquals(
      docOnlySignature(ruby, ["```ruby", "thing 1, 2", "```"], "thing"),
      null,
    );
  });
});
