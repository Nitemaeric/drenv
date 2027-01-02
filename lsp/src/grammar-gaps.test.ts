import { describe, it } from "@std/testing/bdd";
import { assertEquals } from "@std/assert";

import { asGrammarReads } from "./grammar-gaps.ts";
import { Ruby } from "./ruby.ts";
import { Workspace } from "./workspace.ts";
import { Resolver } from "./resolve.ts";
import { YardRenderer } from "./yard.ts";
import { EngineIndex } from "./engine.ts";
import type { Ctx } from "./handlers/ctx.ts";
import { diagnostics } from "./handlers/diagnostics.ts";
import { hover } from "./handlers/hover.ts";
import { signatureHelp } from "./handlers/signature.ts";

const ruby = await Ruby.init();
const engine = await EngineIndex.build(ruby);
const uri = "file:///proj/mygame/app/main.rb";

const open = (text: string): Ctx => {
  const ws = new Workspace(ruby);
  ws.indexFile(uri, text);
  const resolver = new Resolver(ws);
  return { ws, resolver, yard: new YardRenderer(resolver), engine };
};

describe("`<<` before a name", () => {
  /** The same answer `ruby -e` gives for each, in a file with no heredoc end. */
  const shifts = [
    "list<<item",
    "list<<ITEM",
    "list<<self",
    "list<<item.x",
    "list<<'a'",
    "list<<~c",
    "args.outputs.labels<<label",
    "a.empty?<<b",
    "a.class<<b",
    "@list<<item",
    "@list <<item",
    "$list <<ITEM",
    "self<<item",
    "self <<item",
    "'a'<<b",
    "nil<<b",
    "x = a<<b",
    "foo a<<b, 1",
    "a<<b<<c",
    "list = []; list <<item",
    "a, list = 1, 2; list <<item",
    "foo { |list| list <<item }",
    "def m(list) list <<item; end",
    'x = "#{a<<b}"',
    "a<<1",
    "a<<1<<2",
    "a<<1<<b<<'s'",
    "a<<-1<<~2",
    "a<<1.5<<B",
    "a<<0x1f<<b",
    "@list<<1<<2",
    "p a<<1<<2, 3",
    "a<<:sym<<1",
    "a<<[1]<<2",
    'a<<"#{b}"<<1',
    "a<<''<<' x'",
    "a[0]<<'s'<<1",
    "%q(a)<<B",
    "a = []; a <<1<<2",
  ];
  for (const code of shifts) {
    it(`appends in \`${code}\``, () => {
      const tree = ruby.parseRepaired(`${code}\n`);
      assertEquals(tree.rootNode.hasError, false);
      assertEquals(ruby.repairs(tree), []);
      assertEquals(/heredoc/.test(tree.rootNode.toString()), false);
      assertEquals(/binary/.test(tree.rootNode.toString()), true);
      // The tree is of the text as written.
      assertEquals(tree.rootNode.text, `${code}\n`);
      tree.delete();
    });
  }

  for (
    const code of [
      "puts <<END",
      "puts <<~END",
      "a.b <<END",
      "x = <<END",
      "foo(<<~END)",
      "return<<END",
      "x = [<<END, 1]",
      "other = 1; puts <<END",
      "def puts <<END",
      "foo(<<END, <<END)\nhi",
      "x = !<<END",
      "x = b ?<<END : 1",
    ]
  ) {
    it(`starts a heredoc in \`${code}\``, () => {
      assertEquals(asGrammarReads(`${code}\nhi\nEND\n`), `${code}\nhi\nEND\n`);
    });
  }

  it("tells appends and a heredoc on one line apart", () => {
    const text = "p a<<1<<2, <<~END, b<<'s'\n  hi\nEND\n";
    assertEquals(
      asGrammarReads(text),
      "p a>>1>>2, <<~END, b>>'s'\n  hi\nEND\n",
    );
    const tree = ruby.parseRepaired(text);
    assertEquals(tree.rootNode.hasError, false);
    tree.delete();
  });

  it("keeps the append, its type and the methods below", () => {
    const ctx = open(
      `class Foe
  def hp; end
end
class Game
  def run
    list = []
    list<<Foe.new
    list.first.hp
  end
  def after(a); end
end
`,
    );
    assertEquals(diagnostics(ctx, uri), []);
    assertEquals(ctx.ws.defs.get("after")?.[0].container, "Game");
    const shown = hover(ctx, uri, { line: 7, character: 16 }) as {
      contents: { value: string };
    };
    assertEquals(shown.contents.value.includes("Foe#hp"), true);
  });

  it("signs a call without parentheses below it", () => {
    const ctx = open(
      "def go(a, b)\nend\ndef run(list)\n  list<<item\n  go 1, \nend\n",
    );
    const help = signatureHelp(ctx, uri, { line: 4, character: 8 }) as {
      signatures: { label: string }[];
    };
    assertEquals(help?.signatures[0].label.includes("go(a, b)"), true);
  });
});

describe("`!=` as a method name", () => {
  for (
    const header of [
      "def !=(o)",
      "def !=(o) # c",
      "def != o",
      "def self.!=(o)",
    ]
  ) {
    it(`keeps the methods after \`${header}\` in their class`, () => {
      const ctx = open(
        `class Game\n  ${header}\n    !(self == o)\n  end\n  def after; end\nend\n`,
      );
      assertEquals(diagnostics(ctx, uri), []);
      assertEquals(ctx.ws.defs.get("after")?.[0].container, "Game");
      const [def] = ctx.ws.defs.get("!=")!;
      assertEquals(def.container, "Game");
      assertEquals(def.rubyParams, [{ name: "o", label: "o" }]);
    });
  }

  it("reads the one-line and the endless form, and the call", () => {
    for (
      const code of [
        "def !=(o); end",
        "def !=(o) = !(self == o)",
        "a.!=(b)",
        "a != b",
      ]
    ) {
      const ctx = open(`class Game\n  ${code}\n  def after; end\nend\n`);
      assertEquals(diagnostics(ctx, uri), []);
      assertEquals(ctx.ws.defs.get("after")?.[0].container, "Game");
      assertEquals(ctx.ws.fileTree(uri)!.rootNode.text.includes(code), true);
    }
  });
});
