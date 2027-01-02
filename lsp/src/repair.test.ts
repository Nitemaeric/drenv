import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";

import { Ruby, type RubyParser } from "./ruby.ts";
import { segmentsOf } from "./repair.ts";
import { Workspace } from "./workspace.ts";
import { Resolver } from "./resolve.ts";
import { YardRenderer } from "./yard.ts";
import { EngineIndex } from "./engine.ts";
import type { Ctx } from "./handlers/ctx.ts";
import { completion } from "./handlers/completion.ts";
import { diagnostics } from "./handlers/diagnostics.ts";
import { hover } from "./handlers/hover.ts";
import { definition } from "./handlers/navigation.ts";
import { signatureHelp } from "./handlers/signature.ts";

const ruby = await Ruby.init();
const engine = await EngineIndex.build(ruby);
const uri = "file:///proj/mygame/app/main.rb";

/** Indexes `source` with `‸` removed and returns the cursor it marked. */
const open = (source: string) => {
  const at = source.indexOf("‸");
  const text = at < 0 ? source : source.slice(0, at) + source.slice(at + 1);
  const before = text.slice(0, Math.max(at, 0)).split("\n");
  const pos = {
    line: before.length - 1,
    character: before[before.length - 1].length,
  };
  const ws = new Workspace(ruby);
  ws.indexFile(uri, text);
  const resolver = new Resolver(ws);
  const ctx: Ctx = { ws, resolver, yard: new YardRenderer(resolver), engine };
  return { ws, ctx, pos, text };
};

/** `Game::Kid#run`, `Kid.make`, `Game::Kid` for every def of the file. */
const defsOf = (ws: Workspace): Set<string> => {
  const out = new Set<string>();
  for (const [name, defs] of ws.defs) {
    for (const d of defs) {
      out.add(
        d.kind === "method"
          ? `${d.container ?? ""}${d.singleton ? "." : "#"}${name}`
          : `${d.container ? `${d.container}::` : ""}${name}`,
      );
    }
  }
  return out;
};

type Diag = {
  message: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
};
const syntaxErrors = (ctx: Ctx): Diag[] =>
  (diagnostics(ctx, uri) as Diag[]).filter((d) =>
    d.message.startsWith("syntax error")
  );

// Half-typed code, as it is on screen between two keystrokes.
const SHAPES = [
  "k.",
  "k&.",
  "Kid::",
  "foo(",
  "foo(1,",
  "x = ",
  "if k",
  "unless k",
  "while k",
  "case k",
  "begin",
  "@",
  's = "abc',
  "s = 'abc",
  "[1].each do |x|",
  "[1].each { |x|",
  "def half",
  "k.a(",
  "k.a 1,",
  "x = [",
  "x = {",
  "x = 1 +",
  "f = ->(x) {",
  "x = :",
  "k &&",
  "foo(k.",
  "if k.",
  "x = [k.",
  "s = <<~EOS",
  "x = %w[a",
  "x = /ab",
  "k.a(1, [2, {b: ",
  "x = y ? 1 :",
  "h[:a",
  "yield(",
  "super(",
  "@a ||= ",
  "A::B.new(",
  "p(&",
  "a, b = ",
  "def self.",
  "def ",
  "def foo(a,",
  "class Foo <",
  "class ",
  "x = (1 + ",
  "foo bar,",
  "puts 'a' if",
  "return k.",
  "k.a.",
  "!",
  "k.each do |a, ",
  "x = k.map { |v| v.",
  "case k\nwhen 1",
  "if k\n  1\nelse",
  "begin\n  1\nrescue => e",
  'x = "a#{k.',
  "foo(:a, b: ",
  "k.a(k.b(",
  "lambda do",
  "%i[a b",
  "x = k ? k.",
  "k.a = ",
  "x = *",
  "obj&.call(",
  "x = [1, 2",
  "x = {a: 1",
  'puts("a" +',
  "k.a(<<~T",
  "x = 1 if k &&",
  "@x = Foo::",
  "$g = ",
  "raise ArgumentError,",
  "x = not",
  "x = defined?(",
  "k[",
  "k.a { |",
  "->(",
  "a.b c.d(",
  "k.a(1).",
];

const indented = (shape: string, by: number): string =>
  shape.split("\n").map((line) => " ".repeat(by) + line).join("\n");

// Where the half-typed code sits, and every def the file must still have.
const PLACES: {
  name: string;
  build: (shape: string) => string;
  want: string[];
}[] = [
  {
    name: "at the end of a method",
    want: [
      "Game",
      "Game::Kid",
      "Game::Kid#a",
      "Game::Kid#run",
      "Game::Kid#after",
      "Game::Other",
      "Game::Other#o",
    ],
    build: (s) =>
      `module Game\n  class Kid\n    def a; end\n    def run\n      k = Kid.new\n${
        indented(s, 6)
      }\n    end\n    def after; end\n  end\n  class Other\n    def o; end\n  end\nend\n`,
  },
  {
    name: "in the middle of a method",
    want: [
      "Game",
      "Game::Kid",
      "Game::Kid#a",
      "Game::Kid#run",
      "Game::Kid#after",
      "Game::Other",
      "Game::Other#o",
    ],
    build: (s) =>
      `module Game\n  class Kid\n    def a; end\n    def run\n      k = Kid.new\n${
        indented(s, 6)
      }\n      y = k.a\n      puts y\n    end\n    def after; end\n  end\n  class Other\n    def o; end\n  end\nend\n`,
  },
  {
    name: "at class level",
    want: [
      "Game",
      "Game::Kid",
      "Game::Kid#a",
      "Game::Kid#after",
      "Game::Other",
      "Game::Other#o",
    ],
    build: (s) =>
      `module Game\n  class Kid\n    def a\n      1\n    end\n${
        indented(s, 4)
      }\n    def after\n      2\n    end\n  end\n  class Other\n    def o; end\n  end\nend\n`,
  },
  {
    name: "at top level",
    want: ["Kid", "Kid#a", "#tick", "Other", "Other#o"],
    build: (s) =>
      `class Kid\n  def a\n    1\n  end\nend\n${s}\ndef tick args\n  args.outputs\nend\nclass Other\n  def o; end\nend\n`,
  },
  {
    name: "two namespaces deep",
    want: [
      "A",
      "A::B",
      "A::B::C",
      "A::B::C#a",
      "A::B::C#run",
      "A::B::C#after",
      "A::B::D",
      "A::B::D#o",
      "A::E",
      "A::E#e",
    ],
    build: (s) =>
      `module A\n  module B\n    class C\n      def a; end\n      def run\n        k = 1\n${
        indented(s, 8)
      }\n      end\n      def after; end\n    end\n    class D\n      def o; end\n    end\n  end\n  class E\n    def e; end\n  end\nend\n`,
  },
  {
    name: "in class << self",
    want: ["Kid", "Kid.make", "Kid.other", "Kid#inst", "Other", "Other#o"],
    build: (s) =>
      `class Kid\n  class << self\n    def make\n      k = 1\n${
        indented(s, 6)
      }\n    end\n    def other; end\n  end\n  def inst; end\nend\nclass Other\n  def o; end\nend\n`,
  },
  {
    name: "with a second broken method",
    want: [
      "Game",
      "Game::Kid",
      "Game::Kid#a",
      "Game::Kid#run",
      "Game::Kid#mid",
      "Game::Kid#again",
      "Game::Kid#after",
      "Game::Other",
      "Game::Other#o",
    ],
    build: (s) =>
      `module Game\n  class Kid\n    def a; end\n    def run\n      k = Kid.new\n${
        indented(s, 6)
      }\n    end\n    def mid; end\n    def again\n      k = 2\n      foo(k,\n    end\n    def after; end\n  end\n  class Other\n    def o; end\n  end\nend\n`,
  },
];

describe("parse repair — unclosed constructs", () => {
  for (const place of PLACES) {
    it(`keeps every class and method with half-typed code ${place.name}`, () => {
      const failures: string[] = [];
      for (const shape of SHAPES) {
        for (const eol of ["\n", "\r\n"]) {
          const text = place.build(shape).replace(/\n/g, eol);
          const { ws, ctx } = open(text);
          const label = `${JSON.stringify(shape)}${
            eol === "\n" ? "" : " CRLF"
          }`;
          const have = defsOf(ws);
          const missing = place.want.filter((name) => !have.has(name));
          if (missing.length > 0) {
            failures.push(`${label}: lost ${missing.join(", ")}`);
          }
          assertEquals(ws.fileText(uri), text);
          // The error is reported on the broken lines, not over the file.
          const first = text.split("\n").findIndex((line) =>
            line.trim() === shape.split("\n")[0].trim()
          );
          const last = first + shape.split("\n").length - 1;
          const slack = place.name.startsWith("with a second") ? 8 : 3;
          for (const d of syntaxErrors(ctx)) {
            if (d.range.start.line < first || d.range.end.line > last + slack) {
              failures.push(
                `${label}: error at ${d.range.start.line}-${d.range.end.line}, typed at ${first}`,
              );
            }
          }
        }
      }
      assertEquals(failures, []);
    });
  }

  it("reports the error where it was typed, in the real text", () => {
    // Emoji and CJK before the cursor, CRLF line ends.
    const { ws, ctx, text } = open(
      'class Kid\r\n  def a; end\r\n  def run\r\n    s = "🙂🙂 日本"; pl.hit(\r\n  end\r\n  def after; end\r\nend\r\n',
    );
    assertEquals(ws.fileText(uri), text);
    assertEquals(ws.fileTree(uri)!.rootNode.hasError, false);
    assertEquals(ws.fileRepairs(uri), [{
      kind: "insert",
      token: ")",
      start: { line: 3, character: 4 },
      end: { line: 3, character: 26 },
    }]);
    assertEquals(
      syntaxErrors(ctx).map((d) => [d.message, d.range.start, d.range.end]),
      [[
        "syntax error: missing `)`",
        { line: 3, character: 4 },
        { line: 3, character: 26 },
      ]],
    );
    // The def after the broken line is where the text has it.
    assertEquals(ws.defs.get("after")![0].range, {
      start: { line: 5, character: 6 },
      end: { line: 5, character: 11 },
    });
  });

  it("names what is missing and marks what it blanked", () => {
    const messages = (body: string) =>
      syntaxErrors(
        open(`class Kid\n  def run\n${body}\n  end\n  def after; end\nend\n`)
          .ctx,
      ).map((d) =>
        `${d.message} @${d.range.start.line}:${d.range.start.character}-${d.range.end.character}`
      );
    assertEquals(messages("    if k"), [
      "syntax error: missing `end` @2:4-8",
    ]);
    assertEquals(messages("    foo([1,"), [
      "syntax error: missing `]` and `)` @2:4-11",
    ]);
    assertEquals(messages("    x = 1 +"), ["syntax error @2:10-11"]);
    assertEquals(messages("    foo(k."), [
      "syntax error: missing `)` @2:4-10",
      "syntax error: expected a name after `.` @2:9-10",
    ]);
  });
});

describe("parse repair — at the cursor", () => {
  const FILE = (body: string) =>
    `module Game\n  class Player\n    # @param n [Integer]\n    def hit(n); end\n    def hp; end\n  end\n  class Kid\n    def a; end\n    def run\n      pl = Player.new\n${body}\n    end\n  end\nend\nclass Player\n  def top_only; end\nend\n`;
  const labels = (body: string): string[] => {
    const { ctx, pos } = open(FILE(body));
    return (completion(ctx, uri, pos) as { label: string }[]).map((i) =>
      i.label
    ).filter((label) =>
      label === "hit" || label === "hp" || label === "top_only"
    );
  };
  type Help = { signatures: { label: string }[]; activeParameter: number };
  const signature = (body: string): string | null => {
    const { ctx, pos } = open(FILE(body));
    const help = signatureHelp(ctx, uri, pos) as Help | null;
    return help && `${help.signatures[0].label} @${help.activeParameter}`;
  };

  it("signs a call whose bracket is still open", () => {
    const closed = signature("      pl.hit(‸)");
    assertEquals(closed, "pl.hit(n: Integer) @0");
    assertEquals(signature("      pl.hit(‸"), closed);
    assertEquals(signature("      x = [pl.hit(‸"), closed);
    assertEquals(signature("      if pl.hit(‸"), closed);
    assertEquals(signature("      pl.hit(‸\n      y = 1"), closed);
  });

  it("completes after a dot inside an open bracket or block", () => {
    const whole = labels("      pl.‸");
    assertEquals(whole, ["hit", "hp"]);
    assertEquals(labels("      foo(pl.‸"), whole);
    assertEquals(labels("      if pl.‸"), whole);
    assertEquals(labels("      x = [pl.‸"), whole);
    assertEquals(labels("      [1].each do |e|\n        pl.‸"), whole);
    assertEquals(labels("      foo(1, [pl.‸"), whole);
  });

  it("hovers and jumps with the namespace below an unclosed if", () => {
    const { ctx, pos } = open(FILE("      if pl\n        pl.h‸p"));
    const shown = hover(ctx, uri, pos) as { contents: { value: string } };
    assert(shown.contents.value.includes("**Game::Player#hp**"));
    assertEquals(
      (definition(ctx, uri, pos) as { range: { start: { line: number } } }[])
        .map((l) => l.range.start.line),
      [4],
    );
  });
});

describe("parse repair — what it leaves alone", () => {
  const sexp = (text: string) => {
    const plain = ruby.parse(text);
    const repaired = ruby.parseRepaired(text);
    try {
      return {
        same: plain.rootNode.toString() === repaired.rootNode.toString() &&
          repaired.rootNode.text === text,
        repairs: ruby.repairs(repaired).length,
      };
    } finally {
      plain.delete();
      repaired.delete();
    }
  };

  it("parses text without errors exactly as before", () => {
    const VALID = [
      "x = foo.\n  bar.\n  baz\n",
      "def m\n  1.then { }.\n    itself\nend\n",
      "x = \"abc.\n\"\ny = 'a.\n'\n",
      "x = <<~T\n  def a\n  foo(\n  end\nT\ny = 1\n",
      "x = (1..\n  2)\n",
      "x = foo.\n  class\n",
      "def last\n  @range.\n    end\nend\n",
      "x = A::\n  B\n",
      "x = 1\n__END__\nfoo(\nclass\n",
      "=begin\nfoo(\ndef\n=end\nx = 1\n",
      "class A\n  def a\n    1\n  rescue\n    2\n  end\nend\n",
      "Foo = Struct.new(:a) do\n  def x\n    1\n  end\nend\n",
      'class A\n  HELP = "\nclass at column 0\nend\n"\n  def a; end\nend\n',
      "class A\n  def a = 1\n  def b; end\nend\n",
      "if x\n  def a\n  end\nend\n",
    ];
    for (const text of VALID) {
      assertEquals(sexp(text), { same: true, repairs: 0 }, text);
      assertEquals(sexp(text.replace(/\n/g, "\r\n")), {
        same: true,
        repairs: 0,
      }, text);
    }
  });

  it("keeps an error that stays on its own line as the parser reports it", () => {
    for (
      const text of [
        "x =\n",
        "1 +\n",
        "class A\n  def a\n    foo(k.)\n  end\nend\n",
        "class A < (B) ::C\n  def a\n  end\nend\n",
        "module ((Bar)) ::Baz\n  def a\n  end\nend\n",
      ]
    ) {
      assertEquals(sexp(text), { same: true, repairs: 0 }, text);
    }
  });

  it("does not repair `(Bar) ::Baz` while another method is broken", () => {
    const { ws } = open(
      "module Bar\n  module Baz\n  end\nend\nmodule ((Bar)) ::Baz\n  def spaced\n    foo(\n  end\n  def after; end\nend\n",
    );
    assertEquals(ws.fileRepairs(uri).map((r) => r.token), [")"]);
    assert(defsOf(ws).has("Bar::Baz#spaced"), [...defsOf(ws)].join(" "));
    assert(defsOf(ws).has("Bar::Baz#after"));
  });
});

describe("parse repair — segments", () => {
  const parse = (text: string) => ruby.parse(text);
  const cut = (text: string) => {
    const lines = text.split("\n");
    const { segments, headers } = segmentsOf(lines, parse);
    return {
      headers: headers.map((h) => lines[h.line].trim()),
      segments: segments.map((s) => `${s.first}-${s.last}`),
    };
  };

  it("pairs class, module and def lines with their end by indentation", () => {
    assertEquals(
      cut(
        "module A\n  class B\n    X = 1\n    def a\n      foo(\n    end\n\n    def b; end\n  end\nend\n",
      ),
      {
        headers: ["module A", "class B", "def a"],
        segments: ["2-2", "4-4", "7-7"],
      },
    );
  });

  it("keeps a block, a rescue body and a one-line def in one piece", () => {
    // The defs inside `Struct.new do` are not cut out of their block.
    assertEquals(
      cut("Foo = Struct.new(:a) do\n  def x\n    1\n  end\nend\n"),
      { headers: [], segments: ["0-4"] },
    );
    assertEquals(
      cut("class A\n  def a\n    1\n  rescue\n    2\n  end\nend\n"),
      { headers: ["class A"], segments: ["1-5"] },
    );
    assertEquals(cut("class A\n  def a; end\n  def b = 1\nend\n"), {
      headers: ["class A"],
      segments: ["1-2"],
    });
  });

  it("does not read a heredoc body, a comment or `__END__` text as code", () => {
    assertEquals(
      cut(
        "class A\n  def a\n    x = <<~T\n  def fake\n  end\n    T\n  end\n# end\nend\n__END__\nclass B\n",
      ),
      { headers: ["class A", "def a"], segments: ["2-5"] },
    );
  });

  it("keeps a class whose line is half typed, and its methods", () => {
    for (
      const [header, token] of [
        ["class Kid < Game::", "::"],
        ["module Game {", "{"],
        ["class Kid < (", "< ("],
      ]
    ) {
      const { ws } = open(
        `${header}\n  def a\n    1\n  end\n  def b; end\nend\nclass Other\n  def o; end\nend\n`,
      );
      const have = defsOf(ws);
      const name = header.split(" ")[1];
      for (const want of [name, `${name}#a`, `${name}#b`, "Other", "Other#o"]) {
        assert(have.has(want), `${header}: no ${want} in ${[...have]}`);
      }
      assertEquals(ws.fileRepairs(uri).map((r) => r.token), [token]);
    }
    const { ws } = open(
      "class Kid\n  def hit(n,\n    n + 1\n  end\n  def b; end\nend\n",
    );
    assertEquals([...defsOf(ws)].sort(), ["Kid", "Kid#b", "Kid#hit"]);
  });
});

describe("parse repair — limits and cost", () => {
  it("repairs any number of dangling dots", () => {
    let text = "class Big\n";
    for (let i = 0; i < 40; i++) text += `  def m${i}\n    x.\n  end\n`;
    text += "end\n";
    const { ws } = open(text);
    assertEquals(ws.fileRepairs(uri).length, 40);
    assertEquals(ws.fileTree(uri)!.rootNode.hasError, false);
    assertEquals(ws.defs.get("m39")![0].container, "Big");
  });

  // 1,500 lines, as a large game file.
  let big = "module Game\n";
  for (let i = 0; i < 214; i++) {
    big += `  class C${i}\n    # doc\n    def m${i}(a, b)\n` +
      `      x = a.foo(b).bar { |z| z + ${i} }\n      "s#{x}"\n    end\n  end\n`;
  }
  big += "end\n";
  const lines = big.split("\n");
  /** `big` with an open bracket and `dots` dangling dots. */
  const broken = (dots: number, bracket = "      x = foo("): string => {
    const copy = lines.slice();
    copy[11] = bracket;
    for (let i = 0; i < dots; i++) copy[4 + (i + 2) * 140] = "      x = a.";
    return copy.join("\n");
  };

  it("parses a bounded amount of text for a broken file", async () => {
    let parsed = 0;
    let calls = 0;
    const counting = await Ruby.init((real: RubyParser): RubyParser => ({
      parse: (...args) => {
        calls++;
        parsed += typeof args[0] === "string" ? args[0].length : 0;
        return real.parse(...args);
      },
      reset: () => real.reset(),
      delete: () => real.delete(),
    }));
    const measure = (text: string) => {
      parsed = 0;
      calls = 0;
      const tree = counting.parseRepaired(text);
      const repairs = counting.repairs(tree).length;
      tree.delete();
      return { repairs, ratio: parsed / text.length, calls };
    };
    assertEquals(measure(big), { repairs: 0, ratio: 1, calls: 1 });
    // First sight of the broken file: the plain parse, every segment once,
    // the patched text.
    const first = measure(broken(8));
    assertEquals(first.repairs, 9);
    assert(first.ratio < 4.5, `first parse read ${first.ratio}x the file`);
    // The next keystroke: only the segment that changed is parsed again.
    const next = measure(broken(8, "      x = foo(1,"));
    assertEquals(next.repairs, 9);
    assert(next.ratio < 2.1, `a keystroke read ${next.ratio}x the file`);
    assert(next.calls <= 8, `a keystroke took ${next.calls} parses`);
    // No structure to cut by: one segment, the whole file. Still bounded.
    let script = "";
    for (let i = 0; i < 1500; i++) {
      script += i === 700
        ? "if ready\n"
        : `x${i} = a.foo(${i}).bar { |z| z + 1 }\n`;
    }
    const whole = measure(script);
    assertEquals(whole.repairs, 1);
    assert(whole.ratio < 4.5, `a script read ${whole.ratio}x`);
    // Nor does a file with errors that stay on their lines cost a parse per
    // dangling dot.
    let local = "";
    for (let i = 0; i < 400; i++) {
      local += i % 40 === 0 ? `foo(k${i}.)\n` : `x${i} = a.foo(${i})\n`;
    }
    const dots = measure(`${local}y = [1 2]\n`);
    assert(dots.ratio < 6.5, `local errors read ${dots.ratio}x`);
  });

  it("re-indexes a broken 1,500-line file within a few times a clean one", () => {
    const ws = new Workspace(ruby);
    const best = (text: string): number => {
      let min = Infinity;
      for (let i = 0; i < 7; i++) {
        const start = performance.now();
        ws.indexFile(uri, `${text}# ${i}\n`);
        min = Math.min(min, performance.now() - start);
      }
      return min;
    };
    best(big);
    const clean = best(big);
    // Measured: about 1.5x to 2x. The bound is loose for slow CI machines;
    // before the cost was bounded this was 10x.
    for (
      const text of [broken(0), broken(3), broken(8), broken(8, "      if x")]
    ) {
      const took = best(text);
      assert(
        took < 4 * clean + 30,
        `broken ${took.toFixed(1)} ms, clean ${clean.toFixed(1)} ms`,
      );
    }
  });

  it("frees every tree of a broken file it re-indexes", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, broken(3));
    const before = Ruby.heapBytes();
    for (let i = 0; i < 200; i++) {
      ws.indexFile(uri, `${broken(3, `      x = foo(${i},`)}# ${i}\n`);
      assertEquals(ws.fileRepairs(uri).length, 4);
    }
    const grown = Ruby.heapBytes() - before;
    assert(grown < 16 * 2 ** 20, `WASM heap grew ${grown} bytes`);
  });
});

describe("parse repair — text that starts with `end`", () => {
  const body = "t = <<~EOS\n      Hello #{name}\n      end of it\n    EOS";
  it("keeps the methods below while a heredoc body is typed", () => {
    for (let i = 1; i <= body.length; i++) {
      const ws = new Workspace(ruby);
      ws.indexFile(
        "file:///proj/mygame/app/main.rb",
        `class Game\n  def tick args\n    ${
          body.slice(0, i)
        }\n  end\n  def after(a); end\nend\nclass Later\n  def z; end\nend\n`,
      );
      const typed = JSON.stringify(body.slice(0, i));
      assertEquals(ws.defs.get("after")?.[0].container, "Game", typed);
      assertEquals(ws.defs.get("Later")?.[0].container || "", "", typed);
      assertEquals(ws.defs.get("z")?.[0].container, "Later", typed);
    }
  });
});
