import { describe, it } from "@std/testing/bdd";
import {
  assertEquals,
  assertNotEquals,
  assertStringIncludes,
} from "@std/assert";

import type { ConstResolver, Def } from "./types.ts";
import { Ruby } from "./ruby.ts";
import { Resolver } from "./resolve.ts";
import { Workspace } from "./workspace.ts";
import { parseTypeTag, tagsOf, YardRenderer } from "./yard.ts";

const def = (uri: string, line: number): Def => ({
  uri,
  range: { start: { line, character: 0 }, end: { line, character: 0 } },
  kind: "class",
});

/** Container-aware stub: resolves a path by walking `container` outward, the
 * way the real resolver does, but over a fixed map — no workspace needed. */
class StubResolver implements ConstResolver {
  #defs: Map<string, Def>;
  constructor(defs: Record<string, Def> = {}) {
    this.#defs = new Map(Object.entries(defs));
  }
  resolveConstName(path: string, container: string): string | null {
    const parts = container ? container.split("::") : [];
    for (let i = parts.length; i >= 0; i--) {
      const prefix = parts.slice(0, i).join("::");
      const key = prefix ? `${prefix}::${path}` : path;
      if (this.#defs.has(key)) return key;
    }
    return null;
  }
  resolveConst(path: string, container: string): Def | null {
    const key = this.resolveConstName(path, container);
    return key ? this.#defs.get(key)! : null;
  }
}

const anim = def("file:///animation.rb", 4); // → #L5

describe("YardRenderer.render — tags", () => {
  it("passes a plain non-YARD block through unchanged", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("Just a plain comment.\nSecond line."),
      "Just a plain comment.\nSecond line.",
    );
  });

  it("converts RDoc +code+ spans to backticks in prose", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("Uses +foo+ and +bar+ here."),
      "Uses `foo` and `bar` here.",
    );
  });

  it("renders @param bullets with linked and unlinked types", () => {
    const y = new YardRenderer(new StubResolver({ Animation: anim }));
    const out = y.render(
      "@param animation [Animation] the anim\n@param count [Integer] how many",
    );
    assertEquals(
      out,
      "**Parameters**\n" +
        "- `animation` ([`Animation`](file:///animation.rb#L5)) — the anim\n" +
        "- `count` (`Integer`) — how many",
    );
  });

  it("renders @return with a typed clause", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@return [Boolean] whether it worked"),
      "**Returns** (`Boolean`) whether it worked",
    );
  });

  it("renders @yield, @yieldparam, and @yieldreturn together", () => {
    const y = new YardRenderer(new StubResolver({ Animation: anim }));
    const out = y.render(
      "@yield [frame] each frame\n" +
        "@yieldparam frame [Animation] the current frame\n" +
        "@yieldreturn [Boolean] whether to keep going",
    );
    assertEquals(
      out,
      "**Yields** (`frame`) each frame\n" +
        "- `frame` ([`Animation`](file:///animation.rb#L5)) — the current frame\n" +
        "\n**Yield returns** (`Boolean`) whether to keep going",
    );
  });

  it("keeps a nested bracket inside @return and @yieldparam", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@return [Array<[String, Integer]>] pairs"),
      "**Returns** (`Array<[String, Integer]>`) pairs",
    );
    assertEquals(
      y.render("@yieldparam row [Array<[String, Integer]>] one row"),
      "- `row` (`Array<[String, Integer]>`) — one row",
    );
  });

  it("renders @raise", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@raise [ArgumentError] when the input is bad"),
      "**Raises** (`ArgumentError`) when the input is bad",
    );
  });

  it("renders @note and @deprecated as blockquotes", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@note Watch out for +nil+"),
      "> **Note:** Watch out for `nil`",
    );
    assertEquals(
      y.render("@deprecated Use +replacement+ instead"),
      "> **Deprecated.** Use `replacement` instead",
    );
  });

  it("links a @see to a resolvable constant, plain-texts an unresolvable one", () => {
    const y = new YardRenderer(new StubResolver({ Animation: anim }));
    assertEquals(
      y.render("@see Animation for the shape"),
      "_See:_ [`Animation`](file:///animation.rb#L5) for the shape",
    );
    assertEquals(
      y.render("@see https://example.com/docs the guide"),
      "_See:_ https://example.com/docs the guide",
    );
  });

  it("italicises an unknown tag", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(y.render("@author Daniel Dye"), "_@author_ Daniel Dye");
  });

  it("emits @example as a fenced ruby block", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@example\n  x = 1\n  y = x + 1"),
      "```ruby\nx = 1\ny = x + 1\n```",
    );
  });

  it("combines an intro with several sections in order", () => {
    const y = new YardRenderer(new StubResolver());
    const out = y.render(
      "Does a thing.\n@param n [Integer] a count\n@return [Boolean] ok?",
    );
    assertEquals(
      out,
      "Does a thing.\n\n" +
        "**Parameters**\n- `n` (`Integer`) — a count\n\n" +
        "**Returns** (`Boolean`) ok?",
    );
  });
});

describe("YardRenderer.render — @overload", () => {
  const y = () => new YardRenderer(new StubResolver({ Animation: anim }));

  it("renders each overload as a signature with its own tags", () => {
    const out = y().render(
      [
        "Moves.",
        "@overload move(x, y)",
        "  @param x [Integer] across",
        "    from the left",
        "  @param y [Integer]",
        "  @return [void]",
        "@overload move(anim)",
        "  Follows an animation.",
        "",
        "  @param anim [Animation]",
        "@note Either way.",
      ].join("\n"),
    );
    assertEquals(
      out,
      "Moves.\n\n" +
        "**Overload** `move(x, y)`\n\n" +
        "**Parameters**\n" +
        "- `x` (`Integer`) — across from the left\n" +
        "- `y` (`Integer`)\n\n" +
        "**Returns** (`void`) \n\n" +
        "**Overload** `move(anim)`\n\n" +
        "Follows an animation.\n\n" +
        "**Parameters**\n" +
        "- `anim` ([`Animation`](file:///animation.rb#L5))\n\n" +
        "> **Note:** Either way.",
    );
  });

  it("keeps the method's own tags apart from a bare overload", () => {
    assertEquals(
      y().render("@param a [Integer]\n@overload go()\n@return [Boolean]"),
      "**Parameters**\n- `a` (`Integer`)\n\n" +
        "**Returns** (`Boolean`) \n\n" +
        "**Overload** `go()`",
    );
  });

  it("keeps an example inside its overload", () => {
    assertEquals(
      y().render("@overload go(n)\n  @example\n    go 1\nAfter."),
      "After.\n\n**Overload** `go(n)`\n\n```ruby\ngo 1\n```",
    );
  });
});

describe("YardRenderer.render — indented continuations", () => {
  it("joins a @param continuation inline (no blockquote)", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@param x [Integer] the value\n  with more detail"),
      "**Parameters**\n- `x` (`Integer`) — the value with more detail",
    );
  });

  it("joins a @note continuation as blockquote lines", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@note First line\n  second line\n  third line"),
      "> **Note:** First line\n> second line\n> third line",
    );
  });

  it("ends a continuation at the next tag", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@note careful\n  still the note\n@deprecated gone"),
      "> **Note:** careful\n> still the note\n\n> **Deprecated.** gone",
    );
  });
});

describe("YardRenderer.renderType", () => {
  it("links a resolvable constant and backticks a bare word", () => {
    const y = new YardRenderer(new StubResolver({ Animation: anim }));
    assertEquals(
      y.renderType("Animation", ""),
      "[`Animation`](file:///animation.rb#L5)",
    );
    assertEquals(y.renderType("nil", ""), "`nil`");
  });

  it("handles a compound type list, linking only resolvable members", () => {
    const y = new YardRenderer(new StubResolver({ Animation: anim }));
    assertEquals(
      y.renderType("Array<Numeric>, nil", ""),
      "`Array<Numeric>`, `nil`",
    );
    assertEquals(
      y.renderType("Animation, nil", ""),
      "[`Animation`](file:///animation.rb#L5), `nil`",
    );
  });

  it("resolves relative to the given container", () => {
    const y = new YardRenderer(
      new StubResolver({ "A::Thing": def("file:///a.rb", 9) }),
    );
    assertEquals(y.renderType("Thing", "A"), "[`Thing`](file:///a.rb#L10)");
    assertEquals(y.renderType("Thing", "B"), "`Thing`");
  });
});

describe("YardRenderer.inlineMd", () => {
  it("converts +code+ to backticks", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(y.inlineMd("+a+ then +b c+"), "`a` then `b c`");
  });

  it("leaves text with no RDoc markup alone", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(y.inlineMd("plain 1 + 2 text"), "plain 1 + 2 text");
  });
});

describe("YardRenderer cache", () => {
  it("keys on container: the same raw resolves differently per namespace", () => {
    const y = new YardRenderer(
      new StubResolver({
        "A::Thing": def("file:///a.rb", 4),
        "B::Thing": def("file:///b.rb", 9),
      }),
    );
    const raw = "@return [Thing] the result";
    const inA = y.render(raw, "A");
    const inB = y.render(raw, "B");
    assertNotEquals(inA, inB);
    assertStringIncludes(inA, "file:///a.rb#L5");
    assertStringIncludes(inB, "file:///b.rb#L10");
    // Re-render hits the cache and stays stable per container.
    assertEquals(y.render(raw, "A"), inA);
    assertEquals(y.render(raw, "B"), inB);
  });

  it("clear() drops cached renders", () => {
    const y = new YardRenderer(new StubResolver());
    assertEquals(y.render("plain"), "plain");
    y.clear();
    assertEquals(y.render("plain"), "plain");
  });

  it("does not keep a stale link after the index moves", async () => {
    const ruby = await Ruby.init();
    const ws = new Workspace(ruby);
    const y = new YardRenderer(new Resolver(ws));
    const raw = "@return [Enemy] the foe";
    assertEquals(y.render(raw), "**Returns** (`Enemy`) the foe");
    ws.indexFile("file:///enemy.rb", "class Enemy\nend\n");
    assertStringIncludes(y.render(raw), "file:///enemy.rb#L1");
    ws.removeFile("file:///enemy.rb");
    assertEquals(y.render(raw), "**Returns** (`Enemy`) the foe");
  });
});

describe("YardRenderer.renderType — brackets", () => {
  it("does not split commas inside <> {} () []", () => {
    const y = new YardRenderer(new StubResolver({ Widget: anim }));
    assertEquals(
      y.renderType("Hash{String => Widget, Sidebar}", ""),
      "`Hash{String => Widget, Sidebar}`",
    );
    assertEquals(
      y.renderType("Array<Hud, Sidebar>, nil", ""),
      "`Array<Hud, Sidebar>`, `nil`",
    );
    assertEquals(y.renderType("(A, B), C", ""), "`(A, B)`, `C`");
    assertEquals(
      y.renderType("Widget, Array<Widget, Sidebar>", ""),
      "[`Widget`](file:///animation.rb#L5), `Array<Widget, Sidebar>`",
    );
  });
});

describe("YARD tag types", () => {
  it("types splat, kwrest, and block params as bare locals", () => {
    assertEquals(
      tagsOf(
        "@param *args [Array] rest\n@param **kwargs [Hash] kw\n@param &block [Proc] blk",
      )?.params,
      [
        { name: "args", type: "Array" },
        { name: "kwargs", type: "Hash" },
        { name: "block", type: "Proc" },
      ],
    );
  });

  it("keeps a type when a newline sits inside the brackets", () => {
    const tags = tagsOf(
      [
        "@param [Enemy",
        "] foe the foe",
        "@return [Array<",
        "Enemy",
        ">]",
        "@overload spawn(foe)",
        "  @param [Enemy",
        "  ] foe",
        "  @return [Enemy",
        "  ]",
      ].join("\n"),
    );
    assertEquals(tags?.params, [{ name: "foe", type: "Enemy" }]);
    assertEquals(tags?.returns, "Array<Enemy>");
    assertEquals(tags?.overloads[0]?.params[0]?.type, "Enemy");
    assertEquals(tags?.overloads[0]?.returns, "Enemy");
    assertEquals(parseTypeTag("@type [Enemy\n] hero"), {
      type: "Enemy",
      name: "hero",
    });
    assertEquals(
      parseTypeTag("@type [Enemy\n\n] hero"),
      null,
    );
    const y = new YardRenderer(new StubResolver());
    assertEquals(
      y.render("@return [Enemy\n] the foe"),
      "**Returns** (`Enemy`) the foe",
    );
  });
});

describe("YardRenderer.render — what a client would otherwise drop", () => {
  const y = new YardRenderer(new StubResolver());

  it("keeps angle brackets in prose, and turns RDoc tags to markdown", () => {
    assertEquals(
      y.render(
        "Takes <b>angle</b> in <tt>Array<String></tt>, not Array<Hash>.",
      ),
      "Takes **angle** in `Array<String>`, not Array\\<Hash>.",
    );
    assertEquals(
      y.render("a < b, `x<y>` and <https://example.com>"),
      "a < b, `x<y>` and <https://example.com>",
    );
    for (const code of ["```\nList<String>\n```", "Use:\n\n    List<String>"]) {
      assertEquals(y.render(code), code);
    }
  });

  it("lists `@option` keys", () => {
    assertEquals(
      y.render(
        "@option opts [String] :name the name\n@option opts :size (3) the size",
      ),
      "**Options**\n- `opts[:name]` (`String`) — the name\n" +
        "- `opts[:size]` — (3) the size",
    );
  });

  it("keeps `@yieldreturn` out of the list above it", () => {
    assertStringIncludes(
      y.render("@yieldparam x [Integer]\n@yieldreturn [Boolean] keep it"),
      "`)\n\n**Yield returns** (`Boolean`) keep it",
    );
  });
});
