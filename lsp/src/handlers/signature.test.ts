import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { Ruby } from "../ruby.ts";
import { Workspace } from "../workspace.ts";
import { Resolver } from "../resolve.ts";
import { YardRenderer } from "../yard.ts";
import { EngineIndex } from "../engine.ts";
import type { Ctx } from "./ctx.ts";
import { signatureHelp } from "./signature.ts";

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

  it("clamps the active parameter to the last one", () => {
    // Four arguments against a three-param signature drives the raw active
    // index to 4; without the clamp activeParameter would exceed the last
    // parameter (index 2).
    const line = FIXTURE.split("\n")[overArgLine];
    const sig: Sig = signatureHelp(ctx, URI, {
      line: overArgLine,
      character: line.length, // past every argument
    });
    assertEquals(sig.signatures[0].parameters.length, 3);
    assertEquals(sig.activeParameter, 2);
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

  it("signs super with the enclosing method", () => {
    const src = [
      "def f(a, b)",
      "  super(a, b)",
      "end",
      "# @param [Integer] a",
      "# @param [String] b",
      "# @return [Unit]",
      "def g(a, b)",
      "  super(a, b)",
      "end",
      "",
    ].join("\n");
    const uri = "file:///test/super.rb";
    ctx.ws.indexFile(uri, src);
    const bareLine = src.split("\n").findIndex((l) => l.includes("super"));
    const bare: Sig = signatureHelp(ctx, uri, {
      line: bareLine,
      character: src.split("\n")[bareLine].indexOf("(a") + 1,
    });
    assert(bare);
    assertEquals(bare.signatures[0].label, "super(a, b)");
    const typedLine = src.split("\n").findIndex((l, i) =>
      i > bareLine && l.includes("super")
    );
    const typed: Sig = signatureHelp(ctx, uri, {
      line: typedLine,
      character: src.split("\n")[typedLine].indexOf("(a") + 1,
    });
    assert(typed);
    assertEquals(
      typed.signatures[0].label,
      "super(a: Integer, b: String) → Unit",
    );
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
