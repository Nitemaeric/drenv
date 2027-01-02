import { afterAll, beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertFalse } from "@std/assert";
import { join, toFileUrl } from "@std/path";

import { writeLock } from "../../utils/lockfile.ts";
import { Ruby } from "./ruby.ts";
import { Resolver } from "./resolve.ts";
import {
  canonicalUri,
  detectProjectDirs,
  detectWorkspaceEngine,
  rootAliases,
  vendorSkips,
  Workspace,
  workspaceUri,
} from "./workspace.ts";

let ruby: Ruby;
beforeAll(async () => {
  ruby = await Ruby.init();
});

const uri = "file:///workspace/a.rb";

describe("Workspace.indexFile", () => {
  it("indexes class/module/method defs with kind and container", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Game",
        "  class Player",
        "    def move",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );

    const mod = ws.defs.get("Game")!;
    assertEquals(mod.length, 1);
    assertEquals(mod[0].kind, "module");
    assertEquals(mod[0].container, undefined);

    const cls = ws.defs.get("Player")!;
    assertEquals(cls[0].kind, "class");
    assertEquals(cls[0].container, "Game");

    const method = ws.defs.get("move")!;
    assertEquals(method[0].kind, "method");
    assertEquals(method[0].container, "Game::Player");
    // Range points at the name token, not the whole def.
    assertEquals(method[0].range.start.line, 2);
    assertEquals(method[0].uri, uri);
  });

  it("captures a class superclass as written", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class Player < Scene\nend\n");
    assertEquals(ws.defs.get("Player")![0].superclass, "Scene");

    ws.indexFile(uri, "class Loner\nend\n");
    assertEquals(ws.defs.get("Loner")![0].superclass, undefined);
  });

  it("unwraps a parenthesized superclass", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class PBar",
        "end",
        "module PGame",
        "  class PBar",
        "  end",
        "end",
        "class PFoo < (PBar)",
        "end",
        "class PNest < (PGame::PBar)",
        "end",
        "class PSpace < ( PBar )",
        "end",
        "class PTwice < ((PBar))",
        "end",
        "class PPath < (PGame)::PBar",
        "end",
        "class PCall < (PGame)::(PBar)",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("PFoo")![0].superclass, "PBar");
    assertEquals(ws.defs.get("PNest")![0].superclass, "PGame::PBar");
    assertEquals(ws.defs.get("PSpace")![0].superclass, "PBar");
    assertEquals(ws.defs.get("PTwice")![0].superclass, "PBar");
    assertEquals(ws.defs.get("PPath")![0].superclass, "PGame::PBar");
    assertEquals(ws.defs.get("PCall")![0].superclass, undefined);
  });

  it("joins a superclass constant written before a spaced ::", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class PBar",
        "  class Baz",
        "  end",
        "end",
        "class PSpace < (PBar) ::Baz",
        "end",
        "class PDbl < ((PBar)) ::Baz",
        "end",
        "class PSemi < (PBar); ::Baz",
        "end",
        "class PLine < (PBar)",
        "  ::Baz",
        "end",
        "class PTight < (PBar)::Baz",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("PSpace")![0].superclass, "PBar::Baz");
    assertEquals(ws.defs.get("PDbl")![0].superclass, "PBar::Baz");
    assertEquals(ws.defs.get("PSemi")![0].superclass, "PBar");
    assertEquals(ws.defs.get("PLine")![0].superclass, "PBar");
    assertEquals(ws.defs.get("PTight")![0].superclass, "PBar::Baz");
  });

  it("keeps a nested path on the left of a spaced superclass ::", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Foo",
        "  class Bar",
        "    class Baz",
        "    end",
        "  end",
        "end",
        "class PNest < (Foo::Bar) ::Baz",
        "end",
        "class PDbl < ((Foo::Bar)) ::Baz",
        "end",
        "class PTight < (Foo::Bar)::Baz",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("PNest")![0].superclass, "Foo::Bar::Baz");
    assertEquals(ws.defs.get("PDbl")![0].superclass, "Foo::Bar::Baz");
    assertEquals(ws.defs.get("PTight")![0].superclass, "Foo::Bar::Baz");
  });

  it("defines methods for attr_reader/writer/accessor symbols with docs", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Player",
        "  # the coordinates",
        "  attr_accessor :x, :y",
        "  attr_reader :z",
        "end",
        "",
      ].join("\n"),
    );

    for (const name of ["x", "y", "z"]) {
      const def = ws.defs.get(name)!;
      assertEquals(def[0].kind, "method");
      assertEquals(def[0].container, "Player");
    }
    assertEquals(ws.defs.get("x")![0].doc, "the coordinates");
    assertEquals(ws.defs.get("y")![0].doc, "the coordinates");
    // A different statement above z, no comment.
    assertEquals(ws.defs.get("z")![0].doc, undefined);
  });

  it("walks contiguous comment lines above a def into its doc", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "# First line.",
        "# Second line.",
        "class Player",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("Player")![0].doc, "First line.\nSecond line.");
  });

  it("re-indexing a uri replaces that file's defs and bumps generation", () => {
    const ws = new Workspace(ruby);
    const g0 = ws.generation;
    ws.indexFile(uri, "class Old\nend\n");
    assert(ws.generation > g0);
    assert(ws.defs.has("Old"));

    const g1 = ws.generation;
    ws.indexFile(uri, "class New\nend\n");
    assert(ws.generation > g1);
    assertFalse(ws.defs.has("Old"));
    assert(ws.defs.has("New"));
  });

  it("keeps defs from other files when one file is re-indexed", () => {
    const ws = new Workspace(ruby);
    const other = "file:///workspace/b.rb";
    ws.indexFile(uri, "class A\nend\n");
    ws.indexFile(other, "class B\nend\n");
    ws.indexFile(uri, "class A2\nend\n");
    assert(ws.defs.has("A2"));
    assert(ws.defs.has("B"));
    assertFalse(ws.defs.has("A"));
  });

  it("exposes fileText/fileTree/fileUris for indexed files", () => {
    const ws = new Workspace(ruby);
    const text = "class A\nend\n";
    ws.indexFile(uri, text);
    assertEquals(ws.fileText(uri), text);
    assertEquals(ws.fileTree(uri)?.rootNode.type, "program");
    assertEquals([...ws.fileUris()], [uri]);
    assertEquals(ws.fileText("file:///nope.rb"), undefined);
    assertEquals(ws.fileTree("file:///nope.rb"), undefined);
  });
});

describe("Workspace.indexFile with a dangling dot", () => {
  const shape = (ws: Workspace): string[] =>
    [...ws.defs.entries()].flatMap(([name, defs]) =>
      defs.map((d) =>
        `${d.kind} ${d.container ? `${d.container}::` : ""}${name}${
          d.singleton ? " (singleton)" : ""
        }`
      )
    ).sort();

  // Indexed with `recv.` as the last statement of `run`, and with a complete
  // call there. The def index must be the same.
  const sameIndex = (lines: string[]) => {
    const dangling = new Workspace(ruby);
    dangling.indexFile(uri, lines.join("\n").replace("@@", "k."));
    const complete = new Workspace(ruby);
    complete.indexFile(uri, lines.join("\n").replace("@@", "k.go"));
    assertEquals(shape(dangling), shape(complete));
    return dangling;
  };

  it("keeps a flat class", () => {
    const ws = sameIndex([
      "class Kid",
      "  def a; end",
      "  def run",
      "    @@",
      "  end",
      "end",
      "",
    ]);
    assertEquals(shape(ws), ["class Kid", "method Kid::a", "method Kid::run"]);
  });

  it("keeps nested modules and classes, and the defs after them", () => {
    const ws = sameIndex([
      "module Game",
      "  module UI",
      "    class Hud",
      "      def run",
      "        @@",
      "      end",
      "      def draw; end",
      "    end",
      "    def self.make; end",
      "  end",
      "end",
      "class Player",
      "  def top; end",
      "end",
      "",
    ]);
    assertEquals(shape(ws), [
      "class Game::UI::Hud",
      "class Player",
      "method Game::UI::Hud::draw",
      "method Game::UI::Hud::run",
      "method Game::UI::make (singleton)",
      "method Player::top",
      "module Game",
      "module Game::UI",
    ]);
  });

  it("keeps a compact `class A::B` and its superclass", () => {
    const ws = sameIndex([
      "class Game::Enemy < Game::Player",
      "  def run",
      "    @@",
      "  end",
      "end",
      "",
    ]);
    const enemy = ws.defs.get("Enemy")![0];
    assertEquals(enemy.container, "Game");
    assertEquals(enemy.kind, "class");
    assertEquals(enemy.superclass, "Game::Player");
    assertEquals(ws.defs.get("run")![0].container, "Game::Enemy");
  });

  it("keeps `class << self` methods as singletons", () => {
    const ws = sameIndex([
      "class Factory",
      "  class << self",
      "    def run",
      "      @@",
      "    end",
      "    def build; end",
      "  end",
      "  def piece; end",
      "end",
      "",
    ]);
    assertEquals(shape(ws), [
      "class Factory",
      "method Factory::build (singleton)",
      "method Factory::piece",
      "method Factory::run (singleton)",
    ]);
  });

  it("keeps the class when the dot is in the class body before a def", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class Kid\n  Kid.\n  def run\n  end\nend\n");
    assertEquals(shape(ws), ["class Kid", "method Kid::run"]);
  });

  it("reports what it blanked, at the token, and leaves the text alone", () => {
    const ws = new Workspace(ruby);
    const text = "class Kid\n  def run\n    k&.\n  end\nend\n";
    ws.indexFile(uri, text);
    assertEquals(ws.fileText(uri), text);
    assertEquals(ws.fileTree(uri)!.rootNode.hasError, false);
    assertEquals(ws.fileRepairs(uri), [{
      kind: "blank",
      token: "&.",
      start: { line: 2, character: 5 },
      end: { line: 2, character: 7 },
    }]);
    ws.indexFile(uri, "class Kid\n  def run\n    k.go\n  end\nend\n");
    assertEquals(ws.fileRepairs(uri), []);
  });

  it("files methods under their class while a bracket or block is open", () => {
    const ws = new Workspace(ruby);
    const text =
      "module Game\r\n  class Kid\r\n    def run\r\n      if ready\r\n        pl.hit(\r\n    end\r\n    def after; end\r\n  end\r\nend\r\n";
    ws.indexFile(uri, text);
    // The text is the user's; only the tree has the closers.
    assertEquals(ws.fileText(uri), text);
    assertEquals(ws.fileTree(uri)!.rootNode.hasError, false);
    assertEquals(ws.fileRepairs(uri), [{
      kind: "insert",
      token: ") end",
      start: { line: 4, character: 8 },
      end: { line: 4, character: 15 },
    }]);
    assertEquals(ws.defs.get("Kid")![0].container, "Game");
    assertEquals(
      ["run", "after"].map((name) => ws.defs.get(name)![0].container),
      ["Game::Kid", "Game::Kid"],
    );
    assertEquals(ws.defs.get("after")![0].range, {
      start: { line: 6, character: 8 },
      end: { line: 6, character: 13 },
    });
    ws.indexFile(uri, text.replace("pl.hit(", "pl.hit(1)\r\n      end"));
    assertEquals(ws.fileRepairs(uri), []);
  });
});

describe("Workspace.indexFile singleton methods", () => {
  it("indexes `def self.x` as a singleton method, skipping non-self receivers", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class UI",
        "  # Builds the UI.",
        "  def self.build",
        "  end",
        "  def render",
        "  end",
        "  def OtherConst.helper",
        "  end",
        "end",
        "",
      ].join("\n"),
    );

    const build = ws.defs.get("build")!;
    assertEquals(build.length, 1);
    assertEquals(build[0].kind, "method");
    assertEquals(build[0].singleton, true);
    assertEquals(build[0].container, "UI");
    assertEquals(build[0].doc, "Builds the UI.");
    // Range points at the name token.
    assertEquals(build[0].range.start.line, 2);

    // Instance methods carry no singleton flag.
    assertEquals(ws.defs.get("render")![0].singleton, undefined);
    // A non-`self` receiver isn't provably this namespace — skipped entirely.
    assertEquals(ws.defs.get("helper"), undefined);
  });

  it("indexes `def ((self)).name` as a class method", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class PHost",
        "  def ((self)).only_sing",
        "  end",
        "  def (((self))).also_sing",
        "  end",
        "  def inst",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("only_sing")![0].singleton, true);
    assertEquals(ws.defs.get("only_sing")![0].container, "PHost");
    assertEquals(ws.defs.get("also_sing")![0].singleton, true);
    assertEquals(ws.defs.get("inst")![0].singleton, undefined);
  });

  it("indexes one level of `class << self` as singleton methods", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Factory",
        "  class << self",
        "    def reset",
        "    end",
        "    def self.inner",
        "    end",
        "    class << self",
        "      def meta",
        "      end",
        "    end",
        "  end",
        "  class << other",
        "    def foreign",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("reset")![0].singleton, true);
    assertEquals(ws.defs.get("reset")![0].container, "Factory");
    assertEquals(ws.defs.get("inner"), undefined);
    assertEquals(ws.defs.get("meta"), undefined);
    assertEquals(ws.defs.get("foreign"), undefined);
  });

  it("does not index method-body eigenclass defs as the class's methods", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Host",
        "  def inst",
        "    class << self",
        "      def bar",
        "      end",
        "      def self.baz",
        "      end",
        "    end",
        "    def self.qux",
        "    end",
        "    def nested_plain",
        "    end",
        "  end",
        "  class << self",
        "    def reset",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("bar"), undefined);
    assertEquals(ws.defs.get("baz"), undefined);
    assertEquals(ws.defs.get("qux"), undefined);
    assertEquals(ws.defs.get("reset")![0].singleton, true);
    assertEquals(ws.defs.get("reset")![0].container, "Host");
    const nested = ws.defs.get("nested_plain")!;
    assertEquals(nested.length, 1);
    assertEquals(nested[0].container, "Host");
    assertEquals(nested[0].singleton, undefined);
  });

  it("indexes def self inside a method opened by class << self", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Host",
        "  class << self",
        "    def m",
        "      def self.inner",
        "      end",
        "      class << self",
        "        def deeper",
        "        end",
        "      end",
        "    end",
        "  end",
        "  def inst",
        "    def self.x",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("m")![0].singleton, true);
    assertEquals(ws.defs.get("m")![0].container, "Host");
    assertEquals(ws.defs.get("inner")![0].singleton, true);
    assertEquals(ws.defs.get("inner")![0].container, "Host");
    assertEquals(ws.defs.get("deeper")![0].singleton, true);
    assertEquals(ws.defs.get("deeper")![0].container, "Host");
    assertEquals(ws.defs.get("x"), undefined);
  });
});

describe("Workspace.applyEdits", () => {
  it("applies a ranged insertion and reparses the file", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class A\nend\n");
    // Insert a nested method inside the class body (line 1, col 0).
    ws.applyEdits(uri, [
      {
        range: {
          start: { line: 1, character: 0 },
          end: { line: 1, character: 0 },
        },
        text: "  def go\n  end\n",
      },
    ]);
    assertEquals(
      ws.fileText(uri),
      "class A\n  def go\n  end\nend\n",
    );
    assertEquals(ws.defs.get("go")![0].container, "A");
    assert(!ws.fileTree(uri)!.rootNode.hasError);
  });

  it("inserts on a CR-only line instead of appending", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "ab\rcd\n");
    ws.applyEdits(uri, [
      {
        range: {
          start: { line: 0, character: 100 },
          end: { line: 0, character: 100 },
        },
        text: "X",
      },
    ]);
    assertEquals(ws.fileText(uri), "abX\rcd\n");
  });

  it("applies a ranged deletion", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class A\n  def go\n  end\nend\n");
    assert(ws.defs.has("go"));
    // Delete the two body lines (from line 1 col 0 to line 3 col 0).
    ws.applyEdits(uri, [
      {
        range: {
          start: { line: 1, character: 0 },
          end: { line: 3, character: 0 },
        },
        text: "",
      },
    ]);
    assertEquals(ws.fileText(uri), "class A\nend\n");
    assertFalse(ws.defs.has("go"));
  });

  it("applies several ranged edits in sequence against evolving text", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "a = 1\n");
    ws.applyEdits(uri, [
      // "a = 1\n" -> "ab = 1\n"
      {
        range: {
          start: { line: 0, character: 1 },
          end: { line: 0, character: 1 },
        },
        text: "b",
      },
      // "ab = 1\n" -> "ab = 12\n"  (offsets recomputed against the patched text)
      {
        range: {
          start: { line: 0, character: 6 },
          end: { line: 0, character: 6 },
        },
        text: "2",
      },
    ]);
    assertEquals(ws.fileText(uri), "ab = 12\n");
  });

  it("computes character offsets in UTF-16 code units, not bytes", () => {
    const ws = new Workspace(ruby);
    // "é" is one UTF-16 unit but two UTF-8 bytes; char 6 sits right after it.
    // A byte-based offset would land inside the multi-byte sequence.
    ws.indexFile(uri, "x = 'é'\n");
    ws.applyEdits(uri, [
      {
        range: {
          start: { line: 0, character: 6 },
          end: { line: 0, character: 6 },
        },
        text: "Z",
      },
    ]);
    assertEquals(ws.fileText(uri), "x = 'éZ'\n");
  });

  it("treats a change with no range as a full replacement", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class Old\nend\n");
    ws.applyEdits(uri, [{ text: "class New\nend\n" }]);
    assertEquals(ws.fileText(uri), "class New\nend\n");
    assert(ws.defs.has("New"));
    assertFalse(ws.defs.has("Old"));
  });

  it("bumps generation on each edit", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "a = 1\n");
    const g = ws.generation;
    ws.applyEdits(uri, [
      {
        range: {
          start: { line: 0, character: 5 },
          end: { line: 0, character: 5 },
        },
        text: "\nb = 2",
      },
    ]);
    assert(ws.generation > g);
  });
});

describe("Workspace.removeFile", () => {
  it("drops the file's defs, text, and tree, and bumps generation", () => {
    const ws = new Workspace(ruby);
    const other = "file:///workspace/b.rb";
    ws.indexFile(uri, "class A\nend\n");
    ws.indexFile(other, "class B\nend\n");

    const g = ws.generation;
    ws.removeFile(uri);
    assert(ws.generation > g);
    assertFalse(ws.defs.has("A"));
    assertEquals(ws.fileText(uri), undefined);
    assertEquals(ws.fileTree(uri), undefined);
    // Other files untouched.
    assert(ws.defs.has("B"));
    assertEquals([...ws.fileUris()], [other]);
  });
});

describe("detectProjectDirs", () => {
  let root: string;
  beforeAll(async () => {
    root = await Deno.makeTempDir();
  });
  afterAll(async () => {
    await Deno.remove(root, { recursive: true });
  });

  it("detects the root when it carries a marker", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.mkdir(join(dir, "mygame"));
      assertEquals(await detectProjectDirs(dir), [dir]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("detects a child project one level down (monorepo)", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.mkdir(join(dir, "demo"));
      await Deno.writeTextFile(join(dir, "demo", "dragonruby"), "");
      await Deno.mkdir(join(dir, ".hidden"));
      await Deno.writeTextFile(join(dir, ".hidden", "dragonruby"), "");
      assertEquals(await detectProjectDirs(dir), [join(dir, "demo")]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("treats a root drenv.toml as a library project", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(join(dir, "drenv.toml"), "");
      assertEquals(await detectProjectDirs(dir), [dir]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("returns nothing for a plain directory", async () => {
    const dir = await Deno.makeTempDir();
    try {
      assertEquals(await detectProjectDirs(dir), []);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});

const lockWith = (deps: { name: string; source: string }[]) => ({
  lockfile_version: 1,
  manifest_digest: "test",
  dependencies: deps.map((d) => ({ ...d, require: [] as string[] })),
});

describe("vendorSkips", () => {
  it("skips path: deps that resolve into indexedRoots", async () => {
    const base = await Deno.makeTempDir();
    try {
      const source = join(base, "shared");
      await writeLock(
        join(base, "drenv.lock"),
        lockWith([
          { name: "shared", source: "path:./shared" },
          { name: "elsewhere", source: "path:./elsewhere" },
          { name: "remote", source: "git:https://example.com/x.git" },
        ]),
      );

      const skips = await vendorSkips(base, new Set([source]));
      assert(skips.has("shared"));
      assertFalse(skips.has("elsewhere"));
      assertFalse(skips.has("remote"));
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  });

  it("returns an empty set when no lock exists", async () => {
    const base = await Deno.makeTempDir();
    try {
      assertEquals((await vendorSkips(base, new Set())).size, 0);
    } finally {
      await Deno.remove(base, { recursive: true });
    }
  });
});

describe("Workspace.indexFile value constants", () => {
  it("indexes constants a namespace body or the top level assigns", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      "file:///p/c.rb",
      [
        "TOP = 1",
        "module Game",
        "  MAX = 3",
        "  Point = Struct.new(:x, :y)",
        "  A, Ui::B = 1, 2",
        "  SEEN ||= {}",
        "  ::ROOT = 0",
        "  class << self",
        "    EIGEN = 1",
        "  end",
        "  def run",
        "    local = 1",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const consts = [...ws.defs].flatMap(([name, locs]) =>
      locs.filter((l) => l.kind === "constant").map((l) =>
        `${l.container ? `${l.container}::` : ""}${name}@${l.range.start.line}`
      )
    ).sort();
    assertEquals(consts, [
      "Game::A@4",
      "Game::MAX@2",
      "Game::Point@3",
      "Game::SEEN@5",
      "Game::Ui::B@4",
      "ROOT@6",
      "TOP@0",
    ]);
  });
});

describe("Workspace.indexFile when the parser throws", () => {
  it("keeps text, tree and defs in step, and recovers on the next parse", () => {
    const ws = new Workspace(ruby);
    const uri = "file:///p/main.rb";
    const good = ws.indexFile(uri, "def ok; end\n");
    assert(ws.defs.has("ok"));
    assertEquals(ws.parseError(uri), undefined);

    // The parser throws on a heredoc identifier this long.
    const id = "A".repeat(300);
    const bad = `def gone; end\nX = <<~${id}\n  hi\n${id}\n`;
    ws.indexFile(uri, bad);
    assertEquals(ws.fileText(uri), bad);
    const tree = ws.fileTree(uri)!;
    // A blank tree, not the last good one read against the new text.
    assert(tree !== good);
    assertEquals(tree.rootNode.namedChildCount, 0);
    assertFalse(ws.defs.has("ok"));
    assertFalse(ws.defs.has("gone"));
    assert(ws.parseError(uri));

    ws.indexFile(uri, "def back; end\n");
    assertEquals(ws.parseError(uri), undefined);
    assert(ws.defs.has("back"));
    assertEquals(ws.fileTree(uri)!.rootNode.text, "def back; end\n");

    ws.indexFile(uri, bad);
    ws.removeFile(uri);
    assertEquals(ws.parseError(uri), undefined);
  });
});

describe("Workspace frees the trees it replaces", () => {
  // 500 lines, 8 KB: its tree takes about 0.7 MB of WASM heap.
  let big = "module Game\n";
  for (let i = 0; i < 71; i++) {
    big += `  class C${i}\n    # doc\n    def m${i}(a, b)\n` +
      `      x = a.foo(b).bar { |z| z + ${i} }\n      "s#{x}"\n` +
      `    end\n  end\n`;
  }
  big += "end\n";
  const MB = 2 ** 20;

  it("re-indexes a large file 3,000 times in a flat WASM heap and still parses", () => {
    const ws = new Workspace(ruby);
    const file = "file:///p/big.rb";
    ws.indexFile(file, big);
    const before = Ruby.heapBytes();
    assert(before > 0);
    for (let i = 1; i <= 3000; i++) {
      // One typed character, with a dangling dot now and then so the repair
      // path runs too.
      const tail = i % 5 === 0 ? "k.\n" : `# ${"x".repeat(i % 7)}\n`;
      ws.indexFile(file, big + tail);
      if (i % 500 === 0) {
        assertEquals(ws.parseError(file), undefined);
        assertEquals(ws.defs.get("m70")?.[0]?.container, "Game::C70");
      }
    }
    const grown = Ruby.heapBytes() - before;
    // Unfreed, 3,000 trees are 2 GB: the heap limit, where the parser dies.
    assert(grown < 16 * MB, `WASM heap grew ${Math.round(grown / MB)} MB`);
    assertEquals(ws.parseError(file), undefined);
    assertEquals(ws.fileTree(file)!.rootNode.hasError, false);
    assertEquals(ws.defs.get("C0")?.length, 1);
  });

  it("frees the tree of a removed file and of a file the parser throws on", () => {
    const ws = new Workspace(ruby);
    ws.indexFile("file:///p/warm.rb", big);
    ws.removeFile("file:///p/warm.rb");
    const before = Ruby.heapBytes();
    const id = "A".repeat(300);
    const quiet = console.error;
    console.error = () => {};
    try {
      for (let i = 0; i < 300; i++) {
        const file = `file:///p/f${i}.rb`;
        ws.indexFile(file, big);
        // The blank tree replaces the good one.
        if (i % 3 === 0) ws.indexFile(file, `${big}X = <<~${id}\n${id}\n`);
        ws.removeFile(file);
        assertEquals(ws.fileTree(file), undefined);
      }
    } finally {
      console.error = quiet;
    }
    const grown = Ruby.heapBytes() - before;
    assert(grown < 16 * MB, `WASM heap grew ${Math.round(grown / MB)} MB`);
  });

  it("leaves the index, not a stale tree, when no parser is left; returns with the parser", async () => {
    let dead = false;
    const flaky = await Ruby.init((real) => ({
      parse: (...args) => {
        if (dead) throw new Error("Aborted()");
        return real.parse(...args);
      },
      reset: () => real.reset(),
      delete: () => {},
    }));
    const ws = new Workspace(flaky);
    const file = "file:///p/main.rb";
    ws.indexFile(file, "class Here\n  def m; end\nend\n");
    const quiet = console.error;
    console.error = () => {};
    try {
      dead = true;
      let threw = false;
      try {
        ws.indexFile(file, "class Here\n  def m; end\n  def n; end\nend\n");
      } catch {
        threw = true;
      }
      assert(threw);
      assertEquals(ws.fileTree(file), undefined);
      assertFalse(ws.defs.has("Here"));
      assert(ws.parseError(file));
    } finally {
      console.error = quiet;
    }
    dead = false;
    ws.indexFile(file, "class Here\n  def m; end\n  def n; end\nend\n");
    assertEquals(ws.parseError(file), undefined);
    assert(ws.defs.has("n"));
    assertEquals(ws.fileTree(file)!.rootNode.hasError, false);
  });
});

describe("Workspace.scan", () => {
  it("indexes app/lib and vendored packages, skipping twins", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };

      await write("mygame/app/game.rb", "class Game\nend\n");
      await write("mygame/vendor/plugin/plug.rb", "class Plugin\nend\n");
      await write("mygame/vendor/shared/thing.rb", "class Twin\nend\n");

      const source = join(root, "mygame", "shared-src");
      await writeLock(
        join(root, "mygame", "drenv.lock"),
        lockWith([{ name: "shared", source: "path:./shared-src" }]),
      );

      const ws = new Workspace(ruby);
      await ws.scan([root], new Set([source]));

      assert(ws.defs.has("Game"));
      assert(ws.defs.has("Plugin"));
      // The vendored twin of workspace source is skipped.
      assertFalse(ws.defs.has("Twin"));

      const gameUri = toFileUrl(join(root, "mygame", "app", "game.rb")).href;
      assertEquals(ws.defs.get("Game")![0].uri, gameUri);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("indexes Ruby anywhere under mygame/, not only mygame/app", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };
      await write("mygame/app/main.rb", "def tick args\nend\n");
      await write(
        "mygame/lib/utils.rb",
        "module Utils\n  def self.help\n  end\nend\n",
      );
      await write("mygame/scenes/title.rb", "class TitleScene\nend\n");
      await write("mygame/vendor/pkg/dep.rb", "class Dep\nend\n");

      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());

      // The reported bug: a utility file under mygame/lib was never indexed.
      assert(ws.defs.has("Utils"), "mygame/lib should be indexed");
      assert(ws.defs.has("help"));
      assert(ws.defs.has("TitleScene"), "any mygame/ subdir should be indexed");
      // Vendored code is indexed once (the vendor pass), never doubled by the
      // whole-tree walk.
      assertEquals(ws.defs.get("Dep")?.length, 1);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("swallows missing directories", async () => {
    const root = await Deno.makeTempDir();
    try {
      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());
      assertEquals(ws.defs.size, 0);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("skips only a .rb it cannot read or parse, not the rest of the tree", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };
      await write("mygame/app/a.rb", "def a_one; end\n");
      await write("mygame/app/m.rb", "def m_two; end\n");
      await write("mygame/app/z/z.rb", "def z_three; end\n");
      const all = ["a_one", "m_two", "z_three"];
      const names = async () => {
        const ws = new Workspace(ruby);
        await ws.scan([root], new Set());
        return all.filter((name) => ws.defs.has(name));
      };
      assertEquals(await names(), all);

      // The parser throws on a heredoc identifier this long.
      const id = "A".repeat(300);
      await write("mygame/app/b.rb", `X = <<~${id}\n  hi\n${id}\n`);
      assertEquals(await names(), all);

      // Emacs leaves a dangling `.#name.rb` link beside a modified buffer.
      // Creating a symlink needs extra rights on Windows.
      const linked = await Deno.symlink(
        "user@host.1234:17000",
        join(root, "mygame", "app", ".#m.rb"),
      ).then(() => true, () => false);
      if (linked) assertEquals(await names(), all);

      // An unreadable directory skips only itself.
      const locked = join(root, "mygame", "app", "locked");
      await write("mygame/app/locked/l.rb", "def l_four; end\n");
      if (Deno.build.os !== "windows" && Deno.uid() !== 0) {
        await Deno.chmod(locked, 0o000);
        try {
          assertEquals(await names(), all);
        } finally {
          await Deno.chmod(locked, 0o755);
        }
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("drops defs for a deleted .rb file", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };
      await write("mygame/app/game.rb", "class Game\nend\n");
      await write("mygame/app/old.rb", "class Old\nend\n");
      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());
      assert(ws.defs.has("Game"));
      assert(ws.defs.has("Old"));
      await Deno.remove(join(root, "mygame", "app", "old.rb"));
      await ws.scan([root], new Set());
      assert(ws.defs.has("Game"));
      assertFalse(ws.defs.has("Old"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("drops defs for a vendored twin it starts skipping", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };
      await write("mygame/vendor/shared/thing.rb", "class Twin\nend\n");
      await write("mygame/vendor/plugin/plug.rb", "class Plugin\nend\n");
      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());
      assert(ws.defs.has("Twin"));
      assert(ws.defs.has("Plugin"));

      const source = join(root, "mygame", "shared-src");
      await writeLock(
        join(root, "mygame", "drenv.lock"),
        lockWith([{ name: "shared", source: "path:./shared-src" }]),
      );
      await ws.scan([root], new Set([source]));
      assertFalse(ws.defs.has("Twin"));
      assert(ws.defs.has("Plugin"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});

describe("Workspace.wouldScan", () => {
  it("agrees with scan on what it indexes", async () => {
    const root = await Deno.makeTempDir();
    try {
      const write = async (rel: string, text: string) => {
        const path = join(root, rel);
        await Deno.mkdir(join(path, ".."), { recursive: true });
        await Deno.writeTextFile(path, text);
      };
      const files: Record<string, boolean> = {
        "mygame/app/main.rb": true,
        "mygame/scenes/title.rb": true,
        "lib/helper.rb": true,
        "app/thing.rb": true,
        "mygame/vendor/plugin/plug.rb": true,
        "vendor/plugin/deep/plug.rb": true,
        "mygame/vendor/shared/thing.rb": false,
        "mygame/vendor/loose.rb": false,
        "mygame/app/vendor/x.rb": false,
        "scratch/notes.rb": false,
        "mygame/app/notes.txt": false,
      };
      for (const rel of Object.keys(files)) await write(rel, "def x; end\n");
      const source = join(root, "mygame", "shared-src");
      await writeLock(
        join(root, "mygame", "drenv.lock"),
        lockWith([{ name: "shared", source: "path:./shared-src" }]),
      );
      const indexed = new Set([source]);
      const ws = new Workspace(ruby);
      await ws.scan([root], indexed);
      const scanned = new Set(ws.fileUris());
      for (const [rel, want] of Object.entries(files)) {
        const uri = canonicalUri(toFileUrl(join(root, rel)).href);
        assertEquals(scanned.has(uri), want, `scan: ${rel}`);
        assertEquals(
          await ws.wouldScan(uri, [root], indexed),
          want,
          `wouldScan: ${rel}`,
        );
      }
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("lets a later scan drop a file indexed from disk that became a twin", async () => {
    const root = await Deno.makeTempDir();
    try {
      const path = join(root, "mygame", "vendor", "shared", "thing.rb");
      await Deno.mkdir(join(root, "mygame", "app"), { recursive: true });
      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());
      // `drenv bundle` writes the package; a watch event indexes it before
      // the lock names its source.
      await Deno.mkdir(join(path, ".."), { recursive: true });
      await Deno.writeTextFile(path, "class Twin\nend\n");
      ws.indexFromDisk(canonicalUri(toFileUrl(path).href), "class Twin\nend\n");
      assert(ws.defs.has("Twin"));
      const source = join(root, "mygame", "shared-src");
      await writeLock(
        join(root, "mygame", "drenv.lock"),
        lockWith([{ name: "shared", source: "path:./shared-src" }]),
      );
      await ws.scan([root], new Set([source]));
      assertFalse(ws.defs.has("Twin"));
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});

describe("canonicalUri", () => {
  it("gives every client spelling of a file the scan's spelling", () => {
    const scanned = "file:///home/me/my%20game%20(v2)/sp+ace.rb";
    for (
      const sent of [
        scanned,
        "file:///home/me/my%20game%20%28v2%29/sp%2Bace.rb",
        "file:///home/me/my game (v2)/sp+ace.rb",
      ]
    ) assertEquals(canonicalUri(sent), scanned);
  });

  it("writes a Windows drive the way toFileUrl does", () => {
    for (
      const sent of [
        "file:///c%3A/Users/me/main.rb",
        "file:///C%3A/Users/me/main.rb",
        "file:///c:/Users/me/main.rb",
        "file:///C:/Users/me/main.rb",
      ]
    ) assertEquals(canonicalUri(sent), "file:///C:/Users/me/main.rb");
  });

  it("keeps escapes a path needs and other schemes as they are", () => {
    assertEquals(canonicalUri("file:///a/100%25.rb"), "file:///a/100%25.rb");
    assertEquals(canonicalUri("file:///a/b%23c.rb"), "file:///a/b%23c.rb");
    assertEquals(
      canonicalUri("file:///a/%E2%9C%93.rb"),
      "file:///a/%E2%9C%93.rb",
    );
    assertEquals(canonicalUri("untitled:Untitled-1"), "untitled:Untitled-1");
  });

  it("is the spelling scan indexes a file under", async () => {
    const root = await Deno.makeTempDir();
    try {
      const dir = join(root, "mygame", "app", "my game (v2)+");
      await Deno.mkdir(dir, { recursive: true });
      await Deno.writeTextFile(join(dir, "util.rb"), "def odd_path; end\n");
      const ws = new Workspace(ruby);
      await ws.scan([root], new Set());
      const sent = toFileUrl(join(dir, "util.rb")).href
        .replaceAll("(", "%28").replaceAll(")", "%29").replaceAll("+", "%2B");
      assertEquals(ws.defs.get("odd_path")?.[0].uri, canonicalUri(sent));
      assertEquals([...ws.fileUris()], [canonicalUri(sent)]);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});

describe("Workspace.indexFile — Struct.new and Class.new", () => {
  it("files a block's methods and a Struct's members under the constant", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Geo",
        "  Point = Struct.new(:x, :y, keyword_init: true) do",
        "    include Comparable",
        "    def dist; end",
        "    def self.origin; end",
        "  end",
        "end",
        "Kls = Class.new(Geo::Point) { def k; end }",
        "Plain = Struct.new(:a)",
        "def top; end",
        "",
      ].join("\n"),
    );
    const at = (name: string) =>
      (ws.defs.get(name) ?? []).map((d) =>
        `${d.container ?? "(top)"}${d.singleton ? "." : "#"}${name}`
      );
    assertEquals(at("dist"), ["Geo::Point#dist"]);
    assertEquals(at("origin"), ["Geo::Point.origin"]);
    assertEquals(at("x"), ["Geo::Point#x"]);
    assertEquals(at("y="), ["Geo::Point#y="]);
    assertEquals(at("keyword_init"), []);
    assertEquals(at("k"), ["Kls#k"]);
    assertEquals(at("a"), ["Plain#a"]);
    assertEquals(at("a="), ["Plain#a="]);
    assertEquals(at("top"), ["(top)#top"]);
    assertEquals(ws.defs.get("Point")![0].includes, ["Comparable"]);
    assertEquals(ws.defs.get("Kls")![0].superclass, "Geo::Point");
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Kls"), ["Kls", "Geo::Point"]);
  });
});

describe("Workspace.indexFile — methods and constants named outright", () => {
  const index = (...files: string[]) => {
    const ws = new Workspace(ruby);
    files.forEach((text, i) => ws.indexFile(`file:///n${i}.rb`, text));
    return ws;
  };
  /** `K#x(a, b = 1)` for each def of `name`. */
  const shown = (ws: Workspace, name: string) =>
    (ws.defs.get(name) ?? []).map((d) =>
      `${d.container ?? ""}${d.singleton ? "." : "#"}${d.name}(${
        (d.rubyParams ?? []).map((p) => p.label).join(", ")
      })`
    );

  it("indexes alias and alias_method with the parameters of the original", () => {
    const ws = index([
      "class K",
      "  # Goes.",
      "  def go(a, b = 1); end",
      "  alias run go",
      "  alias_method :walk, :go",
      "  alias each_thing inherited_one",
      "  alias $new $old",
      "  class << self",
      "    def make(x); end",
      "    alias build make",
      "  end",
      "end",
    ].join("\n"));
    assertEquals(shown(ws, "run"), ["K#run(a, b = 1)"]);
    assertEquals(ws.defs.get("run")![0].doc, "Goes.");
    assertEquals(ws.defs.get("run")![0].range.start, { line: 3, character: 8 });
    assertEquals(shown(ws, "walk"), ["K#walk(a, b = 1)"]);
    assertEquals(shown(ws, "each_thing"), ["K#each_thing(...)"]);
    assertEquals(shown(ws, "build"), ["K.build(x)"]);
    assertEquals(ws.defs.has("$new"), false);
  });

  it("indexes define_method with a literal name", () => {
    const ws = index([
      "class K",
      "  define_method(:hit) { |by, hard = true| }",
      '  define_method "miss" do end',
      "  define_method(:late, &body)",
      "  define_method(name) { }",
      '  define_method("#{name}_x") { }',
      "end",
    ].join("\n"));
    assertEquals(shown(ws, "hit"), ["K#hit(by, hard = true)"]);
    assertEquals(shown(ws, "miss"), ["K#miss()"]);
    assertEquals(shown(ws, "late"), ["K#late(...)"]);
    assertEquals([...ws.defs.keys()].sort(), ["K", "hit", "late", "miss"]);
  });

  it("indexes `def K.x` and `class << K` where K is certain", () => {
    const ws = index([
      "module Game",
      "  class K",
      "    def K.inside(a); end",
      "    class << K",
      "      def opened; end",
      "    end",
      "    def Other.skipped; end",
      "  end",
      "  def K.skipped; end",
      "end",
      "def (Game::K).outside; end",
      "class << Game::K",
      "  attr_reader :level",
      "end",
      "def thing.skipped; end",
    ].join("\n"));
    assertEquals(shown(ws, "inside"), ["Game::K.inside(a)"]);
    assertEquals(shown(ws, "opened"), ["Game::K.opened()"]);
    assertEquals(shown(ws, "outside"), ["Game::K.outside()"]);
    assertEquals(shown(ws, "level"), ["Game::K.level()"]);
    assertEquals(ws.defs.has("skipped"), false);
  });

  it("indexes attr_* with strings and self, not in an instance method", () => {
    const ws = index([
      "class K",
      '  attr_reader "s", :"q", :"a#{1}", name',
      "  self.attr_writer :w",
      "  other.attr_reader :no",
      "  def setup",
      "    attr_reader :no",
      "  end",
      "end",
    ].join("\n"));
    assertEquals(
      [...ws.defs.keys()].sort(),
      ["K", "q", "s", "setup", "w="],
    );
  });

  it("gives a class the members of its unnamed Struct parent", () => {
    const ws = index("class P < Struct.new(:x, :y)\n  def len; end\nend");
    assertEquals(shown(ws, "x"), ["P#x()"]);
    assertEquals(shown(ws, "y="), ["P#y=(y)"]);
  });

  it("files `Config::MAX = 1` under the Config Ruby finds", () => {
    const write = "module Game\n  Config::MAX = 1\nend";
    const top = "module Config; end";
    const nested = "module Game\n  module Config; end\nend";
    const at = (ws: Workspace) => ws.defs.get("MAX")![0].container;
    assertEquals(at(index(write, top)), "Config");
    assertEquals(at(index(top, write)), "Config");
    assertEquals(at(index(nested, top, write)), "Game::Config");
    const ws = index(write, top, nested);
    assertEquals(at(ws), "Game::Config");
    ws.removeFile("file:///n2.rb");
    assertEquals(at(ws), "Config");
  });
});

describe("workspaceUri", () => {
  it("drops a doubled slash, `.` and `..`", () => {
    for (
      const sent of [
        "file:///p/app//util.rb",
        "file:///p//app///util.rb",
        "file:///p/lib/../app/util.rb",
        "file:///p/app/./util.rb",
      ]
    ) assertEquals(canonicalUri(sent), "file:///p/app/util.rb");
    // A UNC path keeps its host.
    assertEquals(
      canonicalUri("file://server/share//x.rb"),
      "file://server/share/x.rb",
    );
  });

  // Creating a symlink on Windows needs a privilege CI may not have.
  it({
    name: "keys a file reached through a symlink under the scanned root",
    ignore: Deno.build.os === "windows",
    fn: async () => {
      const tmp = await Deno.makeTempDir();
      try {
        const real = join(tmp, "proj");
        const link = join(tmp, "link");
        await Deno.mkdir(join(real, "mygame", "app"), { recursive: true });
        await Deno.writeTextFile(
          join(real, "mygame", "app", "util.rb"),
          "def helper_one\nend\n",
        );
        await Deno.symlink(real, link);
        const ws = new Workspace(ruby);
        await ws.scan([link], new Set());
        const scanned = canonicalUri(
          toFileUrl(join(link, "mygame", "app", "util.rb")).href,
        );
        assertEquals([...ws.fileUris()], [scanned]);
        const aliases = rootAliases([link]);
        const key = (path: string) =>
          workspaceUri(toFileUrl(path).href, aliases);
        // The real path, the link path and a doubled slash: one key.
        assertEquals(key(join(real, "mygame", "app", "util.rb")), scanned);
        assertEquals(key(join(link, "mygame", "app", "util.rb")), scanned);
        assertEquals(
          workspaceUri(scanned.replace("/app/", "/app//"), aliases),
          scanned,
        );
        // A new unsaved file has no real path: its directory's stands in.
        assertEquals(
          key(join(real, "mygame", "app", "new.rb")),
          canonicalUri(toFileUrl(join(link, "mygame", "app", "new.rb")).href),
        );
        // Outside every root, and another scheme, keep their spelling.
        const outside = toFileUrl(join(tmp, "elsewhere", "x.rb")).href;
        assertEquals(workspaceUri(outside, aliases), canonicalUri(outside));
        assertEquals(
          workspaceUri("untitled:Untitled-1", aliases),
          "untitled:Untitled-1",
        );
      } finally {
        await Deno.remove(tmp, { recursive: true });
      }
    },
  });
});

describe("detectWorkspaceEngine", () => {
  it("finds an engine unpacked at the workspace root (game in mygame/)", async () => {
    const root = await Deno.makeTempDir();
    try {
      await Deno.mkdir(join(root, "docs", "oss", "dragon"), {
        recursive: true,
      });
      await Deno.mkdir(join(root, "mygame"));
      assertEquals(await detectWorkspaceEngine(root, [root]), root);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });

  it("finds the engine one level up when the game dir itself is opened", async () => {
    const engine = await Deno.makeTempDir();
    try {
      await Deno.mkdir(join(engine, "docs", "oss", "dragon"), {
        recursive: true,
      });
      const game = join(engine, "mygame");
      await Deno.mkdir(game);
      assertEquals(await detectWorkspaceEngine(game, [game]), engine);
    } finally {
      await Deno.remove(engine, { recursive: true });
    }
  });

  it("returns null when no engine is present (drenv-managed layout)", async () => {
    const root = await Deno.makeTempDir();
    try {
      await Deno.mkdir(join(root, "mygame", "app"), { recursive: true });
      assertEquals(await detectWorkspaceEngine(root, [root]), null);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  });
});

describe("Workspace.indexFile mixins, attrs, and names", () => {
  it("does not record include or extend inside an instance method", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Host",
        "  include Shown",
        "  if cond",
        "    include Also",
        "  end",
        "  def boot",
        "    include Hidden",
        "    extend AlsoHidden",
        "    self.include StillHidden",
        "  end",
        "  def self.start",
        "    include Kept",
        "  end",
        "  self.include Extra",
        "  self.extend ExtraS",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("Host")![0].includes, [
      "Shown",
      "Also",
      "Kept",
      "Extra",
    ]);
    assertEquals(ws.defs.get("Host")![0].extends, ["ExtraS"]);
  });

  it("records extend self as the module's singleton methods", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Talk",
        "  def hi",
        "  end",
        "  def self.boot",
        "  end",
        "  extend self",
        "end",
        "module Game",
        "  module Voice",
        "    def say",
        "    end",
        "    extend self",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("Talk")![0].extends, ["Talk"]);
    assertEquals(ws.defs.get("Voice")![0].extends, ["Game::Voice"]);
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("Talk", { singleton: true }).map((d) => d.name),
      ["boot", "hi"],
    );
    assertEquals(
      r.methodsOf("Game::Voice", { singleton: true }).map((d) => d.name),
      ["say"],
    );
  });

  it("unwraps extend (self) and include (Shown)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Talk",
        "  def hi",
        "  end",
        "  extend (self)",
        "end",
        "module Shown",
        "  def shown",
        "  end",
        "end",
        "class Host",
        "  include (Shown)",
        "end",
        "module Game",
        "  module Voice",
        "    def say",
        "    end",
        "    extend self",
        "    module Voice",
        "      def no",
        "      end",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("Talk")![0].extends, ["Talk"]);
    assertEquals(ws.defs.get("Host")![0].includes, ["Shown"]);
    assertEquals(
      ws.defs.get("Voice")!.find((d) => d.container === "Game")
        ?.extends,
      ["Game::Voice"],
    );
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("Game::Voice", { singleton: true }).map((d) => d.name),
      ["say"],
    );
  });

  it("records a parenthesized path in include and extend", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module PathMod",
        "  class Baz",
        "    def from_baz",
        "    end",
        "  end",
        "end",
        "class HostPath",
        "  include (PathMod)::Baz",
        "  extend (PathMod)::Baz",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("HostPath")![0].includes, ["PathMod::Baz"]);
    assertEquals(ws.defs.get("HostPath")![0].extends, ["PathMod::Baz"]);
    const r = new Resolver(ws);
    assertEquals(r.methodsOf("HostPath").map((d) => d.name), ["from_baz"]);
    assertEquals(
      r.methodsOf("HostPath", { singleton: true }).map((d) => d.name),
      ["from_baz"],
    );
  });

  it("joins an include constant written before a spaced ::", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module A",
        "  module B",
        "    def from_b",
        "    end",
        "  end",
        "end",
        "module C",
        "  module D",
        "    def from_d",
        "    end",
        "  end",
        "end",
        "module Shown",
        "  def shown",
        "  end",
        "end",
        "class HostSpace",
        "  include (A) ::B",
        "  extend ((C)) ::D",
        "end",
        "class HostPair",
        "  include (A)::B, (C) ::D",
        "end",
        "class HostComma",
        "  include (Shown), ::A",
        "end",
        "class HostSemi",
        "  include (Shown); ::A",
        "end",
        "class HostNest",
        "  include (A::B) ::B",
        "end",
        "class HostWrap",
        "  include (((A)) ::B)",
        "end",
        "class HostLast",
        "  include ((Shown); ::A)",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("HostSpace")![0].includes, ["A::B"]);
    assertEquals(ws.defs.get("HostSpace")![0].extends, ["C::D"]);
    // One call's names are stored last first: Ruby mixes in `include A, B`
    // as `include B; include A`.
    assertEquals(ws.defs.get("HostPair")![0].includes, ["C::D", "A::B"]);
    assertEquals(ws.defs.get("HostComma")![0].includes, ["::A", "Shown"]);
    assertEquals(ws.defs.get("HostSemi")![0].includes, ["Shown"]);
    assertEquals(ws.defs.get("HostNest")![0].includes, ["A::B::B"]);
    assertEquals(ws.defs.get("HostWrap")![0].includes, ["A::B"]);
    assertEquals(ws.defs.get("HostLast")![0].includes, ["::A"]);
  });

  it("records (self).include and (self).extend (self)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module PathMod",
        "  module Baz",
        "    def from_baz",
        "    end",
        "  end",
        "end",
        "class Host",
        "  (self).include ((PathMod)::Baz)",
        "end",
        "module Talk",
        "  def hi",
        "  end",
        "  (self).extend (self)",
        "end",
        "module M",
        "  def from_m",
        "  end",
        "end",
        "class HostEigen",
        "  class << (self)",
        "    (self).include ((M))",
        "  end",
        "  def self.keep",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(ws.defs.get("Host")![0].includes, ["PathMod::Baz"]);
    assertEquals(r.methodsOf("Host").map((d) => d.name), ["from_baz"]);
    assertEquals(ws.defs.get("Talk")![0].extends, ["Talk"]);
    assertEquals(
      r.methodsOf("Talk", { singleton: true }).map((d) => d.name),
      ["hi"],
    );
    assertEquals(ws.defs.get("HostEigen")![0].extends, ["M"]);
    assertEquals(
      r.methodsOf("HostEigen", { singleton: true }).map((d) => d.name),
      ["keep", "from_m"],
    );
    assertEquals(r.methodsOf("HostEigen"), []);
  });

  it("treats class << (self) as class << self and skips class << Other", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Host",
        "  class << (self)",
        "    def reset",
        "    end",
        "  end",
        "  class << ((self))",
        "    def twice",
        "    end",
        "  end",
        "  class << (Other)",
        "    def no",
        "    end",
        "  end",
        "  class << Other",
        "    def no2",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("reset")![0].singleton, true);
    assertEquals(ws.defs.get("reset")![0].container, "Host");
    assertEquals(ws.defs.get("twice")![0].singleton, true);
    assertEquals(ws.defs.get("no"), undefined);
    assertEquals(ws.defs.get("no2"), undefined);
  });

  it("indexes class ::Foo as top-level Foo", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Game",
        "  class ::Foo",
        "    def hi",
        "    end",
        "    class Bar",
        "    end",
        "  end",
        "  module ::Mod",
        "  end",
        "  class ::A::B",
        "  end",
        "  class Foo::Baz",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("Foo")![0].container, undefined);
    assertEquals(ws.defs.get("Foo")![0].kind, "class");
    assertEquals(ws.defs.get("hi")![0].container, "Foo");
    assertEquals(ws.defs.get("Bar")![0].container, "Foo");
    assertEquals(ws.defs.get("Mod")![0].container, undefined);
    assertEquals(ws.defs.get("Mod")![0].kind, "module");
    assertEquals(ws.defs.get("B")![0].container, "A");
    assertEquals(ws.defs.get("Baz")![0].container, "Game::Foo");
    assertEquals(ws.defs.get("::Foo"), undefined);
  });

  it("reopens a class through a parenthesized path", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Bar",
        "  class Baz",
        "    def from_baz",
        "    end",
        "  end",
        "end",
        "class ((Bar))::Baz",
        "  def extra",
        "  end",
        "end",
        "class Out",
        "  class Item",
        "    def from_out",
        "    end",
        "  end",
        "end",
        "module Game",
        "  class Out",
        "    class Item",
        "      def inner",
        "      end",
        "    end",
        "  end",
        "  class ((::Out))::Item",
        "    def hi",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.methodsOf("Bar::Baz").map((d) => d.name), [
      "from_baz",
      "extra",
    ]);
    assertEquals(r.methodsOf("Out::Item").map((d) => d.name), [
      "from_out",
      "hi",
    ]);
    assertEquals(r.methodsOf("Game::Out::Item").map((d) => d.name), ["inner"]);
    assertEquals(ws.defs.get("((Bar))::Baz"), undefined);
    assertEquals(ws.defs.get("((::Out))::Item"), undefined);
  });

  it("indexes attr, attr_writer, and attr_accessor writers as name=", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Hero",
        "  attr :hp",
        "  attr :mp, :name",
        "  attr_reader :lvl",
        "  attr_writer :atk",
        "  attr_accessor :spd",
        "end",
        "",
      ].join("\n"),
    );
    for (const name of ["hp", "mp", "name", "lvl", "spd"]) {
      assertEquals(ws.defs.get(name)![0].kind, "method");
      assertEquals(ws.defs.get(name)![0].container, "Hero");
    }
    assertEquals(ws.defs.get("lvl="), undefined);
    assertEquals(ws.defs.get("atk"), undefined);
    // `attr` is `attr_accessor` in DragonRuby, for every name it is given.
    for (const name of ["hp=", "mp=", "name=", "atk=", "spd="]) {
      const def = ws.defs.get(name)?.[0];
      assert(def, name);
      assertEquals(def.name, name);
      assertEquals(def.container, "Hero");
      assertEquals(def.rubyParams, [{
        name: name.slice(0, -1),
        label: name.slice(0, -1),
      }]);
    }
  });

  it("does not index a method named def", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Host",
        "  def def",
        "  end",
        "  def self.def",
        "  end",
        "  def ok",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    assertEquals(ws.defs.get("def"), undefined);
    assertEquals(ws.defs.get("ok")![0].container, "Host");
  });

  it("keeps a later superclass and does not replace one already set", () => {
    const ws = new Workspace(ruby);
    const a = "file:///workspace/a.rb";
    const b = "file:///workspace/b.rb";
    ws.indexFile(
      a,
      ["class Bar", "  def hi", "  end", "end", "class Foo", "end", ""].join(
        "\n",
      ),
    );
    ws.indexFile(b, "class Foo < Bar\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Bar");
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Foo"), ["Foo", "Bar"]);
    assertEquals(r.methodsOf("Foo").map((d) => d.name), ["hi"]);

    ws.indexFile(a, "class Foo < Baz\nend\nclass Bar\n  def hi\n  end\nend\n");
    ws.indexFile(b, "class Foo < Bar\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Baz");

    ws.indexFile(b, "class Foo < Qux\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Baz");
    ws.indexFile(b, "class Foo\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Baz");
  });

  it("adopts a superclass from a later file and drops it when that file changes", () => {
    const ws = new Workspace(ruby);
    const a = "file:///workspace/a.rb";
    const b = "file:///workspace/b.rb";
    ws.indexFile(a, "class Foo\nend\n");
    ws.indexFile(b, "class Foo < Bar\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Bar");
    ws.indexFile(b, "class Foo < Baz\nend\n");
    assertEquals(ws.defs.get("Foo")![0].superclass, "Baz");
    ws.indexFile(b, "class Foo\nend\n");
    assertEquals(
      ws.defs.get("Foo")!.every((d) => d.superclass === undefined),
      true,
    );
  });

  it("keeps a newline inside @type and detaches on a blank line", () => {
    const ws = new Workspace(ruby);
    const src = [
      "# @type [Enemy",
      "# ]",
      "x = 1",
      "",
      "# @type [Enemy]",
      "",
      "y = 2",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    assertEquals(ws.typeTag(uri, 2), { type: "Enemy" });
    assertEquals(ws.typeTag(uri, 6), null);
  });
});

describe("project markers", () => {
  it("requires mygame to be a directory and still accepts engine binaries", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(join(dir, "mygame"), "");
      assertEquals(await detectProjectDirs(dir), []);
      await Deno.writeTextFile(join(dir, "dragonruby"), "");
      assertEquals(await detectProjectDirs(dir), [dir]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });

  it("treats a dragonruby.exe file as a marker", async () => {
    const dir = await Deno.makeTempDir();
    try {
      await Deno.writeTextFile(join(dir, "dragonruby.exe"), "");
      assertEquals(await detectProjectDirs(dir), [dir]);
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
});
