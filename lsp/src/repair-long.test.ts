import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";

import { unclosedByLayout } from "./repair.ts";
import { Ruby, type RubyParser } from "./ruby.ts";
import { Workspace } from "./workspace.ts";

const ruby = await Ruby.init();
const uri = "file:///proj/mygame/app/main.rb";

const rows = (n: number, at: number, bad: string) =>
  Array.from(
    { length: n },
    (_, i) => i === at ? bad : `  { id: ${i}, x: 1, y: 2 },`,
  ).join("\n");
const table = (n: number, bad: string) =>
  `def before; end\nROWS = [\n${rows(n, 10, bad)}\n]\ndef after; end\n`;
const method = (n: number, bad: string) => {
  const half = Array.from(
    { length: n / 2 },
    (_, i) => `  args.outputs.labels << { x: ${i}, y: 2 }\n`,
  ).join("");
  return `def before; end\ndef tick args\n${half}  ${bad}\n${half}end\ndef after; end\n`;
};

/** Indexes with `using` and returns what came of it. */
const index = (text: string, using = ruby) => {
  const ws = new Workspace(using);
  const tree = ws.indexFile(uri, text);
  return {
    defs: [...ws.defs.keys()],
    repairs: ws.fileRepairs(uri),
    error: tree.rootNode.hasError,
    tree,
  };
};

/** A `Ruby` whose clock runs out on every text `slow` is true for. */
const slowOn = (slow: (text: string) => boolean) => {
  let calls = 0;
  const made = Ruby.init((real: RubyParser): RubyParser => ({
    parse: (input, old, options) => {
      calls++;
      return options?.progressCallback && typeof input === "string" &&
          slow(input)
        ? null
        : real.parse(input, old, options);
    },
    reset: () => real.reset(),
    delete: () => real.delete(),
  }));
  return made.then((ruby) => ({ ruby, calls: () => calls }));
};

describe("repair of a long text — a bracket left open", () => {
  for (
    const [bad, token] of [
      ["{ id: 10, x: 1, ", "}"],
      ["{ id: 10, x: [1, ", "] }"],
      ["{ id: 10, x: max(1, 2", ") }"],
    ]
  ) {
    it(`closes \`${bad}\` in a table of 3,000 rows`, () => {
      const { defs, repairs, error } = index(table(3000, `  ${bad}`));
      assertEquals(defs, ["before", "ROWS", "after"]);
      assertEquals(error, false);
      assertEquals(repairs, [{
        kind: "insert",
        token,
        start: { line: 12, character: 2 },
        end: { line: 12, character: 2 + bad.trimEnd().length },
      }]);
    });
  }

  for (
    const [bad, token] of [
      ["foo(1,", ")"],
      ["x = [1, { a: ", "} ]"],
      ["list.each { |q|", "}"],
      ["x = %w[a b", "]"],
    ]
  ) {
    it(`closes \`${bad}\` in a method of 3,000 lines`, () => {
      const { defs, repairs, error } = index(method(3000, bad));
      assertEquals(defs, ["before", "tick", "after"]);
      assertEquals(error, false);
      assertEquals(repairs, [{
        kind: "insert",
        token,
        start: { line: 1502, character: 2 },
        end: { line: 1502, character: 2 + bad.trimEnd().length },
      }]);
    });
  }

  it("takes a few times as long as the whole text, not thirty", () => {
    const best = (text: string) => {
      let min = Infinity;
      for (let i = 0; i < 3; i++) {
        const start = performance.now();
        index(`${text}# ${i}\n`).tree.delete();
        min = Math.min(min, performance.now() - start);
      }
      return min;
    };
    // Measured at 12,000 rows: 1.1x. Before, 37x.
    const clean = best(table(8000, "  { id: 10, x: 1 },"));
    const broken = best(table(8000, "  { id: 10, x: 1, "));
    assert(
      broken < 4 * clean + 100,
      `broken ${broken.toFixed(0)} ms, clean ${clean.toFixed(0)} ms`,
    );
  });

  it("keeps the methods above one in a script with no structure", () => {
    const text = `def before; end\nfoo(1,\n${"x = a + 1\n".repeat(8000)}`;
    const { defs, repairs, error } = index(text);
    assertEquals(defs, ["before"]);
    assertEquals(error, false);
    assertEquals(repairs.length, 1);
  });
});

describe("repair of a long text — what it leaves alone", () => {
  const filler = `${"x = a.foo(1) + 2\n".repeat(1500)}`;
  for (
    const [name, code] of Object.entries({
      "an argument at the call's own indentation": "foo(1,\n2)\n",
      "an unindented block": "list.each {\ny = 1\n}\n",
      "a bracket in a string over lines": 's = "a (\nb"\n',
      "a bracket in a heredoc": "s = <<~EOS\n  a (\nEOS\n",
      "a bracket in a comment": "y = 1 # see (\n",
      "a bracket in a regex and a character": "y = /\\(/\nz = ?(\n",
      "a bracket in a word list": "y = %w|( [|\nz = '{'\n",
    })
  ) {
    it(`does not repair ${name}`, () => {
      const text = `${filler}${code}${filler}`;
      const { repairs, error, tree } = index(text);
      assertEquals(error, false);
      assertEquals(repairs, []);
      assertEquals(tree.rootNode.text, text);
    });
  }

  it("parses such a layout twice only the first time", async () => {
    const { ruby, calls } = await slowOn(() => false);
    index(`${filler}foo(1,\n2)\n`, ruby);
    const first = calls();
    index(`${filler}foo(1,\n2)\n# more\n`, ruby);
    assertEquals([first, calls() - first], [2, 1]);
  });
});

describe("repair of a long text — out of time", () => {
  const bad = "oops = 1 1";
  it("repairs the piece with the error and keeps the rest", async () => {
    const { ruby } = await slowOn((text) =>
      text.length > 8000 && text.includes(bad)
    );
    const { defs, repairs, error, tree } = index(
      method(2000, `${bad}\n  kept = 2`),
      ruby,
    );
    assertEquals(defs, ["before", "tick", "after"]);
    assertEquals(error, false);
    assertEquals(repairs.map((r) => r.start.line), [1002]);
    assertEquals(tree.rootNode.text.includes("kept = 2"), true);
  });

  it("blanks the inside of a statement that cannot be cut", async () => {
    const { ruby } = await slowOn((text) => text.includes("id: 10, x"));
    const text = table(1500, "  { id: 10, x: 1 1 },");
    const { defs, repairs, error, tree } = index(text, ruby);
    assertEquals(defs, ["before", "ROWS", "after"]);
    assertEquals(error, false);
    assertEquals(repairs.map((r) => [r.start.line, r.end.line]), [[2, 1501]]);
    assertEquals(tree.rootNode.endPosition.row, text.split("\n").length - 1);
  });

  it("does not report whole code on a slow computer", async () => {
    const text = method(2000, "x = 1");
    const { ruby } = await slowOn((piece) => piece.length > 8000);
    const { defs, repairs, error } = index(text, ruby);
    assertEquals(defs, ["before", "tick", "after"]);
    assertEquals(error, false);
    assertEquals(repairs, []);
  });
});

describe("what the repair remembers", () => {
  it("does not hold on to the text of each broken edit", async () => {
    // `gc` needs a V8 flag, so this runs in a process of its own.
    const code = `
      const { Ruby } = await import(${
      JSON.stringify(new URL("./ruby.ts", import.meta.url).href)
    });
      const ruby = await Ruby.init();
      const lines = [];
      for (let k = 0; k < 80; k++) {
        lines.push("class C" + k, "  def m(a, b)", "    x = a + b",
          "    args.outputs.labels << { x: 1, y: 2, text: 'hi there' }",
          "  end", "end");
      }
      const edit = (i) => {
        const text = lines.slice();
        text[2 + 6 * (i % 50)] = "    x = a + foo(" + i + ",";
        ruby.parseRepaired(text.join("\\n")).delete();
      };
      const used = () => { gc(); gc(); return Deno.memoryUsage().heapUsed; };
      for (let i = 0; i < 50; i++) edit(i);
      const before = used();
      for (let i = 50; i < 550; i++) edit(i);
      console.log((used() - before) / 500 / lines.join("\\n").length);
    `;
    const { stdout, stderr } = await new Deno.Command(Deno.execPath(), {
      args: ["eval", "--no-lock", "--v8-flags=--expose-gc", code],
    }).output();
    const copies = Number(new TextDecoder().decode(stdout));
    // Before: 1.1 copies of the file for each edit. Now: 0.1.
    assert(
      stdout.length > 0 && copies < 0.5,
      `${copies} copies of the file per edit ${
        new TextDecoder().decode(stderr)
      }`,
    );
  });
});

describe("unclosedByLayout", () => {
  const closers = (text: string) =>
    unclosedByLayout(text.split("\n"), new Set()).map((c) =>
      `${c.line}${c.closers}`
    );
  it("places each closer after the last code inside the bracket", () => {
    assertEquals(closers("foo(1,\n  2,\n\n  # c\nbar"), ["1)"]);
    assertEquals(closers("a = [\n  { x: 1,\n  { x: 2 },\n]"), ["1},"]);
    assertEquals(closers("h = {\n  a: [1,\n  b: 2\n}"), ["1],"]);
    assertEquals(closers("l.each { |q|\n  foo(1,\n  bar\n}"), ["1)"]);
    assertEquals(closers("foo([{ a: 1"), ["0}])"]);
    assertEquals(closers("foo(bar {\n  1\n}, 2)\nx[\n  1\n]"), []);
    assertEquals(closers('x = "#{f("(")} (" # (\ny = a / (b) / 2'), []);
  });
});

describe("a string cut off inside `#{`", () => {
  const cutOff = {
    'x = "a #{': '} "',
    'x = "a #{foo(': ') } "',
    'x = "a #{foo("': '" ) } "',
    'x = "a #{h[1, ': '] } "',
    'x = "a #{h.map { |q|': '} } "',
    'go("a #{foo(1': ') } " )',
  };
  for (const [bad, token] of Object.entries(cutOff)) {
    for (const lines of [10, 300, 4000]) {
      it(`is closed on its line: \`${bad}\` in ${lines} lines`, () => {
        const { defs, repairs, error } = index(method(lines, bad));
        assertEquals(defs, ["before", "tick", "after"]);
        assertEquals(error, false);
        const line = 2 + lines / 2;
        assertEquals(repairs, [{
          kind: "insert",
          token,
          start: { line, character: 2 },
          end: { line, character: 2 + bad.trimEnd().length },
        }]);
      });
    }
  }

  it("is not parsed as written in a long text", async () => {
    const text = method(4000, 'x = "a #{foo(');
    const { ruby: slow } = await slowOn((piece) => piece === text);
    const { defs, error } = index(text, slow);
    assertEquals(defs, ["before", "tick", "after"]);
    assertEquals(error, false);
  });

  for (
    const whole of [
      'x = "a #{foo(1,\n    2)} b"',
      'x = "a #{foo.map do |q|\n    "#{q}"\n  end} b"',
      'x = "a\n  #{b} c"',
      "x = '#{'",
      'x = "a \\#{b"',
      'x = <<~EOS\n    "a #{foo(1)} #{\n    2}\n  EOS',
    ]
  ) {
    for (const lines of [10, 1000]) {
      it(`leaves ${JSON.stringify(whole)} alone in ${lines} lines`, () => {
        const { defs, repairs, error } = index(method(lines, whole));
        assertEquals(defs, ["before", "tick", "after"]);
        assertEquals(error, false);
        assertEquals(repairs, []);
      });
    }
  }
});

describe("a method too long to blank whole", () => {
  for (
    const bad of [
      "gn = lambda do |q",
      "fn = ->(a, b",
      "x = y =~ /^b(oss",
      "case x\n  when /^b(",
    ]
  ) {
    it(`costs the lines around the error, not the file: \`${bad}\``, () => {
      const body = method(300, bad);
      // As it is usually laid out, and with the methods not indented.
      for (const inner of [body.replace(/^(?=.)/gm, "  "), body]) {
        const { defs } = index(`class Game\n${inner}end\nclass Later; end\n`);
        assertEquals(defs, ["Game", "before", "tick", "after", "Later"]);
      }
    });
  }
});
