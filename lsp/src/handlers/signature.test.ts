import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { spy } from "@std/testing/mock";
// deno-lint-ignore no-import-prefix
import { Parser } from "npm:web-tree-sitter@0.25.3";

import { Ruby } from "../ruby.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import { EngineIndex } from "../engine.ts";
import type { Ctx } from "./ctx.ts";
import { signatureHelp } from "./signature.ts";
import process from "node:process";

const GEOMETRY_RB = `module Geometry
  # Instance wrapper. Constant calls must not use this signature.
  def distance other_point
  end

  def angle_to other_point
  end

  # Rotates a point around another.
  def rotate_point point, angle, around = nil
    point.x
  end

  class << self
    # Returns the distance between two points.
    def distance point_one, point_two
      point_one.x
      point_one.y
      point_two.x
      point_two.y
    end

    def angle_to start_point, end_point
    end

    def solo engine_only
    end

    def tuned base, speed: 1, loud: false
    end

    def lonely lonely_arg
    end
  end
end
`;

const FIXTURE = `def sig_demo
  Geometry.distance({x: 0, y: 0}, {x: 3, y: 4})
  Geometry.rotate_point point_a, angle_b
  Geometry.rotate_point(1, 2, 3, 4)
  Geometry.distance()
  Geometry.angle_to(p1, p2)
  local.thing(1, 2)
end
`;

// A doc-only (C-implemented) Array method whose single code fence makes its
// signature unambiguous — reachable through a one-hop typed variable receiver.
const ARRAY_MD = [
  "# Array",
  "",
  "## `combine`",
  "",
  "Combines two collections.",
  "",
  "```ruby",
  "def combine other, weight",
  "end",
  "```",
  "",
  "## `Array` Class Methods",
  "",
  "- `filter_map`",
].join("\n");

const TYPED = `def typed_sig
  items = []
  items.combine(a, b)
end
`;

const URI = "file:///test/sig.rb";
const TYPED_URI = "file:///test/typed_sig.rb";

// deno-lint-ignore no-explicit-any
type Sig = any;

let ruby: Ruby;
let root: string;
let ctx: Ctx;

beforeAll(async () => {
  ruby = await Ruby.init();
  root = await Deno.makeTempDir({ prefix: "drenv-signature-" });
  const dir = join(root, "7.11");
  await ensureDir(join(dir, "docs", "oss", "dragon"));
  await ensureDir(join(dir, "docs", "api"));
  await Deno.writeTextFile(
    join(dir, "docs", "oss", "dragon", "geometry.rb"),
    GEOMETRY_RB,
  );
  await Deno.writeTextFile(join(dir, "docs", "api", "array.md"), ARRAY_MD);

  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const yard = new YardRenderer(resolver);
  const engine = await EngineIndex.build(ruby, dir);
  ctx = { ws, resolver, yard, engine };
  ws.indexFile(URI, FIXTURE);
  ws.indexFile(TYPED_URI, TYPED);
});

afterAll(async () => {
  await Deno.remove(root, { recursive: true });
});

// The distance call is on line index 1.
const distanceLine = FIXTURE.split("\n").findIndex((l) =>
  l.includes("Geometry.distance({")
);
const rotateLine = FIXTURE.split("\n").findIndex((l) =>
  l.includes("rotate_point point_a")
);
const overArgLine = FIXTURE.split("\n").findIndex((l) =>
  l.includes("rotate_point(1, 2, 3, 4)")
);

describe("signatureHelp", () => {
  it("renders the signature and parameters of an engine call", () => {
    const line = FIXTURE.split("\n")[distanceLine];
    const sig: Sig = signatureHelp(ctx, URI, {
      line: distanceLine,
      character: line.indexOf("({") + 2, // inside the first argument
    });
    assert(sig);
    assertEquals(
      sig.signatures[0].label,
      "Geometry.distance(point_one, point_two)",
    );
    assertEquals(sig.signatures[0].parameters.length, 2);
    assertEquals(sig.activeSignature, 0);
  });

  it("tracks the active parameter from the cursor position", () => {
    const line = FIXTURE.split("\n")[distanceLine];
    const first: Sig = signatureHelp(ctx, URI, {
      line: distanceLine,
      character: line.indexOf("{x: 0") + 2,
    });
    assertEquals(first.activeParameter, 0);

    const second: Sig = signatureHelp(ctx, URI, {
      line: distanceLine,
      character: line.indexOf("{x: 3") + 2,
    });
    assertEquals(second.activeParameter, 1);
  });

  it("handles paren-less command calls", () => {
    const line = FIXTURE.split("\n")[rotateLine];
    const sig: Sig = signatureHelp(ctx, URI, {
      line: rotateLine,
      character: line.indexOf("angle_b") + 3,
    });
    assert(sig, "expected signature help on a paren-less call");
    assertEquals(
      sig.signatures[0].label,
      "Geometry.rotate_point(point, angle, around = nil)",
    );
    assertEquals(sig.activeParameter, 1);
  });

  it("highlights nothing past the last parameter", () => {
    // Four arguments against a three-param signature: the index is the
    // number of parameters, which is out of range.
    const line = FIXTURE.split("\n")[overArgLine];
    const sig: Sig = signatureHelp(ctx, URI, {
      line: overArgLine,
      character: line.length - 1, // past every argument, before the `)`
    });
    assertEquals(sig.signatures[0].parameters.length, 3);
    assertEquals(sig.activeParameter, 3);
  });

  it("uses the eigenclass angle_to, not angle_to(other_point)", () => {
    const lineNo = FIXTURE.split("\n").findIndex((l) =>
      l.includes("Geometry.angle_to")
    );
    const line = FIXTURE.split("\n")[lineNo];
    const sig: Sig = signatureHelp(ctx, URI, {
      line: lineNo,
      character: line.indexOf("(p1") + 1,
    });
    assert(sig);
    assertEquals(
      sig.signatures[0].label,
      "Geometry.angle_to(start_point, end_point)",
    );
  });

  it("returns null when the receiver has no engine entry", () => {
    const line = FIXTURE.split("\n").findIndex((l) =>
      l.includes("local.thing")
    );
    const sig = signatureHelp(ctx, URI, { line, character: 10 });
    assertEquals(sig, null);
  });

  it("returns null outside any call", () => {
    const sig = signatureHelp(ctx, URI, { line: 0, character: 3 });
    assertEquals(sig, null);
  });

  it("helps a one-hop typed variable receiver (items = []; items.combine)", () => {
    const line = TYPED.split("\n").findIndex((l) =>
      l.includes("items.combine")
    );
    const col = TYPED.split("\n")[line].indexOf("(a,") + 1;
    const sig: Sig = signatureHelp(ctx, TYPED_URI, { line, character: col });
    assert(sig, "expected signature help via the inferred Array type");
    assertEquals(sig.signatures[0].label, "items.combine(other, weight)");
    assertEquals(sig.signatures[0].parameters.length, 2);
    assertEquals(sig.activeParameter, 0);
  });

  it("uses the outer call when the cursor is on the comma after an inner call", () => {
    const src =
      "def tick\n  Geometry.distance(Geometry.angle_to(1, 2), 3)\nend\n";
    const uri = "file:///test/comma.rb";
    ctx.ws.indexFile(uri, src);
    const lineNo = 1;
    const line = src.split("\n")[lineNo];
    const outer: Sig = signatureHelp(ctx, uri, {
      line: lineNo,
      character: line.indexOf("),") + 1,
    });
    assert(outer);
    assertEquals(
      outer.signatures[0].label,
      "Geometry.distance(point_one, point_two)",
    );
    const inner: Sig = signatureHelp(ctx, uri, {
      line: lineNo,
      character: line.indexOf("1,") + 1,
    });
    assert(inner);
    assertEquals(
      inner.signatures[0].label,
      "Geometry.angle_to(start_point, end_point)",
    );
  });

  it("signs super with the method it reaches", () => {
    const FILE = (line: string) =>
      `module Loud
  def say(word, times); end
end
class Base
  # @param [Integer] a
  # @param [String] b
  # @return [Unit]
  def initialize(a, b); end
  def self.build(kind); end
end
class Kid < Base
  include Loud
  def initialize(x)
    INIT
  end
  def say(x)
    SAY
  end
  def self.build(x)
    BUILD
  end
  def only_here(x)
    ONLY
  end
end
def top(a)
  TOP
end
`.replace(line, "super(‸)");
    for (
      const [place, want] of [
        ["INIT", "super(a: Integer, b: String) → Unit @0"],
        ["SAY", "super(word, times) @0"],
        ["BUILD", "super(kind) @0"],
        // Nothing above: the method's own parameters are not what `super` takes.
        ["ONLY", null],
        ["TOP", null],
      ] as const
    ) assertEquals(helpIn({ "super.rb": FILE(place) }).sig, want, place);
  });

  it("signs the writer on mp and the reader on =", () => {
    const src = [
      "class Unit",
      "  # @!attribute [rw] mp",
      "  #   @return [Integer] mana",
      "end",
      "def tick",
      "  unit = Unit.new",
      "  unit.mp=(1)",
      "end",
      "",
    ].join("\n");
    const uri = "file:///test/writer.rb";
    ctx.ws.indexFile(uri, src);
    const lineNo = src.split("\n").findIndex((l) => l.includes("unit.mp="));
    const line = src.split("\n")[lineNo];
    const writer: Sig = signatureHelp(ctx, uri, {
      line: lineNo,
      character: line.indexOf("mp="),
    });
    assert(writer);
    assertEquals(writer.signatures[0].label, "unit.mp=(mp) → Integer");
    const reader: Sig = signatureHelp(ctx, uri, {
      line: lineNo,
      character: line.indexOf("="),
    });
    assert(reader);
    assertEquals(reader.signatures[0].label, "unit.mp() → Integer");
  });

  it("keeps a user instance method ahead of an engine singleton-only method", () => {
    const src = [
      "class Geometry",
      "  # @param [Integer] other",
      "  def solo other",
      "  end",
      "  # @param [Integer] mine",
      "  def angle_to mine",
      "  end",
      "end",
      "def tick",
      "  geo = Geometry.new",
      "  geo.solo(1)",
      "  geo.angle_to(1)",
      "  geo.lonely(1)",
      "end",
      "",
    ].join("\n");
    const uri = "file:///test/typed_engine.rb";
    ctx.ws.indexFile(uri, src);
    const atCall = (needle: string) => {
      const line = src.split("\n").findIndex((l) => l.includes(needle));
      return signatureHelp(ctx, uri, {
        line,
        character: src.split("\n")[line].indexOf("(1") + 1,
      }) as Sig;
    };
    const solo = atCall("geo.solo");
    assert(solo);
    assertEquals(solo.signatures[0].label, "geo.solo(other: Integer)");
    const angle = atCall("geo.angle_to");
    assert(angle);
    assertEquals(angle.signatures[0].label, "geo.angle_to(other_point)");
    const lonely = atCall("geo.lonely");
    assert(lonely);
    assertEquals(lonely.signatures[0].label, "geo.lonely(lonely_arg)");
  });

  it("signs a parenthesized constant and a leading ::", () => {
    const src = [
      "class Foo",
      "  class Bar",
      "    # @param [Integer] n",
      "    # @return [Hud]",
      "    def self.baz n",
      "    end",
      "    # @param [String] n",
      "    # @return [String]",
      "    def baz n",
      "    end",
      "  end",
      "end",
      "def tick",
      "  (Foo::Bar).baz(1)",
      "  ((Foo::Bar)).baz(1)",
      "  ::Geometry.distance(1, 2)",
      "  (Geometry).distance(1, 2)",
      "  (:: Geometry).distance(1, 2)",
      "end",
      "",
    ].join("\n");
    const uri = "file:///test/paren-sig.rb";
    const ws = new Workspace(ruby);
    ws.indexFile(uri, src);
    const resolver = new Resolver(ws);
    const local = {
      ws,
      resolver,
      yard: new YardRenderer(resolver),
      engine: ctx.engine,
    };
    const at = (needle: string) => {
      const line = src.split("\n").findIndex((l) => l.includes(needle));
      const text = src.split("\n")[line]!;
      return signatureHelp(local, uri, {
        line,
        character: text.indexOf("(1") + 1,
      }) as Sig;
    };
    assertEquals(
      at("(Foo::Bar).baz").signatures[0].label,
      "(Foo::Bar).baz(n: Integer) → Hud",
    );
    assertEquals(
      at("((Foo::Bar)).baz").signatures[0].label,
      "((Foo::Bar)).baz(n: Integer) → Hud",
    );
    assertEquals(
      at("::Geometry.distance").signatures[0].label,
      "::Geometry.distance(point_one, point_two)",
    );
    assertEquals(
      at("(Geometry).distance").signatures[0].label,
      "(Geometry).distance(point_one, point_two)",
    );
    assertEquals(
      at("(:: Geometry).distance").signatures[0].label,
      "(:: Geometry).distance(point_one, point_two)",
    );
  });
});

describe("signatureHelp — calls on self, closed calls, overloads", () => {
  const fresh = (name: string, marked: string) => {
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const local: Ctx = {
      ws,
      resolver,
      yard: new YardRenderer(resolver),
      engine: ctx.engine,
    };
    const uri = `file:///test/${name}`;
    const marks = new Map<string, { line: number; character: number }>();
    let text = "";
    let last = 0;
    for (const m of marked.matchAll(/«(\w+)»/g)) {
      text += marked.slice(last, m.index);
      const lines = text.split("\n");
      marks.set(m[1]!, {
        line: lines.length - 1,
        character: lines.at(-1)!.length,
      });
      last = m.index! + m[0].length;
    }
    ws.indexFile(uri, text + marked.slice(last));
    return (mark: string): string | null => {
      const sig: Sig = signatureHelp(local, uri, marks.get(mark)!);
      return sig ? `${sig.signatures[0].label} @${sig.activeParameter}` : null;
    };
  };

  const ARGS = [
    "class Ship",
    "  # @param x [Integer]",
    "  # @param y [Integer]",
    "  # @param z [Integer]",
    "  def go(x, y, z); end",
    "  # @overload move(x, y)",
    "  #   @param x [Integer]",
    "  #   @param y [Integer]",
    "  # @overload move(point)",
    "  #   @param point [Hash]",
    "  def move(*args); end",
    "  def run(a, b)",
    "    go(«open»)",
    "    go(1«first»)",
    "    go(1«before», 2)",
    "    go(1 «spaced», 2)",
    "    go(1,«comma»)",
    "    go(1, «space»)",
    "    go(1, 2«second»)",
    "    go(1, 2 «second_spaced»)",
    "    go 1«command»",
    "    go 1, 2«command_second»",
    "    go(go(1, 2)«after_inner», 3)",
    "    go(go(1, 2«inner»), 3)",
    '    go(1, "a,«string»b", 3)',
    '    go(1, "#{a«interpolation»}")',
    "    go(1, [1, 2«array»])",
    "    go(1, { k: 1, j: 2«hash»})",
    "    go(*a«splat»)",
    "    go(*a, b«after_splat»)",
    "    go(",
    "      1«line_one»,",
    "      «blank»",
    "    )",
    "    go(",
    "      1, # one, two",
    "      2«commented»",
    "    )",
    "    s = Ship.new",
    "    s.move(1«one»)",
    "    s.move(1,«two»)",
    "    s.move(1«one_of_two», 2)",
    "    s.move(1, &b«blocked»)",
    "    Geometry.distance(a«engine»)",
    "    Geometry.distance(a, b«engine_second»)",
    "  end",
    "end",
    "",
  ].join("\n");

  it("highlights the argument the cursor is in or touching", () => {
    const sig = fresh("args.rb", ARGS);
    const go = "go(x: Integer, y: Integer, z: Integer)";
    const at = (index: number, ...marks: string[]) => {
      for (const mark of marks) {
        assertEquals(sig(mark), `${go} @${index}`, mark);
      }
    };
    at(0, "open", "first", "before", "spaced", "command", "after_inner");
    at(0, "splat", "line_one");
    at(1, "comma", "space", "second", "second_spaced", "command_second");
    at(1, "inner", "string", "interpolation", "array", "hash");
    at(1, "after_splat", "blank", "commented");
    const engine = "Geometry.distance(point_one, point_two)";
    assertEquals(sig("engine"), `${engine} @0`);
    assertEquals(sig("engine_second"), `${engine} @1`);
  });

  it("picks the overload that holds the highlighted argument", () => {
    const sig = fresh("args.rb", ARGS);
    assertEquals(sig("one"), "s.move(point: Hash) @0");
    assertEquals(sig("two"), "s.move(x: Integer, y: Integer) @1");
    assertEquals(sig("one_of_two"), "s.move(x: Integer, y: Integer) @0");
    // A block argument is not a second positional one.
    // Nor does it belong to `point`, so nothing is highlighted.
    assertEquals(sig("blocked"), "s.move(point: Hash) @1");
  });

  const KEYWORDS = [
    "class Ship",
    "  # @param x [Integer]",
    "  # @param y [Integer]",
    "  def go(x, y); end",
    "  # @param name [String]",
    "  # @param speed [Float]",
    "  # @param loud [Boolean]",
    "  def fire(name, speed: 1.0, loud: false); end",
    "  # @param a [Integer]",
    "  def opts(a, b = 1, speed:, **rest); end",
    "  # @param a [Integer]",
    "  def many(a, *more, last: 1, &blk); end",
    "  # @param a [Integer]",
    "  def plain(a, b); end",
    "  # @overload turn(x, y)",
    "  #   @param x [Integer]",
    "  #   @param y [Integer]",
    "  # @overload turn(point)",
    "  #   @param point [Hash]",
    "  def turn(*args); end",
    "  def run(pl, h)",
    "    s = Ship.new",
    '    s.fire("a", loud: true, speed: «speed_late»)',
    '    s.fire("a", loud: «loud_first»)',
    '    s.fire("a", lo«inside_key»ud: true)',
    '    s.fire("a", loud: true«after_value»)',
    '    s.fire("a", loud: true, «next_due»)',
    '    s.fire("a",«first_due» loud: true)',
    '    s.fire("a", «first_keyword»)',
    '    s.fire("a", lo«half»)',
    '    s.fire("a", loud: 1, sp«half_late»)',
    '    s.fire "a", loud: 1, speed: 2«command»',
    '    s.fire("a", "loud": 2«quoted»)',
    '    s.fire("a", :loud => 2«rocket»)',
    "    s.fire(n«name», speed: 2)",
    "    s.opts(1, 2, sp«opts_half»)",
    "    s.opts(1, 2, speed: 1, «opts_next»)",
    "    s.opts(1, 2, other: 1«opts_other»)",
    "    s.opts(1, 2, **h«opts_splat»)",
    "    s.opts(1, speed: 1«opts_skip»)",
    "    s.many(1, 2, 3, 4«rest»)",
    "    s.many(1, *h, «rest_after_splat»)",
    "    s.many(1, 2, last: 3«rest_then_key»)",
    "    s.many(1, &h«block»)",
    "    s.plain(1, k: 1, j: 2«hash»)",
    "    s.plain(k: 1, j: 2«only_hash»)",
    "    s.plain(k: 1, «hash_comma»)",
    "    s.turn(x: 1, y: 2«hash_overload»)",
    "    Geometry.tuned(1, loud: true, speed: 2«engine_speed»)",
    "    Geometry.tuned(1, lo«engine_half»)",
    "    Geometry.tuned(1, loud: 1, «engine_next»)",
    "  end",
    "end",
    "",
  ].join("\n");

  it("matches a keyword argument to the parameter of that name", () => {
    const sig = fresh("keywords.rb", KEYWORDS);
    const at = (index: number, ...marks: string[]) => {
      for (const mark of marks) {
        assertEquals(sig(mark)?.split(" @")[1], `${index}`, mark);
      }
    };
    at(0, "name");
    at(1, "speed_late", "next_due", "first_keyword", "half_late", "command");
    at(2, "loud_first", "inside_key", "after_value", "first_due", "half");
    at(2, "quoted", "rocket");
    // `opts(a, b = 1, speed:, **rest)`
    at(2, "opts_half", "opts_skip");
    at(3, "opts_next", "opts_other", "opts_splat");
    // `many(a, *more, last: 1, &blk)`: an `@param` list shows no `&blk`.
    at(1, "rest", "rest_after_splat");
    at(2, "rest_then_key");
    // No keyword parameters: the pairs are one positional hash.
    at(1, "hash");
    at(0, "only_hash", "hash_comma");
    assertEquals(sig("hash_overload"), "s.turn(point: Hash) @0");
  });

  it("matches engine keywords by name", () => {
    const sig = fresh("keywords.rb", KEYWORDS);
    const tuned = "Geometry.tuned(base, speed: 1, loud: false)";
    assertEquals(sig("engine_speed"), `${tuned} @1`);
    assertEquals(sig("engine_half"), `${tuned} @2`);
    assertEquals(sig("engine_next"), `${tuned} @1`);
  });

  it("signs the call around an argument that is itself a call", () => {
    const sig = fresh(
      "nested.rb",
      [
        "class Ship",
        "  # @param x [Integer]",
        "  # @param y [Integer]",
        "  def go(x, y); end",
        "  # @param n [Integer]",
        "  def one(n); end",
        "end",
        "def tick pl",
        "  s = Ship.new",
        "  s.go(1, pl.foo«call»)",
        "  s.go(pl.foo«first», 2)",
        "  s.go(1, pl.foo.bar«chain»)",
        "  s.go(1, [pl.foo«array»])",
        "  s.go(1, { a: pl.foo«hash»})",
        "  s.go(1, 2 + pl.foo«operand»)",
        '  s.go(1, "#{pl.foo«interpolation»}")',
        "  s.go(1, s.one«name»)",
        "  s.go(1, s.one(«own»))",
        "  s.go(1, s.one(2)«closed»)",
        "  s.go 1, pl.foo«command»",
        "  s.go(",
        "    1,",
        "    pl.foo«lines»",
        "  )",
        "  s.one«alone»(1)",
        "  describe 1 do",
        "    s.one«in_block»",
        "  end",
        "  private def helper",
        "    s = Ship.new",
        "    s.one«in_def»",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const go = "s.go(x: Integer, y: Integer)";
    const one = "s.one(n: Integer)";
    for (
      const mark of [
        "call",
        "chain",
        "array",
        "hash",
        "operand",
        "interpolation",
        "name",
        "closed",
        "command",
        "lines",
      ]
    ) assertEquals(sig(mark), `${go} @1`, mark);
    assertEquals(sig("first"), `${go} @0`);
    // Its own parentheses make it the innermost call.
    assertEquals(sig("own"), `${one} @0`);
    // With no parentheses around it, the call on the cursor still signs.
    for (const mark of ["alone", "in_block", "in_def"]) {
      assertEquals(sig(mark), `${one} @0`, mark);
    }
  });

  const SELF = [
    "# @param kind [Symbol]",
    "# @param n [Integer]",
    "# @return [Array]",
    "def spawn(kind, n = 1); end",
    "def untyped(a, b); end",
    "class Base",
    "  # @param speed [Integer]",
    "  def inherited(speed, extra); end",
    "end",
    "class Foo < Base",
    "  # @param a [Integer]",
    "  # @param b [String]",
    "  def go(a, b); end",
    "  # @param name [String]",
    "  def self.build(name, opts); end",
    "  # @param other [Foo]",
    "  def self.go(other); end",
    "  def run",
    "    go(1, «bare»)",
    "    go 1, «command»2",
    "    self.go(1, «self»)",
    "    spawn(:x, «top»)",
    "    inherited(1, «inherited»)",
    "    untyped(1, «untyped»)",
    "    build(1, «wrong_side»)",
    "    missing(1, «missing»)",
    "  end",
    "  def self.make",
    "    build(1, «class_bare»)",
    "    self.build(1, «class_self»)",
    "    go(«class_go»)",
    "    spawn(:x, «class_top»)",
    "  end",
    "  class << self",
    "    def eigen",
    "      build(1, «eigen»)",
    "    end",
    "  end",
    "  build(«body»)",
    "end",
    "spawn(:x, «script»)",
    "",
  ].join("\n");

  it("signs a bare call and `self.` with the method `self` reaches", () => {
    const sig = fresh("self.rb", SELF);
    assertEquals(sig("bare"), "go(a: Integer, b: String) @1");
    assertEquals(sig("command"), "go(a: Integer, b: String) @1");
    assertEquals(sig("self"), "self.go(a: Integer, b: String) @1");
    assertEquals(sig("inherited"), "inherited(speed: Integer, extra) @1");
    // A class method, the eigenclass and the class body call the class side.
    assertEquals(sig("class_bare"), "build(name: String, opts) @1");
    assertEquals(sig("class_self"), "self.build(name: String, opts) @1");
    assertEquals(sig("class_go"), "go(other: Foo) @0");
    assertEquals(sig("eigen"), "build(name: String, opts) @1");
    assertEquals(sig("body"), "build(name: String, opts) @0");
  });

  it("signs a top-level def from a method, a class method and the script", () => {
    const sig = fresh("self.rb", SELF);
    const label = "spawn(kind: Symbol, n: Integer) → Array @1";
    assertEquals(sig("top"), label);
    assertEquals(sig("class_top"), label);
    assertEquals(sig("script"), label);
  });

  it("signs the method Ruby's mixin order reaches", () => {
    // Ruby: `include A, B` puts A first; `prepend P` answers before K's own.
    const sig = fresh(
      "mixins.rb",
      [
        "module A",
        "  # @param from_a [Integer]",
        "  def m(from_a); end",
        "end",
        "module B",
        "  # @param from_b [Integer]",
        "  def m(from_b); end",
        "end",
        "module P",
        "  # @param from_p [Integer]",
        "  def m(from_p); end",
        "end",
        "class Pair; include A, B; end",
        "class Wrap",
        "  prepend P",
        "  # @param own [Integer]",
        "  def m(own); end",
        "end",
        "Pair.new.m(«pair»)",
        "Wrap.new.m(«wrap»)",
        "",
      ].join("\n"),
    );
    assertEquals(sig("pair"), "Pair.new.m(from_a: Integer) @0");
    assertEquals(sig("wrap"), "Wrap.new.m(from_p: Integer) @0");
  });

  it("stays quiet for an unreachable or unknown bare call", () => {
    const sig = fresh("self.rb", SELF);
    assertEquals(sig("untyped"), "untyped(a, b) @1");
    // `build` is a class method. An instance method cannot call it bare.
    assertEquals(sig("wrong_side"), null);
    assertEquals(sig("missing"), null);
  });

  it("does not sign a module's singleton method through extend or include", () => {
    const sig = fresh(
      "mixin.rb",
      [
        "module Walk",
        "  # @param a [Integer]",
        "  def self.helper(a, b); end",
        "end",
        "class Base",
        "  # @param a [Integer]",
        "  def self.create(a, b); end",
        "end",
        "class Kid < Base",
        "  extend Walk",
        "  include Walk",
        "  def run; helper(1, «bare»); end",
        "end",
        "Kid.helper(1, «extended»)",
        "Kid.new.helper(1, «included»)",
        "Walk.helper(1, «own»)",
        "Kid.create(1, «inherited»)",
        "",
      ].join("\n"),
    );
    assertEquals(sig("bare"), null);
    assertEquals(sig("extended"), null);
    assertEquals(sig("included"), null);
    assertEquals(sig("own"), "Walk.helper(a: Integer, b) @1");
    assertEquals(sig("inherited"), "Kid.create(a: Integer, b) @1");
  });

  it("ends at the closing paren and hands over to the enclosing call", () => {
    const sig = fresh(
      "closed.rb",
      [
        "class Foo",
        "  # @param a [Integer]",
        "  # @param b [String]",
        "  def go(a, b); end",
        "  # @param x [Integer]",
        "  # @param y [Integer]",
        "  def wrap(x, y); end",
        "end",
        "def tick args",
        "  f = Foo.new",
        "  f.go(1, 2«inside»)«after»",
        "  f.wrap(f.go(1, 2)«outer», 3)",
        "  f.wrap(1, f.go(1, 2)«outer_last»)",
        "  f.go(1, 2) do |i|",
        "    i«block»",
        "  end",
        "  Geometry.distance(a, b)«engine»",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(sig("inside"), "f.go(a: Integer, b: String) @1");
    assertEquals(sig("after"), null);
    assertEquals(sig("outer"), "f.wrap(x: Integer, y: Integer) @0");
    assertEquals(sig("outer_last"), "f.wrap(x: Integer, y: Integer) @1");
    assertEquals(sig("block"), null);
    assertEquals(sig("engine"), null);
  });

  it("picks the overload for the argument being typed", () => {
    const sig = fresh(
      "overload.rb",
      [
        "class Sprite",
        "  # @overload move(x, y)",
        "  #   @param x [Integer]",
        "  #   @param y [Integer]",
        "  # @overload move(point)",
        "  #   @param point [Hash]",
        "  def move(*args); end",
        "  # @overload at(x)",
        "  #   @param x [Integer]",
        "  # @overload at(x, y)",
        "  #   @param x [Integer]",
        "  #   @param y [Integer]",
        "  # @overload at(x, y, z)",
        "  #   @param x [Integer]",
        "  #   @param y [Integer]",
        "  #   @param z [Integer]",
        "  def at(*args); end",
        "  def run",
        "    move(1, «bare»)",
        "  end",
        "end",
        "def tick args",
        "  s = Sprite.new",
        "  s.move(1, «second»)",
        "  s.move(1«first»)",
        "  s.move(«empty»)",
        "  s.move(1, 2, «third»)",
        "  s.move(1, «before»2)",
        "  s.move(1«written», 2)",
        "  s.at(1, «two_left»)",
        "  s.at(1, 2, «one_left»)",
        "end",
        "",
      ].join("\n"),
    );
    const xy = "move(x: Integer, y: Integer)";
    assertEquals(sig("second"), `s.${xy} @1`);
    assertEquals(sig("bare"), `${xy} @1`);
    // Within the written arguments the count still decides.
    assertEquals(sig("first"), "s.move(point: Hash) @0");
    assertEquals(sig("before"), `s.${xy} @1`);
    assertEquals(sig("written"), `s.${xy} @0`);
    // No argument, a third argument, or two overloads with room: quiet.
    assertEquals(sig("empty"), null);
    assertEquals(sig("third"), null);
    assertEquals(sig("two_left"), null);
    assertEquals(
      sig("one_left"),
      "s.at(x: Integer, y: Integer, z: Integer) @2",
    );
  });
});

let marked = 0;

/** `help(source)` at the `«` in it, as `label @index`. */
const helpAt = (source: string): string | null => {
  const before = source.slice(0, source.indexOf("«")).split("\n");
  const uri = `file:///test/marked${marked++}.rb`;
  ctx.ws.indexFile(uri, source.replace("«", ""));
  const help: Sig = signatureHelp(ctx, uri, {
    line: before.length - 1,
    character: before.at(-1)!.length,
  });
  ctx.ws.removeFile(uri);
  return help ? `${help.signatures[0].label} @${help.activeParameter}` : null;
};

describe("signature help without parentheses", () => {
  const sig = (body: string) =>
    helpAt([
      "class Ship",
      "  # @param x [Integer]",
      "  # @param y [Integer]",
      "  def go(x, y = 1, speed: 2); end",
      "  # @return [Integer]",
      "  def size; end",
      "end",
      "# @param a [Integer]",
      "# @param b [Integer]",
      "def go(a, b); end",
      body,
    ].join("\n"));
  const ship = "s.go(x: Integer, y: Integer, speed: 2)";
  const top = "go(a: Integer, b: Integer)";
  const check = (expected: string | null, ...bodies: string[]) => {
    for (const body of bodies) assertEquals(sig(body), expected, body);
  };
  const S = "s = Ship.new\n";

  it("appears after the space that follows the method name", () => {
    check(
      `${ship} @0`,
      `${S}s.go «`,
      `${S}s&.go «`,
      `${S}x = s.go «`,
      `${S}puts s.go «`,
      `${S}s.go « if true`,
      `${S}s.go «# note`,
      `${S}s.go «\ngo(1, 2)`,
    );
    check(`${top} @0`, "go «", "if go «\nend", "def f\n  go «\nend\n");
  });

  it("follows a written argument, commas and keywords", () => {
    check(`${ship} @0`, `${S}s.go 1 «`, `${S}puts s.go 1 «`);
    check(
      `${ship} @1`,
      `${S}s.go 1,«`,
      `${S}s.go 1, «`,
      `${S}puts s.go 1, «`,
      `${S}s.go 1,\n  «\nputs 2`,
      `${S}s.go 1, # c\n  «`,
      "def f\n  s = Ship.new\n  s.go 1, «\nend\n",
    );
    check(
      `${ship} @2`,
      `${S}s.go speed: «`,
      `${S}s.go speed: 2 «`,
    );
    // Every keyword is taken and no positional may follow one.
    check(`${ship} @3`, `${S}s.go 1, speed: 2, «`);
    check(
      `${top} @1`,
      "go 1, «",
      "x = go 1, «",
      "[go 1, «]",
      "def f\n  go 1, «\nend\n",
    );
  });

  it("keeps the enclosing class when the comma swallows its `end`", () => {
    const body = (line: string) =>
      [
        "class A",
        "  # @param n [Integer]",
        "  def m(n, k); end",
        "  def f",
        `    ${line}`,
        "  end",
        "end",
        "",
      ].join("\n");
    check("m(n: Integer, k) @0", body("m «"));
    check("m(n: Integer, k) @1", body("m 1, «"));
    check("self.m(n: Integer, k) @1", body("self.m 1, «"));
  });

  it("stays quiet for a local, an operator and a finished line", () => {
    check(
      null,
      "total = 1\nx = total «",
      "def f(go)\n  x = go «\nend\n",
      `${S}a = s «`,
      "go - «",
      "go «- 2",
      "go = «",
      "go, «",
      "def go «",
      "def f(go, «)",
      `${S}s.size «`,
      `${S}s.go\n«`,
      `${S}s.go 1\n«`,
      `${S}s.go(1) «`,
      `${S}s.go 1, # c «`,
      `${S}# s.go «`,
      `${S}"s.go «"`,
    );
    // Touching the name, the cursor is still an argument of the outer call.
    check(null, `${S}puts s.go«`);
  });
});

describe("signature help for a half-typed keyword", () => {
  const sig = (body: string) =>
    helpAt([
      "class Ship",
      "  attr_reader :spare",
      "  # @param x [Integer]",
      "  # @param y [Integer]",
      "  def go(x, y = 1, speed: 2, spare_part: 3); end",
      "  # @param more [Integer]",
      "  def many(*more, last: 1); end",
      body,
    ].join("\n"));
  const go = "go(x: Integer, y: Integer, speed: 2, spare_part: 3)";
  const outside = (index: number, ...lines: string[]) => {
    for (const line of lines) {
      const body = `end\ns = Ship.new\n${line}`;
      assertEquals(sig(body), `s.${go} @${index}`, line);
    }
  };
  const inside = (index: number, ...lines: string[]) => {
    for (const line of lines) {
      const body = `  def run\n    ${line}\n  end\nend`;
      assertEquals(sig(body), `${go} @${index}`, line);
    }
  };

  it("skips an optional positional for a word starting a keyword", () => {
    outside(2, "s.go(1, spe«)", "s.go(1, s«pe)", "s.go(1, speed«)");
    outside(2, "s.go 1, spee«");
    outside(3, "s.go(1, spare_«)");
    inside(2, "go(1, spe«)");
    assertEquals(
      sig("end\nShip.new.many(1, la«)"),
      "Ship.new.many(*more: Integer, last: 1) @1",
    );
  });

  it("keeps the positional for a word that is something else", () => {
    outside(1, "s.go(1, other«)", "s.go(1, spe + 1«)", "s.go(1, spe «)");
    // A local, a method on `self`, a top-level def, and a required slot.
    outside(1, "spe = 2\ns.go(1, spe«)", "def spee; end\ns.go(1, spee«)");
    inside(1, "go(1, spare«)");
    inside(1, "speed = 4\n    go(1, speed«)");
    outside(0, "s.go(spe«)");
  });
});

describe("signature help for overloads told apart by keywords", () => {
  const sig = (line: string) =>
    helpAt([
      "class Sprite",
      "  # @overload move(x, y)",
      "  #   @param x [Integer]",
      "  #   @param y [Integer]",
      "  # @overload move(point:, speed:)",
      "  #   @param point [Hash]",
      "  #   @param speed [Integer]",
      "  def move(*args, **opts); end",
      "  # @overload turn(by:)",
      "  #   @param by [Integer]",
      "  # @overload turn(by:, ease:)",
      "  #   @param by [Integer]",
      "  #   @param ease [Symbol]",
      "  # @overload turn(to:, **rest)",
      "  #   @param to [Integer]",
      "  def turn(**opts); end",
      "end",
      "s = Sprite.new",
      line,
    ].join("\n"));
  const kw = "s.move(point: Hash, speed: Integer)";

  it("picks the overload that has the written keywords", () => {
    assertEquals(sig("s.move(point: p«)"), `${kw} @0`);
    assertEquals(sig("s.move(point: p, «)"), `${kw} @1`);
    assertEquals(sig("s.move(speed: 1«)"), `${kw} @1`);
    assertEquals(sig("s.move point: p, «"), `${kw} @1`);
    assertEquals(sig("s.move speed: «"), `${kw} @1`);
    assertEquals(
      sig("s.turn(ease: :in«)"),
      "s.turn(by: Integer, ease: Symbol) @1",
    );
    // `**` takes a name none declares beside the written one.
    assertEquals(
      sig("s.turn(to: 1, far: 2«)"),
      "s.turn(to: Integer, **rest) @1",
    );
  });

  it("picks the overload a half-typed keyword starts", () => {
    assertEquals(sig("s.move(spe«)"), `${kw} @1`);
    assertEquals(sig("s.move(point: p, spe«)"), `${kw} @1`);
    assertEquals(sig("s.move spe«"), `${kw} @1`);
    // A local is a positional argument.
    assertEquals(
      sig("spe = 1\ns.move(1, spe«)"),
      "s.move(x: Integer, y: Integer) @1",
    );
  });

  it("falls back to the count when the keywords do not settle it", () => {
    // Both `by:` overloads hold one argument; only one fits it.
    assertEquals(sig("s.turn(by: 1«)"), "s.turn(by: Integer) @0");
    assertEquals(
      sig("s.turn(by: 1, «)"),
      "s.turn(by: Integer, ease: Symbol) @1",
    );
    assertEquals(sig("s.move(nope: 1, «)"), null);
  });

  it("leaves out a keyword overload for a positional argument", () => {
    const xy = "s.move(x: Integer, y: Integer)";
    assertEquals(sig("s.move(1«)"), `${xy} @0`);
    assertEquals(sig("s.move(1, «)"), `${xy} @1`);
    assertEquals(sig("s.move 1, 2«"), `${xy} @1`);
    // Ruby makes the pair a hash for `y`.
    assertEquals(sig("s.move(1, point: p«)"), `${xy} @1`);
    assertEquals(sig("s.move(1, 2, 3«)"), null);
  });
});

/** Signature help at the `‸` in one of `files`: `label @index`, and the doc. */
const helpIn = (
  files: Record<string, string>,
): { sig: string | null; doc: string | undefined } => {
  const ws = new Workspace(ruby);
  const resolver = new Resolver(ws);
  const local: Ctx = {
    ws,
    resolver,
    yard: new YardRenderer(resolver),
    engine: ctx.engine,
  };
  let at: { uri: string; before: string[] } | undefined;
  for (const [name, text] of Object.entries(files)) {
    const uri = `file:///test/${name}`;
    const cursor = text.indexOf("‸");
    if (cursor >= 0) at = { uri, before: text.slice(0, cursor).split("\n") };
    ws.indexFile(uri, text.replace("‸", ""));
  }
  const help: Sig = signatureHelp(local, at!.uri, {
    line: at!.before.length - 1,
    character: at!.before.at(-1)!.length,
  });
  return {
    sig: help ? `${help.signatures[0].label} @${help.activeParameter}` : null,
    doc: help?.signatures[0].documentation?.value,
  };
};

describe("signature help for methods with no tags", () => {
  const SHIP = `class Hull
  # Patches a hole.
  def patch(hole, with: :tape); end
end
class Ship < Hull
  # Moves the ship.
  def move(x, y = 0, speed: 1); end
  def plain(a, b); end
  def all(a, (b, c), *rest, key:, **opts, &blk); end
  def pass(a, ...); end
  def lines(
    a,
    b = [
      1
    ]
  ); end
  def reset; end
  # Builds one.
  def self.build(name, size = 1); end
  def self.make
    MAKE
  end
  def run
    RUN
  end
end
# Draws them.
def draw_all(list, scale = 1); end
def tick args
  s = Ship.new
  TICK
end
`;
  const at = (place: "MAKE" | "RUN" | "TICK", line: string) =>
    helpIn({
      "ship.rb": SHIP.replace(place, line).replace(/MAKE|RUN|TICK/g, "nil"),
    });

  it("shows the parameters as written, with the comment", () => {
    for (
      const [place, line, sig, doc] of [
        ["RUN", "move(‸)", "move(x, y = 0, speed: 1) @0", "Moves the ship."],
        ["RUN", "self.move(1, ‸)", "self.move(x, y = 0, speed: 1) @1", "Moves"],
        ["TICK", "s.move(1, sp‸)", "s.move(x, y = 0, speed: 1) @2", "Moves"],
        ["TICK", "s.move 1, ‸", "s.move(x, y = 0, speed: 1) @1", "Moves"],
        ["TICK", "s.move ‸", "s.move(x, y = 0, speed: 1) @0", "Moves"],
        ["TICK", "s.patch(1, ‸)", "s.patch(hole, with: :tape) @1", "Patches"],
        ["TICK", "Ship.build(‸)", "Ship.build(name, size = 1) @0", "Builds"],
        ["MAKE", "build(1, ‸)", "build(name, size = 1) @1", "Builds one."],
        ["TICK", "draw_all(1, ‸)", "draw_all(list, scale = 1) @1", "Draws"],
        ["RUN", "draw_all(‸)", "draw_all(list, scale = 1) @0", "Draws them."],
        ["TICK", "s.plain(‸)", "s.plain(a, b) @0", undefined],
        ["TICK", "s.reset(‸)", "s.reset() @0", undefined],
      ] as const
    ) {
      const got = at(place, line);
      assertEquals(got.sig, sig, line);
      if (doc) assert(got.doc?.includes(doc), `${line}: ${got.doc}`);
      else assertEquals(got.doc, undefined, line);
    }
  });

  it("leaves no written parameter out", () => {
    const all = "s.all(a, (b, c), *rest, key:, **opts, &blk)";
    assertEquals(at("TICK", "s.all(1, ‸)").sig, `${all} @1`);
    assertEquals(at("TICK", "s.all(1, 2, 3, 4‸)").sig, `${all} @2`);
    assertEquals(at("TICK", "s.all(1, 2, key: ‸)").sig, `${all} @3`);
    assertEquals(at("TICK", "s.all(1, 2, &b‸)").sig, `${all} @5`);
    assertEquals(at("TICK", "s.pass(1, 2, 3‸)").sig, "s.pass(a, ...) @1");
    // One line, however it is written.
    assertEquals(at("TICK", "s.lines(‸)").sig, "s.lines(a, b = [ 1 ]) @0");
  });

  it("stays quiet where the method is not certain", () => {
    for (
      const [place, line] of [
        ["TICK", "nope.move(‸)"],
        ["TICK", "args.state.ship.move(‸)"],
        ["TICK", "move(‸)"],
        ["TICK", "s.missing(‸)"],
        ["TICK", "s.build(‸)"],
        ["TICK", "Ship.move(‸)"],
        ["RUN", "build(‸)"],
        ["TICK", "s.reset ‸"],
        ["TICK", "s.move(1)‸"],
      ] as const
    ) assertEquals(at(place, line).sig, null, line);
  });

  it("stays quiet when a union's classes each have their own", () => {
    const src = (other: string) =>
      `class A
  def go(a); end
end
class B
  ${other}
end
# @param t [A, B]
def tick t
  t.go(‸)
end
`;
    assertEquals(helpIn({ "u.rb": src("def go(b); end") }).sig, null);
    assertEquals(helpIn({ "u.rb": src("def stop; end") }).sig, "t.go(a) @0");
  });

  it("stays quiet when files disagree, and agrees when they do", () => {
    const call = "class Foo\n  def run\n    go(‸)\n  end\nend\n";
    const def = (params: string) =>
      `class Foo\n  def go(${params}); end\nend\n`;
    const three = (a: string, b: string) =>
      helpIn({ "a.rb": def(a), "b.rb": def(b), "c.rb": call }).sig;
    assertEquals(three("x", "x, y"), null);
    assertEquals(three("x, y", "x, y"), "go(x, y) @0");
    // Two top-level copies: which one loads last is not known.
    const top = (params: string) => `def go(${params}); end\n`;
    assertEquals(
      helpIn({ "a.rb": top("x"), "b.rb": top("y"), "c.rb": "go(‸)\n" }).sig,
      null,
    );
    // In one file the later def replaces the earlier.
    assertEquals(
      helpIn({ "a.rb": def("x") + def("x, y"), "c.rb": call }).sig,
      "go(x, y) @0",
    );
  });
});

describe("signature help on `new`", () => {
  const GAME = `module Named
  def initialize(from_named); end
end
class Entity
  # Places it.
  # @param x [Numeric] left edge
  # @return [void]
  def initialize(x, y = 0); end
end
class Player < Entity; end
class Boss < Entity
  # Wakes the boss.
  def initialize(name, hp: 10); end
  def self.spawn
    SPAWN
  end
  def clone_it
    CLONE
  end
end
class Tagged
  include Named
end
class Pool
  def initialize(size); end
  # Reuses one.
  def self.new(kind); end
end
class Empty; end
class Odd < Unknown::Thing; end
Point = Struct.new(:x, :y)
Alias = Boss
HERO = Boss.new("a")
module Tools
  def initialize(never); end
end
def new(top_level); end
def tick args
  TICK
end
`;
  const at = (place: "SPAWN" | "CLONE" | "TICK", line: string) =>
    helpIn({
      "game.rb": GAME.replace(place, line).replace(/SPAWN|CLONE|TICK/g, "nil"),
    });

  it("shows the parameters and comment of `initialize`", () => {
    for (
      const [place, line, sig, doc] of [
        ["TICK", "Boss.new(‸)", "Boss.new(name, hp: 10) @0", "Wakes the boss."],
        [
          "TICK",
          "b = Boss.new(1, hp: ‸)",
          "Boss.new(name, hp: 10) @1",
          "Wakes",
        ],
        ["TICK", "Boss.new ‸", "Boss.new(name, hp: 10) @0", "Wakes"],
        ["TICK", "(Boss).new(‸)", "(Boss).new(name, hp: 10) @0", "Wakes"],
        ["TICK", "::Boss.new(‸)", "::Boss.new(name, hp: 10) @0", "Wakes"],
        ["TICK", "Alias.new(‸)", "Alias.new(name, hp: 10) @0", "Wakes"],
        // Its `@return` is not what `new` returns.
        ["TICK", "Entity.new(‸)", "Entity.new(x: Numeric, y = 0) @0", "Places"],
        // Inherited, from a class and from a module.
        ["TICK", "Player.new(1, ‸)", "Player.new(x: Numeric, y = 0) @1", "Pla"],
        ["TICK", "Tagged.new(‸)", "Tagged.new(from_named) @0", undefined],
        ["SPAWN", "new(‸)", "new(name, hp: 10) @0", "Wakes"],
        ["SPAWN", "self.new(‸)", "self.new(name, hp: 10) @0", "Wakes"],
        // The class's own `new` runs first.
        ["TICK", "Pool.new(‸)", "Pool.new(kind) @0", "Reuses one."],
      ] as const
    ) {
      const got = at(place, line);
      assertEquals(got.sig, sig, line);
      if (doc) assert(got.doc?.includes(doc), `${line}: ${got.doc}`);
      else assertEquals(got.doc, undefined, line);
    }
  });

  it("stays quiet without a class or an `initialize` in the project", () => {
    for (
      const line of [
        "Empty.new(‸)",
        "Odd.new(‸)",
        "Point.new(‸)",
        "Tools.new(‸)",
        "HERO.new(‸)",
        "Nope.new(‸)",
        "Struct.new(‸)",
        "Array.new(‸)",
        "thing.new(‸)",
        "Boss.new(1)‸",
      ]
    ) assertEquals(at("TICK", line).sig, null, line);
    // On an instance, `self.new` is not the class's.
    assertEquals(at("CLONE", "self.new(‸)").sig, "self.new(top_level) @0");
  });
});

describe("signature help before an argument not written yet", () => {
  const FILE = (line: string, after: string) =>
    `class Player
  def two(a, b, c = 1); end
end
class Game
  def own(x, y); end
  def tick
    pl = Player.new
${line}${after}  end
end
`;
  const PLACES = ["\n", "\n\n", "\n    x = 1\n"];
  const sig = (line: string, after: string) =>
    helpIn({ "main.rb": FILE(line, after) }).sig;

  it("reads the tree by position below a line the repair lengthened", () => {
    for (
      const above of [
        'class Thing\n  def id = raise "no"\n  def name = raise "no"\nend\n',
        "def boom = raise ArgumentError\n",
        "def open\n  own(1,\nend\n",
        "def open\n  x = [1, 2\nend\n",
      ]
    ) {
      for (
        const [line, want] of [
          ["    pl.two ‸", "pl.two(a, b, c = 1) @0"],
          ["    pl.two 1 ‸", "pl.two(a, b, c = 1) @0"],
          ["    pl.two 1, ‸", "pl.two(a, b, c = 1) @1"],
        ]
      ) {
        const got = helpIn({ "main.rb": above + FILE(line, "\n    x = 1\n") });
        assertEquals(got.sig, want, above + line);
      }
    }
  });

  it("signs a call ending in a comma or `(`, wherever it is in the body", () => {
    const two = "pl.two(a, b, c = 1)";
    for (
      const [line, want] of [
        ["    pl.two 1,‸", `${two} @1`],
        ["    pl.two 1, ‸", `${two} @1`],
        ["    pl.two 1,\n      ‸", `${two} @1`],
        ["    pl.two 1,\n      2,‸", `${two} @2`],
        ["    x = pl.two 1,‸", `${two} @1`],
        ["    return pl.two 1,‸", `${two} @1`],
        ["    own 1,‸", "own(x, y) @1"],
        ["    pl.two(1,‸", `${two} @1`],
        ["    pl.two(1,\n      ‸", `${two} @1`],
        ["    pl.two(\n      ‸", `${two} @0`],
        ["    pl.two(\n      1,\n      ‸", `${two} @1`],
        ["    own(1,‸", "own(x, y) @1"],
        ["    own(1,\n      ‸", "own(x, y) @1"],
      ]
    ) {
      for (const after of PLACES) {
        assertEquals(sig(line, after), want, JSON.stringify(line + after));
      }
    }
  });
});

describe("signature help parsing", () => {
  const FILE = (line: string) =>
    `class Player
  def two(a, b); end
  def kw(a, speed: 1); end
end
def tick args
  pl = Player.new
${line}
  x = 1
end
`;
  /** How many parses one request makes. */
  const parses = (marked: string): [number, boolean] => {
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const yard = new YardRenderer(resolver);
    const uri = "file:///test/parses.rb";
    const before = marked.slice(0, marked.indexOf("‸")).split("\n");
    ws.indexFile(uri, marked.replace("‸", ""));
    const parse = spy(Parser.prototype, "parse");
    try {
      const help = signatureHelp(
        { ws, resolver, yard, engine: ctx.engine },
        uri,
        { line: before.length - 1, character: before.at(-1)!.length },
      );
      return [parse.calls.length, help !== null];
    } finally {
      parse.restore();
    }
  };

  it("parses nothing when the workspace tree holds the text as typed", () => {
    for (
      const line of [
        "  pl.two ‸",
        "  pl.two 1 ‸",
        "  pl.two 1, ‸",
        "  pl.two(1, ‸)",
        "  pl.kw 1, speed: ‸",
      ]
    ) assertEquals(parses(FILE(line)), [0, true], line);
  });

  it("does not wait when parsing the text again takes too long", () => {
    // One unclosed row of a data table: a plain parse takes seconds.
    const rows = Array.from(
      { length: 12_000 },
      (_, i) => `  { id: ${i}, x: 1, y: 2 },`,
    );
    rows[10] = "  { id: 10, x: 1, ";
    const line = 's = "#{two(1,';
    const ws = new Workspace(ruby);
    const resolver = new Resolver(ws);
    const yard = new YardRenderer(resolver);
    const uri = "file:///test/slow.rb";
    ws.indexFile(
      uri,
      `def two(a, b); end\ndef f\n${line}\nend\nE = [\n${rows.join("\n")}\n]\n`,
    );
    // CPU time, so that a busy computer does not fail the test.
    const start = process.cpuUsage();
    const help = signatureHelp(
      { ws, resolver, yard, engine: ctx.engine },
      uri,
      { line: 2, character: line.length },
    );
    const used = process.cpuUsage(start);
    const took = (used.user + used.system) / 1000;
    // Either the repaired tree answers at once, or there is no answer: never
    // a wait for the plain parse.
    const label = (help as { signatures: { label: string }[] } | null)
      ?.signatures[0].label;
    assert(help === null || label === "two(a, b)", String(label));
    assert(took < 2500, `${took} ms`);
    // The parser goes on working.
    ws.indexFile(uri, "def two(a, b); end\ntwo 1, 2\n");
    assertEquals(ws.fileTree(uri)!.rootNode.hasError, false);
  });

  it("parses once when what was typed is blanked", () => {
    assertEquals(parses("def two(a, b); end\ndef f\n  two 1,‸\nend\n"), [
      1,
      true,
    ]);
  });
});

describe("signature help past the last parameter", () => {
  const active = (params: string, args: string) =>
    helpIn({ "main.rb": `def go(${params}); end\ngo(${args}‸)\n` }).sig
      ?.split(" @")[1];

  it("highlights nothing", () => {
    for (
      const [params, args, want] of [
        ["a, b", "1, ", "1"],
        ["a, b", "1, 2, ", "2"],
        ["a, b = 1", "1, 2, 3", "2"],
        ["a, &blk", "1, ", "2"],
        ["a, k: 1", "1, k: 2, ", "2"],
        ["a, *rest", "1, 2, 3, ", "1"],
        ["a, ...", "1, 2, 3, ", "1"],
      ]
    ) assertEquals(active(params, args), want, `(${params}) ${args}`);
  });
});

describe("signature help shows the call being typed", () => {
  const SRC = (body: string) =>
    `class Player
  def m(a, b, c = 1); end
  def kw(a, speed: 1, mode: 2); end
end
def take(n, k = 1); end
def tick args
  pl = Player.new
  top = 1
${body}
end
`;
  const sig = (body: string) => helpIn({ "main.rb": SRC(body) }).sig;

  it("does not sign a paren-less call from inside its do block", () => {
    for (
      const body of [
        "  pl.m 1, 2 do |q|\n    top ‸\n  end",
        "  pl.m 1, 2 do |q|\n    ‸\n  end",
        "  pl.m 1, 2 do |q‸|\n  end",
        "  pl.m 1, 2 do ‸\n  end",
      ]
    ) assertEquals(sig(body), null, body);
    assertEquals(
      sig("  pl.m 1, 2 do |q|\n    take ‸\n  end"),
      "take(n, k = 1) @0",
    );
    // The block of an argument leaves the outer parentheses signed.
    assertEquals(
      sig("  take(pl.m 1 do\n    ‸\n  end)"),
      "take(n, k = 1) @0",
    );
  });

  it("reads `:mode =>` with no value as that keyword", () => {
    const want = "pl.kw(a, speed: 1, mode: 2) @2";
    for (
      const line of [
        "  pl.kw(1, :mode => ‸)",
        "  pl.kw 1, :mode => ‸",
        "  pl.kw(1, :mode =>‸",
      ]
    ) assertEquals(sig(line), want, line);
  });

  it("is not taken over by a `(` left open on an earlier line", () => {
    for (const open of ["take(top", "take(top,", "take("]) {
      for (const after of ["", "\n", "\n  x = 1"]) {
        const body = `  y = ${open}\n  pl.m 1, ‸${after}`;
        assertEquals(sig(body), "pl.m(a, b, c = 1) @1", body);
      }
    }
  });
});

describe("signature help for writers, index calls and open strings", () => {
  const SRC = (body: string) =>
    `class Player
  attr_accessor :hp
  def [](i); end
  def []=(i, v); end
  def m(a, b); end
end
def take(n); end
def tick args
  pl = Player.new
  i = 1
${body}
end
`;
  const sig = (body: string) => helpIn({ "main.rb": SRC(body) }).sig;

  it("signs them", () => {
    for (
      const [line, want] of [
        ["pl.hp = ‸", "pl.hp=(hp) @0"],
        ["pl.hp=‸", "pl.hp=(hp) @0"],
        ["pl.hp=(‸)", "pl.hp=(hp) @0"],
        ["pl.hp = 1 + ‸", "pl.hp=(hp) @0"],
        ["pl[‸]", "pl.[](i) @0"],
        ["pl[‸", "pl.[](i) @0"],
        ["pl[i ‸]", "pl.[](i) @0"],
        ["pl[1] = ‸", "pl.[]=(i, v) @1"],
        ["pl.[](‸)", "pl.[](i) @0"],
        ["take(pl[‸])", "pl.[](i) @0"],
        ["pl[take(‸)]", "take(n) @0"],
        ["pl.hp = take ‸", "take(n) @0"],
        ['s = "#{pl.m(1,‸', "pl.m(a, b) @1"],
        ['s = "#{pl.m(‸', "pl.m(a, b) @0"],
        ['s = "#{pl.m(1‸', "pl.m(a, b) @0"],
        ['s = "a #{1} #{pl.m 1, ‸', "pl.m(a, b) @1"],
      ]
    ) assertEquals(sig(`  ${line}`), want, line);
  });

  it("stays quiet where there is no such call", () => {
    for (
      const line of [
        "pl.hp == ‸",
        "pl.hp += ‸",
        "x = ‸",
        "x = [‸]",
        "take [‸]",
        "# pl[‸",
        's = "pl[‸"',
        "a = [1]\n  a[‸]",
      ]
    ) assertEquals(sig(`  ${line}`)?.startsWith("pl.") ?? false, false, line);
  });
});

describe("signature help on a project's own `Geometry`", () => {
  const sig = (src: string) => helpIn({ "main.rb": src }).sig;

  it("signs the module Ruby calls, not the engine's by name", () => {
    const nested = (body: string) =>
      `module Game\n  module Geometry\n${body}  end\n  def self.go\n    Geometry.distance(‸)\n  end\nend\n`;
    assertEquals(
      sig(nested("    def self.distance(a, b, c); end\n")),
      "Geometry.distance(a, b, c) @0",
    );
    // Ruby raises there.
    assertEquals(sig(nested("")), null);
  });

  it("signs the project's def that replaces the engine's", () => {
    for (
      const def of [
        "module Geometry\n  def self.distance(a, b, c); end\nend\n",
        "module Geometry\n  def distance(a, b, c); end\nend\n",
        "def Geometry.distance(a, b, c); end\n",
        "module Geometry\n  class << self\n    def distance(a, b, c); end\n  end\nend\n",
      ]
    ) {
      assertEquals(
        sig(`${def}Geometry.distance(1, ‸)\n`),
        "Geometry.distance(a, b, c) @1",
        def,
      );
    }
  });
});

describe("typed signature labels", () => {
  it("keeps the `*`, `**` and `&` of each parameter", () => {
    const src = `# @param a [Integer]
# @param b [Integer]
# @param rest [String]
# @param speed [Float]
# @param mode [Symbol]
# @param opts [Hash]
# @param blk [Proc]
def go(a, b = 2, *rest, speed:, mode: :x, **opts, &blk); end
go(‸)
`;
    assertEquals(
      helpIn({ "main.rb": src }).sig,
      "go(a: Integer, b: Integer, *rest: String, speed: Float, " +
        "mode: Symbol, **opts: Hash, &blk: Proc) @0",
    );
  });
});
