import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { Ruby } from "../ruby.ts";
import { EngineIndex } from "../engine.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import type { Ctx } from "./ctx.ts";
import { diagnostics } from "./diagnostics.ts";

// intersect_rect?: two required + one optional positional; rect_one's body
// reads x/y/w/h so it derives a duck shape. anchor_rect: one positional + a
// required and an optional keyword. dot: exactly two required. path: one
// required plus a rest — the "at least N" arity phrasing.
const GEOMETRY_RB = `module Geometry
  def intersect_rect?(rect_one, rect_two, tolerance = 0.1)
    rect_one.x
    rect_one.y
    rect_one.w
    rect_one.h
    rect_two.x
  end

  def anchor_rect(rect, anchor_x:, anchor_y: 0.5)
    rect.x
  end

  def dot(a, b)
  end

  def zoom(rect:, ratio: nil, **ignore)
  end

  def options(a, **opts)
  end

  def path(start, *rest)
  end

  def place(target, at:)
    at.x
    at.y
  end

  def inside_rect? outer
  end

  def angle_to other_point
  end

  def paren_read(rect)
    (rect).x
  end

  def after_for(rect)
    for rect in list
      rect.y
    end
  end

  def lam(rect)
    ->(rect) { rect.y }
  end

  def dest(rect)
    xs.each { |(rect)| rect.y }
  end

  def mass(rect)
    a, rect = 1, other
    rect.y
  end

  def nested(rect)
    a, (b, rect) = xs
    rect.y
  end

  def star(rect)
    a, *rect = xs
    rect.y
  end

  def onlystar(rect)
    *rect = xs
    rect.x
  end

  def rescued(rect)
    begin
      boom
    rescue => rect
      rect.y
    end
  end

  def matched(rect)
    foo => rect
    rect.y
  end

  def incased(rect)
    case foo
    in rect
      rect.y
    end
  end

  def shifted(a, b = nil, c)
    c.x
  end

  def tail(a, *rest, b)
    b.x
  end

  def tail_kw(a, *rest, b, anchor_x:)
    b.x
  end

  def placed(a, b = nil, *rest, c)
    c.x
  end

  class << self
    def angle_to start_point, end_point
    end

    def distance point_one, point_two
    end
  end
end
`;

type Diag = {
  message: string;
  severity: number;
  code?: string;
  codeDescription?: { href: string };
};

let ruby: Ruby;
let root: string;
let engine: EngineIndex;
let emptyEngine: EngineIndex;

const makeCtx = (eng: EngineIndex): Ctx => {
  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const yard = new YardRenderer(resolver);
  return { ws, resolver, yard, engine: eng };
};

const run = (eng: EngineIndex, text: string): Diag[] => {
  const ctx = makeCtx(eng);
  const uri = "file:///test.rb";
  ctx.ws.indexFile(uri, text);
  return diagnostics(ctx, uri) as Diag[];
};

const messages = (diags: Diag[]): string[] => diags.map((d) => d.message);
const has = (diags: Diag[], substr: string): boolean =>
  diags.some((d) => d.message.includes(substr));

beforeAll(async () => {
  ruby = await Ruby.init();
  root = await Deno.makeTempDir({ prefix: "drenv-diagnostics-" });
  const dir = join(root, "7.11");
  await ensureDir(join(dir, "docs", "oss", "dragon"));
  await ensureDir(join(dir, "docs", "api"));
  await Deno.writeTextFile(
    join(dir, "docs", "oss", "dragon", "geometry.rb"),
    GEOMETRY_RB,
  );
  engine = await EngineIndex.build(ruby, dir);
  emptyEngine = await EngineIndex.build(ruby, join(root, "does-not-exist"));
});

afterAll(async () => {
  await Deno.remove(root, { recursive: true });
});

describe("diagnostics — engine fixture sanity", () => {
  it("indexes Geometry as a validity receiver with a non-empty api entry", () => {
    assert(engine.validityReceivers.has("Geometry"));
    assert((engine.api.get("Geometry")?.length ?? 0) > 0);
  });
});

describe("diagnostics — syntax errors", () => {
  it("names the missing node in the message", () => {
    const diags = run(engine, "1 +\n");
    assert(
      has(diags, "syntax error: missing identifier"),
      messages(diags).join(" | "),
    );
    const err = diags.find((d) => d.message.includes("syntax error"))!;
    assertEquals(err.severity, 1);
  });

  it("flags a bare ERROR node", () => {
    const diags = run(engine, "x =\n");
    const err = diags.find((d) => d.message === "syntax error");
    assert(err, messages(diags).join(" | "));
    assertEquals(err.severity, 1);
  });

  it("marks an unclosed bracket on its own line, not over the class", () => {
    const diags = run(
      engine,
      "class Kid\n  def run\n    foo(1,\n  end\n  def after; end\nend\n",
    ) as (Diag & { range: unknown })[];
    assertEquals(
      diags.filter((d) => d.message.startsWith("syntax error")).map((d) => [
        d.message,
        d.severity,
        d.range,
      ]),
      [[
        "syntax error: missing `)`",
        1,
        {
          start: { line: 2, character: 4 },
          end: { line: 2, character: 10 },
        },
      ]],
    );
  });

  it("reports an unclosed bracket in a file that still parses, once, at the bracket", () => {
    const cases: [string, string, number, number, number][] = [
      ["def tick args\n  x = (1 + 2\n  y = 3\nend\n", ")", 1, 6, 1],
      ["def f(a, b\n  a\nend\n", ")", 0, 5, 1],
      // The grammar takes the inner one for unclosed, not the call's.
      ["a = foo((1, 2)\nb = 1\n", ")", 0, 8, 1],
      ["x = %w(a b\ny\n", ")", 0, 4, 3],
    ];
    for (const [text, closer, line, character, width] of cases) {
      const errors = (run(engine, text) as (Diag & { range: unknown })[])
        .filter((d) => d.severity === 1);
      assertEquals(
        errors.map((d) => [d.message, d.range]),
        [[`syntax error: missing \`${closer}\``, {
          start: { line, character },
          end: { line, character: character + width },
        }]],
        text,
      );
    }
  });

  it("shows a parse failure on the first line", () => {
    // The parser throws on a heredoc identifier this long.
    const id = "A".repeat(300);
    const diags = run(
      engine,
      `def gone; end\nX = <<~${id}\n  hi\n${id}\n`,
    ) as (Diag & { range: unknown })[];
    assertEquals(diags.length, 1);
    assert(diags[0].message.startsWith("the Ruby parser cannot read"));
    // An empty range is not drawn by editors.
    assertEquals(diags[0].range, {
      start: { line: 0, character: 0 },
      end: { line: 1, character: 0 },
    });
  });

  it("underlines a dangling dot, not the class it sits in", () => {
    const text = [
      "class Kid",
      "  def a; end",
      "  def run",
      "    k = Kid.new",
      "    k.",
      "  end",
      "end",
      "",
    ].join("\n");
    const errors = (run(engine, text) as (Diag & { range: unknown })[])
      .filter((d) => d.severity === 1);
    assertEquals(errors.map((d) => [d.message, d.range]), [[
      "syntax error: expected a name after `.`",
      { start: { line: 4, character: 5 }, end: { line: 4, character: 6 } },
    ]]);
  });

  it("does not warn about a method the project adds to an engine module", () => {
    const text = [
      "module Geometry",
      "  def self.my_helper(a); end",
      "  class << self",
      "    def eigen_helper; end",
      "  end",
      "  def plain_helper; end",
      "end",
      "module Extra",
      "  def from_extra; end",
      "end",
      "module Geometry",
      "  extend Extra",
      "end",
      "module Nest",
      "  module Geometry",
      "    def self.nested_only; end",
      "  end",
      "end",
      "def tick args",
      "  Geometry.my_helper({ x: 1 })",
      "  Geometry.eigen_helper",
      "  Geometry.plain_helper",
      "  Geometry.from_extra",
      "  ::Geometry.my_helper(1)",
      "  Geometry.nested_only",
      "  Geometry.nope(1)",
      "end",
      "",
    ].join("\n");
    assertEquals(
      messages(run(engine, text)).filter((m) => m.includes("not a method")),
      [
        "`nested_only` is not a method on Geometry (DragonRuby 7.11)",
        "`nope` is not a method on Geometry (DragonRuby 7.11)",
      ],
    );
  });

  it("checks a project override against the project's def, not the engine's", () => {
    // The engine's `dot(a, b)` takes two. The project's takes one.
    const text = "module Geometry\n  def self.dot(a); end\nend\n" +
      "Geometry.dot(1)\n";
    assertEquals(messages(run(engine, text)), []);
    assert(has(run(engine, "Geometry.dot(1)\n"), "expects 2"));
  });

  it("still flags an error the dangling dot did not cause", () => {
    const diags = run(engine, "def foo(\n  k.\nend\n");
    assert(has(diags, "syntax error"), messages(diags).join(" | "));
  });

  it("fires with no engine installed (engine-independent)", () => {
    const diags = run(emptyEngine, "1 +\n");
    assert(has(diags, "syntax error"));
  });
});

describe("diagnostics — method validity", () => {
  it("warns on an unknown method, naming the engine version", () => {
    const diags = run(engine, "Geometry.nope(1, 2)\n");
    assert(
      has(diags, "`nope` is not a method on Geometry (DragonRuby 7.11)"),
      messages(diags).join(" | "),
    );
    assertEquals(diags[0].severity, 2);
  });

  it("does not check a name on the line after a line-ending dot", () => {
    // `Geometry.` typed above `Geometry.distance(a, b)` parses as the chain
    // `Geometry.Geometry.distance(a, b)`. The second `Geometry` is the next
    // statement, not a method of the first.
    const diags = run(
      engine,
      "def tick args\n  Geometry.\n  Geometry.distance(a, b)\nend\n",
    );
    assert(!has(diags, "is not a method"), messages(diags).join(" | "));
    // On one line the name is still checked.
    const same = run(engine, "def tick args\n  Geometry.Geometry\nend\n");
    assert(has(same, "`Geometry` is not a method on Geometry"));
  });

  it("does not warn on a known method", () => {
    const diags = run(engine, "Geometry.intersect_rect?(a, b)\n");
    assertEquals(messages(diags), []);
  });

  it("keeps an instance method that has no eigenclass twin", () => {
    const diags = run(engine, "Geometry.inside_rect?(a)\n");
    assertEquals(messages(diags), []);
  });

  it("uses the eigenclass arity for Geometry.angle_to, not the instance wrapper", () => {
    const ok = run(engine, "Geometry.angle_to(p1, p2)\n");
    assertEquals(messages(ok), []);
    const diags = run(engine, "Geometry.angle_to(p1)\n");
    assert(
      has(diags, "angle_to(start_point, end_point)"),
      messages(diags).join(" | "),
    );
    assert(!has(diags, "angle_to(other_point)"), messages(diags).join(" | "));
  });

  it("keeps an eigenclass-only method (distance)", () => {
    const diags = run(engine, "Geometry.distance(a)\n");
    assert(
      has(diags, "distance(point_one, point_two)"),
      messages(diags).join(" | "),
    );
  });
});

describe("diagnostics — positional arity", () => {
  it("reports a range for optional trailing params", () => {
    const diags = run(engine, "Geometry.intersect_rect?(a)\n");
    assert(
      has(
        diags,
        "Geometry.intersect_rect? expects 2..3 positional argument(s) — " +
          "`intersect_rect?(rect_one, rect_two, tolerance = 0.1)` — got 1",
      ),
      messages(diags).join(" | "),
    );
  });

  it("reports an exact count when there are no optionals", () => {
    const diags = run(engine, "Geometry.dot(a)\n");
    assert(
      has(
        diags,
        "Geometry.dot expects 2 positional argument(s) — `dot(a, b)` — got 1",
      ),
      messages(diags).join(" | "),
    );
  });

  it("reports 'at least N' when a rest param is present", () => {
    const diags = run(engine, "Geometry.path()\n");
    assert(
      has(
        diags,
        "Geometry.path expects at least 1 positional argument(s) — " +
          "`path(start, *rest)` — got 0",
      ),
      messages(diags).join(" | "),
    );
  });

  it("collapses trailing bare pairs into an options hash on a kwarg-less method", () => {
    // `dot(a, b)` has no keyword params; the idiomatic `dot(a, x: 1, y: 2)`
    // option hash must not read as three positional args.
    const diags = run(engine, "Geometry.dot(a, x: 1, y: 2)\n");
    assert(
      !has(diags, "positional argument(s)"),
      messages(diags).join(" | "),
    );
  });

  it("still counts a single trailing pair (no options hash to collapse)", () => {
    // One trailing pair is a lone arg, not a hash — `dot` is short a positional.
    const diags = run(engine, "Geometry.dot(x: 1)\n");
    assert(
      has(diags, "Geometry.dot expects 2 positional argument(s)"),
      messages(diags).join(" | "),
    );
  });

  it("reports arity for a paren-less call and does not count a block", () => {
    const bare = run(engine, "Geometry.dot\n");
    assert(
      has(
        bare,
        "Geometry.dot expects 2 positional argument(s) — `dot(a, b)` — got 0",
      ),
      messages(bare).join(" | "),
    );
    const blocked = run(engine, "Geometry.dot { |x| x }\n");
    assert(
      has(blocked, "`dot(a, b)` — got 0"),
      messages(blocked).join(" | "),
    );
    const withArg = run(engine, "Geometry.dot(a) { |x| x }\n");
    assert(
      has(withArg, "`dot(a, b)` — got 1"),
      messages(withArg).join(" | "),
    );
    assert(!has(withArg, "got 2"), messages(withArg).join(" | "));
  });

  it("reports a splat call only when it already has too many", () => {
    for (const args of ["*xs", "a, *xs", "a, b, *xs"]) {
      const diags = run(engine, `Geometry.dot(${args})\n`);
      assertEquals(messages(diags), [], args);
    }
    const over = run(engine, "Geometry.dot(a, b, c, *xs)\n");
    assert(
      has(over, "`dot(a, b)` — got at least 3"),
      messages(over).join(" | "),
    );
  });
});

describe("diagnostics — keyword arguments", () => {
  it("flags an unknown keyword, listing the accepted ones", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, anchor_x: 1, bad: 2)\n");
    assert(
      has(
        diags,
        "`bad:` is not a keyword of Geometry.anchor_rect — " +
          "accepted: anchor_x:, anchor_y:",
      ),
      messages(diags).join(" | "),
    );
  });

  it("flags a missing required keyword", () => {
    const diags = run(engine, "Geometry.anchor_rect(r)\n");
    assert(
      has(
        diags,
        "Geometry.anchor_rect is missing required keyword(s) `anchor_x:` — " +
          "`anchor_rect(rect, anchor_x:, anchor_y: 0.5)`",
      ),
      messages(diags).join(" | "),
    );
  });

  it("normalizes hash-rocket symbol keys for keyword matching", () => {
    // `:anchor_x => 1` must resolve to the `anchor_x:` keyword, not read as an
    // unknown/missing one.
    const diags = run(engine, "Geometry.anchor_rect(r, :anchor_x => 1)\n");
    assertEquals(messages(diags), []);
  });

  it("treats a quoted keyword as that keyword", () => {
    const diags = run(engine, 'Geometry.anchor_rect(r, "anchor_x": 1)\n');
    assertEquals(messages(diags), []);
  });

  it("unescapes a quoted symbol keyword before matching it", () => {
    const diags = run(
      engine,
      'Geometry.anchor_rect(r, :"o\\"clock" => 1)\n',
    );
    const text = messages(diags).join(" | ");
    assert(text.includes('`o"clock:`'), text);
    assert(!text.includes('o\\"clock'), text);
  });

  it("treats **opts as a kwarg forwarder, not a positional argument", () => {
    // hash_splat neither counts toward positional arity nor leaves required
    // keywords unsatisfied — the splat may supply them.
    const diags = run(engine, "Geometry.anchor_rect(r, **opts)\n");
    assertEquals(messages(diags), []);
  });

  it("accepts any keyword where the method takes **rest", () => {
    for (
      const call of [
        "Geometry.zoom(rect: r, at: 1, extra: 2)",
        "Geometry.options(1, extra: 2)",
      ]
    ) {
      assertEquals(messages(run(engine, `${call}\n`)), [], call);
    }
    // The named keywords and the positionals are still checked.
    assert(has(run(engine, "Geometry.zoom(at: 1)\n"), "`rect:`"));
    assert(has(run(engine, "Geometry.zoom(1, rect: r)\n"), "expects 0"));
    assert(has(run(engine, "Geometry.options(1, 2, k: 3)\n"), "expects 1"));
  });

  it("does not emit an arity error when **opts trails positionals", () => {
    const diags = run(engine, "Geometry.dot(a, b, **opts)\n");
    assert(
      !has(diags, "positional argument(s)"),
      messages(diags).join(" | "),
    );
  });
});

describe("diagnostics — duck shape", () => {
  it("flags a positional hash when the method also takes keywords", () => {
    const diags = run(engine, "Geometry.anchor_rect({ y: 1 }, anchor_x: 1)\n");
    const text = messages(diags).join(" | ");
    assert(
      text.includes("argument 1 (`rect`) is missing `.x`") &&
        text.includes("Geometry.anchor_rect reads rect.x"),
      text,
    );
  });

  it("flags a parenthesized positional hash when the method also takes keywords", () => {
    const diags = run(
      engine,
      "Geometry.anchor_rect(({ y: 1 }), anchor_x: 1)\n",
    );
    const text = messages(diags).join(" | ");
    assert(
      text.includes("argument 1 (`rect`) is missing `.x`") &&
        text.includes("Geometry.anchor_rect reads rect.x"),
      text,
    );
  });

  it("flags a one-hop positional hash when the method also takes keywords", () => {
    const diags = run(
      engine,
      "def go\n  p = { y: 1 }\n  Geometry.anchor_rect(p, anchor_x: 1)\nend\n",
    );
    assert(
      has(diags, "argument 1 (`rect`) is missing `.x`"),
      messages(diags).join(" | "),
    );
  });

  it("flags a hash literal missing the read geometric attrs", () => {
    const diags = run(
      engine,
      "Geometry.intersect_rect?({ x: 1, y: 2 }, other)\n",
    );
    assert(
      has(
        diags,
        "argument 1 (`rect_one`) is missing `.h`, `.w` — " +
          "Geometry.intersect_rect? reads rect_one.h, rect_one.w, " +
          "rect_one.x, rect_one.y",
      ),
      messages(diags).join(" | "),
    );
  });

  it("flags a keyword hash-literal value missing attrs", () => {
    const diags = run(engine, "Geometry.place(t, at: { x: 1 })\n");
    assert(
      has(
        diags,
        "keyword `at:` (`at`) is missing `.y` — Geometry.place reads at.x, at.y",
      ),
      messages(diags).join(" | "),
    );
  });
});

describe("diagnostics — one-hop literal shape check", () => {
  it("resolves an identifier to its same-method literal hash and flags it", () => {
    const diags = run(
      engine,
      "def go\n  p = { x: 0 }\n  Geometry.intersect_rect?(p, q)\nend\n",
    );
    assert(
      has(diags, "argument 1 (`rect_one`) is missing `.h`, `.w`"),
      messages(diags).join(" | "),
    );
  });

  it("stays silent when the literal is reassigned (uncertain type)", () => {
    const diags = run(
      engine,
      "def go\n  p = { x: 0 }\n  p = other\n  " +
        "Geometry.intersect_rect?(p, q)\nend\n",
    );
    assertEquals(messages(diags), []);
  });

  it("stays silent when the local is element-mutated before use", () => {
    const diags = run(
      engine,
      "def go\n  p = { x: 0 }\n  p[:w] = 1\n  " +
        "Geometry.intersect_rect?(p, q)\nend\n",
    );
    assertEquals(messages(diags), []);
  });

  it("stays silent when the literal is not a hash", () => {
    const diags = run(
      engine,
      "def go\n  p = [1, 2]\n  Geometry.intersect_rect?(p, q)\nend\n",
    );
    assertEquals(messages(diags), []);
  });

  it("resolves an identifier keyword value through one hop", () => {
    const diags = run(
      engine,
      "def go\n  a = { x: 1 }\n  Geometry.place(t, at: a)\nend\n",
    );
    assert(
      has(diags, "keyword `at:` (`at`) is missing `.y`"),
      messages(diags).join(" | "),
    );
  });
});

describe("diagnostics — new perf rules", () => {
  it("flags an array primitive pushed to a render layer", () => {
    const diags = run(engine, "args.outputs.sprites << [1, 2]\n");
    const d = diags.find((x) => x.code === "array-primitives");
    assert(d, messages(diags).join(" | "));
    assertEquals(d.severity, 3);
    assert((d.codeDescription?.href ?? "").includes("rendering-primitives"));
  });

  it("does not flag a hash pushed to a render layer", () => {
    const diags = run(engine, "args.outputs.sprites << { x: 1 }\n");
    assert(!diags.some((d) => d.code === "array-primitives"));
  });

  it("keeps a hint at Information in a method with no known callers", () => {
    // `orphan` is never called → in-degree 0 → cannot prove cold → Information.
    const diags = run(
      engine,
      "def orphan\n  xs.map { |x| x }\n  y = 1\nend\n",
    );
    const d = diags.find((x) => x.code === "unused-map");
    assert(d, messages(diags).join(" | "));
    assertEquals(d.severity, 3);
  });

  it("softens a hint to Hint when the method has a caller but no tick path", () => {
    // `helper` is called by `side` (in-degree > 0) but no tick reaches it.
    const src = [
      "def side\n  helper\nend",
      "def helper\n  xs.map { |x| x }\n  y = 1\nend",
    ].join("\n\n") + "\n";
    const diags = run(engine, src);
    const d = diags.find((x) => x.code === "unused-map");
    assert(d, messages(diags).join(" | "));
    assertEquals(d.severity, 4);
  });

  it("keeps a hint at Information on a tick-reachable method", () => {
    const src = [
      "def tick args\n  recurse 1\nend",
      "def recurse n\n  recurse(n - 1)\nend",
    ].join("\n\n") + "\n";
    const diags = run(engine, src);
    const d = diags.find((x) => x.code === "recursion");
    assert(d, messages(diags).join(" | "));
    assertEquals(d.severity, 3);
  });
});

describe("diagnostics — mutation during iteration (perf hint)", () => {
  const SRC = "list.each do |item|\n  list.delete(item)\nend\n";

  it("emits an Information diagnostic linking the performance guide", () => {
    const diags = run(engine, SRC);
    const hint = diags.find((d) => d.code === "array-manipulation");
    assert(hint, messages(diags).join(" | "));
    assertEquals(hint.severity, 3);
    assertEquals(
      hint.codeDescription?.href,
      "https://docs.dragonruby.org/#/guides/troubleshoot-performance?id=array-manipulation",
    );
    assert(hint.message.includes("is mutated (`delete`)"));
    assert(
      hint.message.includes("Troubleshoot Performance → Array Manipulation"),
    );
  });

  it("flags `<<` appends inside the loop", () => {
    const diags = run(engine, "list.each do |item|\n  list << item\nend\n");
    assert(has(diags, "is appended to (`<<`)"), messages(diags).join(" | "));
  });

  it("fires with no engine installed (engine-independent)", () => {
    const diags = run(emptyEngine, SRC);
    assert(diags.some((d) => d.code === "array-manipulation"));
  });
});

describe("diagnostics — certainty gates", () => {
  it("does not warn for a receiver outside VALIDITY_RECEIVERS", () => {
    // Foo is a constant but not an engine module we own.
    assertEquals(messages(run(engine, "Foo.whatever(1, 2, 3)\n")), []);
    // Array gets completions, never validity/arity warnings.
    assertEquals(messages(run(engine, "Array.bogus(1)\n")), []);
  });

  it("does not warn for a non-constant (literal) receiver", () => {
    assertEquals(messages(run(engine, "[1, 2].bogus_method\n")), []);
  });

  it("does not shape-check non-literal arguments", () => {
    // Identifiers can't be duck-shape-checked — no type inference. Arity is
    // satisfied (2 args), so nothing is emitted.
    assertEquals(
      messages(run(engine, "Geometry.intersect_rect?(foo, bar)\n")),
      [],
    );
  });

  it("emits nothing about an engine module when no engine is installed", () => {
    // validityReceivers still has Geometry, but api has no entry — the gate
    // requires both, so no validity/arity/kwarg/shape diagnostics fire.
    const diags = run(emptyEngine, "Geometry.nope(1)\n");
    assertEquals(messages(diags), []);
  });
});

describe("diagnostics — symbol keys, splats, and shape reads", () => {
  it("does not treat a string rocket as the symbol keyword", () => {
    const diags = run(
      engine,
      'Geometry.anchor_rect(r, anchor_x: 1, "anchor_y" => 2)\n',
    );
    const text = messages(diags).join(" | ");
    assert(text.includes("is not a keyword"), text);
  });

  it("does not treat a required string rocket as the required keyword", () => {
    const diags = run(engine, 'Geometry.anchor_rect(r, "anchor_x" => 1)\n');
    const text = messages(diags).join(" | ");
    assert(text.includes("missing required keyword(s) `anchor_x:`"), text);
  });

  it("accepts a percent-literal symbol keyword", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, %s[anchor_x] => 1)\n");
    assertEquals(messages(diags), []);
  });

  it("still requires anchor_x when the keyword splat is an empty hash", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, **{})\n");
    const text = messages(diags).join(" | ");
    assert(text.includes("missing required keyword(s) `anchor_x:`"), text);
  });

  it("still requires anchor_x when the keyword splat is nil", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, **nil)\n");
    const text = messages(diags).join(" | ");
    assert(text.includes("missing required keyword(s) `anchor_x:`"), text);
  });

  it("still requires anchor_x when the keyword splat is empty parentheses", () => {
    for (
      const source of [
        "Geometry.anchor_rect(r, **())\n",
        "Geometry.anchor_rect(r, **(()))\n",
        "Geometry.anchor_rect(r, **((())))\n",
        "Geometry.anchor_rect(r, **(nil))\n",
        "Geometry.anchor_rect(r, **((1; nil)))\n",
        "Geometry.anchor_rect(r, **(;))\n",
        "Geometry.anchor_rect(r, **((;)))\n",
        "Geometry.anchor_rect(r, **((# comment\n)))\n",
      ]
    ) {
      const text = messages(run(engine, source)).join(" | ");
      assert(
        text.includes("missing required keyword(s) `anchor_x:`"),
        text || source,
      );
    }
  });

  it("does not treat a statement-list splat of an integer as an empty keyword splat", () => {
    const text = messages(
      run(engine, "Geometry.anchor_rect(r, **((nil; 1)))\n"),
    )
      .join(" | ");
    assert(!text.includes("missing required keyword"), text);
  });

  it("still requires anchor_x when a literal splat omits it", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, **{ anchor_y: 1 })\n");
    const text = messages(diags).join(" | ");
    assert(text.includes("missing required keyword(s) `anchor_x:`"), text);
  });

  it("flags an unknown keyword inside a literal splat", () => {
    const diags = run(
      engine,
      "Geometry.anchor_rect(r, **{ anchor_x: 1, bad: 1 })\n",
    );
    const text = messages(diags).join(" | ");
    assert(text.includes("`bad:` is not a keyword"), text);
  });

  it("does not treat string keys as geometric attrs", () => {
    const diags = run(
      engine,
      'Geometry.intersect_rect?({ "x" => 1, "y" => 2, "w" => 3, "h" => 4 }, other)\n',
    );
    const text = messages(diags).join(" | ");
    assert(text.includes("argument 1 (`rect_one`) is missing"), text);
  });

  it("flags an empty hash literal missing every read attr", () => {
    const diags = run(engine, "Geometry.intersect_rect?({}, other)\n");
    const text = messages(diags).join(" | ");
    assert(text.includes("argument 1 (`rect_one`) is missing"), text);
  });

  it("checks an absolute constant receiver", () => {
    const diags = run(engine, "::Geometry.dot(1)\n");
    const text = messages(diags).join(" | ");
    assert(
      text.includes("Geometry.dot expects 2 positional argument(s)"),
      text,
    );
  });

  it("derives a shape from a parenthesized parameter read", () => {
    const diags = run(engine, "Geometry.paren_read({ y: 1 })\n");
    const text = messages(diags).join(" | ");
    assert(text.includes("argument 1 (`rect`) is missing `.x`"), text);
  });

  it("does not demand attrs read off the for-loop variable", () => {
    assertEquals(messages(run(engine, "Geometry.after_for({ x: 1 })\n")), []);
  });

  it("does not demand attrs read off a shadowing lambda parameter", () => {
    assertEquals(messages(run(engine, "Geometry.lam({ x: 1 })\n")), []);
  });

  it("does not demand attrs read off a destructured block parameter", () => {
    assertEquals(messages(run(engine, "Geometry.dest({ x: 1 })\n")), []);
  });

  it("does not demand attrs read after a mass assignment of the parameter", () => {
    assertEquals(messages(run(engine, "Geometry.mass({ x: 1 })\n")), []);
  });

  it("does not demand attrs read after a nested destructuring assignment", () => {
    assertEquals(messages(run(engine, "Geometry.nested({ x: 1 })\n")), []);
  });

  it("does not demand attrs read after a splatted mass assignment", () => {
    assertEquals(messages(run(engine, "Geometry.star({ x: 1 })\n")), []);
  });

  it("does not demand attrs read after a bare rest assignment", () => {
    assertEquals(messages(run(engine, "Geometry.onlystar({ y: 1 })\n")), []);
  });

  it("does not demand attrs read off a rescue variable", () => {
    assertEquals(messages(run(engine, "Geometry.rescued({ x: 1 })\n")), []);
  });

  it("does not demand attrs read after a pattern assignment", () => {
    assertEquals(messages(run(engine, "Geometry.matched({ x: 1 })\n")), []);
  });

  it("does not demand attrs read off a case-in pattern", () => {
    assertEquals(messages(run(engine, "Geometry.incased({ x: 1 })\n")), []);
  });

  it("does not treat an identifier rocket as the keyword of the same name", () => {
    const diags = run(engine, "Geometry.anchor_rect(r, anchor_x => 1)\n");
    assert(
      messages(diags).join(" | ").includes(
        "missing required keyword(s) `anchor_x:`",
      ),
      messages(diags).join(" | "),
    );
  });

  it("does not report an interpolated symbol as the keyword text", () => {
    const diags = run(engine, 'Geometry.anchor_rect(r, :"anch#{n}" => 1)\n');
    const text = messages(diags).join(" | ");
    assert(!text.includes("anch#{n}"), text);
    assert(!text.includes("missing required keyword"), text);
  });

  it("does not report an interpolated label as the keyword text", () => {
    const diags = run(engine, 'Geometry.anchor_rect(r, "anch#{n}": 1)\n');
    const text = messages(diags).join(" | ");
    assert(!text.includes("anch#{n}"), text);
    assert(!text.includes("missing required keyword"), text);
  });

  it("does not treat an identifier rocket as the geometric attr of that name", () => {
    const diags = run(
      engine,
      "Geometry.intersect_rect?({ x => 1, :y => 2, :w => 3, :h => 4 }, o)\n",
    );
    assert(
      messages(diags).join(" | ").includes(
        "argument 1 (`rect_one`) is missing `.x`",
      ),
      messages(diags).join(" | "),
    );
  });

  it("does not shape-check a hash that follows a positional splat", () => {
    const diags = run(engine, "Geometry.intersect_rect?(*xs, { x: 1 })\n");
    assert(
      !messages(diags).join(" | ").includes("missing"),
      messages(diags).join(" | "),
    );
  });

  it("does not shape-check a hash that follows a splat on a keyword method", () => {
    const diags = run(
      engine,
      "Geometry.anchor_rect(*xs, { y: 1 }, anchor_x: 1)\n",
    );
    assert(
      !messages(diags).join(" | ").includes("missing"),
      messages(diags).join(" | "),
    );
  });

  it("shape-checks the parameter that follows *rest", () => {
    const diags = run(engine, "Geometry.tail({ y: 1 }, { x: 1 }, { z: 1 })\n");
    assert(
      messages(diags).join(" | ").includes("(`b`) is missing `.x`"),
      messages(diags).join(" | "),
    );
  });

  it("binds the argument after an omitted optional to the post-rest parameter", () => {
    const diags = run(
      engine,
      "Geometry.placed({ y: 1 }, { z: 1 })\n",
    );
    assert(
      messages(diags).join(" | ").includes(
        "argument 2 (`c`) is missing `.x`",
      ),
      messages(diags).join(" | "),
    );
  });

  it("binds the second hash to the required parameter after an unfilled optional", () => {
    // `shifted(a, b = nil, c)` has no rest. Two hashes bind `c`, not `b`.
    const diags = run(engine, "Geometry.shifted({ x: 1 }, { y: 1 })\n");
    assertEquals(messages(diags), [
      "argument 2 (`c`) is missing `.x` — Geometry.shifted reads c.x",
    ]);
  });

  it("shape-checks a post-rest parameter when the call also passes keywords", () => {
    const diags = run(
      engine,
      "Geometry.tail_kw({ y: 1 }, { x: 1 }, { z: 1 }, anchor_x: 1)\n",
    );
    assert(
      messages(diags).join(" | ").includes("(`b`) is missing `.x`"),
      messages(diags).join(" | "),
    );
  });

  it("shape-checks a one-hop parenthesized positional hash", () => {
    const diags = run(
      engine,
      "def go\n  p = ({ y: 1 })\n  Geometry.anchor_rect(p, anchor_x: 1)\nend\n",
    );
    assert(
      messages(diags).join(" | ").includes(
        "argument 1 (`rect`) is missing `.x`",
      ),
      messages(diags).join(" | "),
    );
  });

  it("shape-checks a one-hop parenthesized keyword hash", () => {
    const diags = run(
      engine,
      "def go\n  p = ({ x: 1 })\n  Geometry.place(t, at: p)\nend\n",
    );
    assert(
      messages(diags).join(" | ").includes(
        "keyword `at:` (`at`) is missing `.y`",
      ),
      messages(diags).join(" | "),
    );
  });
});

describe("diagnostics — a file that did not change is not walked again", () => {
  it("still answers for what changed elsewhere", () => {
    const ctx = makeCtx(engine);
    const a = "file:///a.rb";
    const b = "file:///b.rb";
    ctx.ws.indexFile(a, "def spin\n  spin\n  Geometry.nope\nend\n");
    ctx.ws.indexFile(b, "\n");
    const severities = () =>
      (diagnostics(ctx, a) as Diag[]).map((d) => d.severity).sort();
    assertEquals(severities(), [2, 4]);

    const tree = ctx.ws.fileTree(a)!;
    const root = tree.rootNode;
    let walks = 0;
    Object.defineProperty(tree, "rootNode", {
      get: () => (walks++, root),
    });
    // `tick` reaches `spin`, and the project now has `Geometry.nope`.
    ctx.ws.indexFile(
      b,
      "def tick args\n  spin\nend\nmodule Geometry\n  def self.nope\n  end\nend\n",
    );
    assertEquals(severities(), [3]);
    ctx.ws.indexFile(b, "\n");
    assertEquals(severities(), [2, 4]);
    assertEquals(walks, 0);
  });
});

describe("diagnostics — a call still being typed", () => {
  const uri = "file:///typing.rb";
  const warnings = (ctx: Ctx): string[] =>
    messages(
      (diagnostics(ctx, uri) as Diag[]).filter((d) => d.severity === 2),
    );
  const insert = (ctx: Ctx, character: number, text: string) => {
    const position = { line: 1, character };
    ctx.ws.applyEdits(uri, [{
      range: { start: position, end: position },
      text,
    }]);
  };

  /** Types `text` on an empty line of a method, one key at a time. With
   * `pairs`, the editor adds and steps over closers as editors do. */
  const typed = (text: string, pairs: boolean) => {
    const ctx = makeCtx(engine);
    ctx.ws.indexFile(uri, "def go\n  \nend\n");
    const closers: Record<string, string> = { "(": ")", "{": " }" };
    const added: string[] = [];
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (pairs && added.length && (ch === ")" || ch === "}")) {
        added.pop();
      } else {
        const closer = pairs ? closers[ch] : undefined;
        if (closer) added.push(closer);
        insert(ctx, 2 + i, ch + (closer?.trim() ?? ""));
        if (closer) {
          // The cursor stays between the pair.
          ctx.ws.typing = { uri, pos: { line: 1, character: 3 + i } };
        }
      }
      if (i < text.length - 1) {
        assertEquals(warnings(ctx), [], text.slice(0, i + 1));
      }
    }
    return ctx;
  };

  const GOOD = "d = Geometry.place({ x: 1, y: 2 }, at: { x: 3, y: 4 })";

  for (const pairs of [false, true]) {
    it(`says nothing while a good call is typed (pairs: ${pairs})`, () => {
      assertEquals(warnings(typed(GOOD, pairs)), []);
    });
  }

  it("warns about a wrong call once it is closed", () => {
    const ctx = typed("Geometry.dot(1)", false);
    assertEquals(warnings(ctx).length, 1);
  });

  it("holds a paren-less call until the typing stops", () => {
    const ctx = typed("Geometry.dot 1", false);
    assertEquals(warnings(ctx), []);
    ctx.ws.typing = null; // a save
    assertEquals(warnings(ctx).length, 1);
  });

  it("warns about a paren-less call once the cursor leaves its line", () => {
    const ctx = typed("Geometry.dot 1", false);
    insert(ctx, 16, "\n  ");
    assertEquals(warnings(ctx).length, 1);
  });

  it("says only that an unclosed call is unclosed", () => {
    const found = run(engine, "def go\n  Geometry.dot(1\n  x = 2\nend\n");
    assert(found.length > 0);
    assert(found.every((d) => d.severity === 1), messages(found).join());
  });
});

describe("diagnostics — project code on an engine module's name", () => {
  const warned = (text: string) =>
    messages(run(engine, text).filter((d) => d.severity === 2));

  for (
    const text of [
      "def Geometry.mine; end\nGeometry.mine\n",
      "def Geometry.dot(a); end\nGeometry.dot(1)\n",
      "class << Geometry\n  def mine; end\nend\nGeometry.mine\n",
      "module Geometry\n  class << self\n    alias mine dot\n  end\nend\nGeometry.mine\n",
      "module Geometry\n  alias_method :mine, :dot\nend\nGeometry.mine\n",
      "Geometry.singleton_class.alias_method :mine, :dot\nGeometry.mine\n",
      "module Game\n  module Geometry\n    def self.area(a); end\n  end\n  def self.go\n    Geometry.area(1)\n    Geometry.mine\n  end\nend\n",
      "module Game\n  module Geometry; end\n  class Hero\n    def go\n      Geometry.dot(1)\n    end\n  end\nend\n",
    ]
  ) {
    it(`does not check ${JSON.stringify(text)}`, () => {
      assertEquals(warned(text), []);
    });
  }

  it("still checks the engine's module beside the project's own", () => {
    for (
      const text of [
        "module Game\n  module Geometry; end\n  ::Geometry.nope\nend\n",
        "module Game\n  module Geometry; end\nend\nGeometry.nope\n",
        "module Game\n  def Other.nope; end\nend\nGeometry.nope\n",
      ]
    ) {
      assertEquals(warned(text).length, 1, text);
    }
  });
});
