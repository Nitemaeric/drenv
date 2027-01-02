import { describe, it } from "@std/testing/bdd";
import { assertEquals } from "@std/assert";

import { asGrammarReads, parseWith } from "./grammar-gaps.ts";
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

describe("`name <<item`: by whether Ruby has `name` as a local", () => {
  const far = "  foo 1 # some filler text\n".repeat(400);
  const reads = (text: string): string => {
    const tree = ruby.parseRepaired(text);
    const ids = tree.rootNode.descendantsOfType("heredoc_beginning").length;
    const error = tree.rootNode.hasError || ruby.repairs(tree).length > 0;
    tree.delete();
    return error ? "error" : ids > 0 ? "heredoc" : "append";
  };
  for (
    const [what, text] of Object.entries({
      "set far above": `def t\n  list = []\n${far}  list <<item\nend\n`,
      "a parameter far above": `def t(list)\n${far}  list <<item\nend\n`,
      "a keyword": "def t(a, list: [])\n  list <<item\nend\n",
      "a parameter on its own line":
        "def t(\n  a,\n  list\n)\n  list <<item\nend\n",
      "set above another def": "list = []\ndef o; 1; end\nlist <<item\n",
      "set above a class":
        "list = []\nclass A\n  def x; end\nend\nlist <<item\n",
      "`def` in a string": 'list = []\nputs "def x"\nlist <<item\n',
      "set in an if": "if x\n  list = 1\nend\nlist <<item\n",
      "a for variable": "for a, list in x\n  1\nend\nlist <<item\n",
      "a rescued error": "begin\n  1\nrescue => list\n  list <<item\nend\n",
      "a lambda's parameter": "f = -> list { list <<item }\n",
      "a do block's parameter far above":
        `x.each do |list|\n${far}  list <<item\nend\n`,
      "an outer local in a block":
        "list = []\nx.each do |a|\n  list <<a\nend\n",
      "a pattern's name": "case x\nin {list:}\n  list <<item\nend\n",
      "a line like the name below": "list = []\nlist <<item\nitem\nfoo\n",
    })
  ) it(`appends: ${what}`, () => assertEquals(reads(text), "append"));

  const body = "list <<item\nit's (\nitem\n";
  for (
    const [what, text] of Object.entries({
      "never set": body,
      "set in another def": `def o\n  list = 1\nend\n${body}`,
      "set outside the def": `list = []\ndef o\n${body}end\n`,
      "set outside the class": `list = []\nclass A\n${body}end\n`,
      "a parameter of a block that ended":
        `x.each { |list| 1 }\nx.each do\n  list = 1\nend\n${body}`,
      "set in a comment and a string": `# list = 1\nx = "list = 1"\n${body}`,
      "set in a heredoc": `x = <<~A\n  list = 1\nA\n${body}`,
      "a setter": `def list=(v)\nend\nself.list = 1\n${body}`,
      "read by a default": `def t(a = list)\n${body}end\n`,
    })
  ) it(`starts a heredoc: ${what}`, () => assertEquals(reads(text), "heredoc"));

  it("keeps the append when other code in its file is repaired", () => {
    const text =
      "class A\n  def t(list)\n    list <<item\n    k.\n  end\n  def after; end\nend\n";
    const tree = ruby.parseRepaired(text);
    assertEquals(ruby.repairs(tree).map((r) => r.token), ["."]);
    assertEquals(tree.rootNode.hasError, false);
    tree.delete();
  });

  it("settles thousands of them in one more parse at most", () => {
    let parses = 0;
    const text = `def t(list)\n${"  list <<item\n".repeat(3000)}end\n`;
    const tree = parseWith({
      parse: (input) => {
        parses++;
        const read = typeof input === "string" ? input : input(0);
        return ruby.parse(read);
      },
    }, text);
    assertEquals(tree.rootNode.hasError, false);
    assertEquals(parses <= 2, true);
    tree.delete();
  });
});

describe("`name /2`: by whether Ruby has `name` as a local", () => {
  /** What Ruby's own lexer says: how many regexes each has. */
  const regexes: [string, number][] = [
    ["y = 4; x = y /2", 0],
    ["y = 4; x = y /2 + 1", 0],
    ["y = 4; go(y /2, y /3)", 0],
    ["y = 6; x = y /2 /3", 0],
    ["x = @a /2", 0],
    ["def t(w) w /2; end", 0],
    ['y = 1; x = "#{y /2}"', 0],
    ["y = 1; x = y /2 if /a/ =~ z", 1],
    ["puts /a/", 1],
    ["x = y /2/", 1],
    ["[1].each { |q| 1 }\nq /2/", 1],
    ["split = 1; z.split /b/", 1],
  ];
  for (const [code, count] of regexes) {
    it(`has ${count} regexes in \`${code}\``, () => {
      const tree = ruby.parseRepaired(`${code}\n`);
      assertEquals(tree.rootNode.hasError, false);
      assertEquals(ruby.repairs(tree), []);
      assertEquals(tree.rootNode.descendantsOfType("regex").length, count);
      assertEquals(tree.rootNode.text, `${code}\n`);
      tree.delete();
    });
  }

  it("keeps the definitions below it, and its type", () => {
    const text =
      "def a(w)\n  w = 3\n  x = w /2\n  x.floor\nend\ndef b; end\nz = 3 / 2\n";
    const ctx = open(text);
    assertEquals(diagnostics(ctx, uri), []);
    assertEquals([...ctx.ws.defs.keys()], ["a", "b"]);
    const shown = hover(ctx, uri, { line: 3, character: 5 }) as {
      contents: { value: string };
    };
    assertEquals(shown.contents.value.includes("Numeric#floor"), true);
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
