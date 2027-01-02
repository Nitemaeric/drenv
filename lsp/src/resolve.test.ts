import { beforeAll, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";

import { type Node, Ruby } from "./ruby.ts";
import { Workspace } from "./workspace.ts";
import { enclosingMethod, literalCoreClass, Resolver } from "./resolve.ts";
import type { Def } from "./types.ts";

let ruby: Ruby;
beforeAll(async () => {
  ruby = await Ruby.init();
});

const uri = "file:///workspace/a.rb";

const FIXTURE = [
  "module Game", // 0
  "  class Player < Entity", // 1
  "    # Moves the player.", // 2
  "    def move(dx, dy)", // 3
  "      speed = compute", // 4
  "      [1, 2].each do |item|", // 5
  "        dx.clamp(item, speed)", // 6
  "      end", // 7
  "    end", // 8
  "", // 9
  "    def compute", // 10
  "      42", // 11
  "    end", // 12
  "  end", // 13
  "", // 14
  "  class Entity", // 15
  "    def compute", // 16
  "      0", // 17
  "    end", // 18
  "    def render", // 19
  "    end", // 20
  "  end", // 21
  "end", // 22
].join("\n");

/** Position just inside the first occurrence of `needle` on `line`. */
const at = (text: string, line: number, needle: string) => {
  const character = text.split("\n")[line].indexOf(needle) + 1;
  return { line, character };
};

const setup = () => {
  const ws = new Workspace(ruby);
  ws.indexFile(uri, FIXTURE);
  return { ws, resolver: new Resolver(ws) };
};

describe("Resolver.wordAt", () => {
  it("reads the identifier under the cursor, including ?/! suffixes", () => {
    const ws = new Workspace(ruby);
    const u = "file:///w/x.rb";
    ws.indexFile(u, "  found? = bar!\n");
    const r = new Resolver(ws);
    assertEquals(r.wordAt(u, { line: 0, character: 4 }), "found?");
    assertEquals(r.wordAt(u, { line: 0, character: 11 }), "bar!");
  });

  it("returns null in whitespace", () => {
    const ws = new Workspace(ruby);
    const u = "file:///w/x.rb";
    ws.indexFile(u, "  a + b\n");
    const r = new Resolver(ws);
    assertEquals(r.wordAt(u, { line: 0, character: 0 }), null);
  });

  it("reads globals and operator method names", () => {
    const ws = new Workspace(ruby);
    const u = "file:///w/ops.rb";
    const src = [
      "def [](i)",
      "end",
      "def []=(k, v)",
      "end",
      "def +(other)",
      "end",
      "def <=>(other)",
      "end",
      "a + b",
      "a <=> b",
      "$!",
      "$@",
      "unit.mp=(1)",
      "",
    ].join("\n");
    ws.indexFile(u, src);
    const r = new Resolver(ws);
    const atToken = (exact: string, token: string, shift = 0) => {
      const lines = src.split("\n");
      const line = lines.findIndex((l) => l.includes(exact));
      return { line, character: lines[line].indexOf(token) + shift };
    };
    assertEquals(r.wordAt(u, atToken("def [](i)", "[")), "[]");
    assertEquals(r.wordAt(u, atToken("def []=(k, v)", "[")), "[]=");
    assertEquals(r.wordAt(u, atToken("def +(other)", "+")), "+");
    assertEquals(r.wordAt(u, atToken("def <=>(other)", "<=>")), "<=>");
    assertEquals(r.wordAt(u, atToken("a + b", "+")), "+");
    assertEquals(r.wordAt(u, atToken("a <=> b", "<=>")), "<=>");
    assertEquals(r.wordAt(u, atToken("$!", "$")), "$!");
    assertEquals(r.wordAt(u, atToken("$!", "!")), "$!");
    assertEquals(r.wordAt(u, atToken("$@", "$")), "$@");
    assertEquals(r.wordAt(u, atToken("$@", "@")), "$@");
    // The `=` of `unit.mp=(1)` is the assignment token. The name is `mp=`.
    assertEquals(r.wordAt(u, atToken("unit.mp=(1)", "mp", 1)), "mp=");
    assertEquals(r.wordAt(u, atToken("unit.mp=(1)", "=")), "mp");
  });

  it("reads the name Ruby reads before ?, ! and =", () => {
    const ws = new Workspace(ruby);
    const u = "file:///w/punct.rb";
    const src = [
      "a != b", // 0
      "a!=b", // 1
      "save!", // 2
      "save!(x)", // 3
      "empty?", // 4
      "x.empty? ? 1 : 2", // 5
      "a==b", // 6
      "x.a!=b", // 7
      "x ?y : z", // 8
      "",
    ].join("\n");
    ws.indexFile(u, src);
    const r = new Resolver(ws);
    const at = (line: number, character: number) =>
      r.wordAt(u, { line, character });
    assertEquals(at(0, 0), "a");
    assertEquals(at(1, 0), "a");
    assertEquals(at(1, 1), "!=");
    assertEquals(at(1, 3), "b");
    assertEquals(at(2, 0), "save!");
    assertEquals(at(2, 4), "save!");
    assertEquals(at(3, 0), "save!");
    assertEquals(at(4, 0), "empty?");
    assertEquals(at(5, 2), "empty?");
    assertEquals(at(5, 7), "empty?");
    assertEquals(at(6, 0), "a");
    assertEquals(at(7, 2), "a");
    assertEquals(at(8, 0), "x");
  });
});

describe("Resolver.enclosingNamespace", () => {
  it("joins the enclosing class/module names", () => {
    const { ws, resolver } = setup();
    const node = ws.fileTree(uri)!.rootNode.descendantForPosition({
      row: 4,
      column: 6,
    })!;
    assertEquals(resolver.enclosingNamespace(node), "Game::Player");
  });
});

describe("Resolver.resolveLocal", () => {
  it("resolves a method parameter", () => {
    const { resolver } = setup();
    const hit = resolver.resolveLocal(uri, at(FIXTURE, 6, "dx"), "dx");
    assert(hit);
    assertEquals(hit.role, "parameter");
    assertEquals(hit.methodLabel, "Game::Player#move");
    // The hit points at the parameter's definition, not the usage.
    assertEquals(hit.node.startPosition.row, 3);
  });

  it("resolves a block parameter", () => {
    const { resolver } = setup();
    const hit = resolver.resolveLocal(uri, at(FIXTURE, 6, "item"), "item");
    assert(hit);
    assertEquals(hit.role, "block parameter");
  });

  it("resolves a local variable", () => {
    const { resolver } = setup();
    const hit = resolver.resolveLocal(uri, at(FIXTURE, 6, "speed"), "speed");
    assert(hit);
    assertEquals(hit.role, "local variable");
  });

  it("returns null for the method name of a call", () => {
    const { resolver } = setup();
    assertEquals(
      resolver.resolveLocal(uri, at(FIXTURE, 6, "clamp"), "clamp"),
      null,
    );
  });

  it("returns null outside any method", () => {
    const { resolver } = setup();
    assertEquals(
      resolver.resolveLocal(uri, at(FIXTURE, 1, "Player"), "Player"),
      null,
    );
  });

  it("lets a block parameter shadow a method parameter of the same name", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def use(anim)",
      "  anim.each do |anim|",
      "    anim.inside",
      "  end",
      "  anim.outside",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const inside = r.resolveLocal(uri, at(src, 2, "anim"), "anim");
    assertEquals(inside?.role, "block parameter");
    assertEquals(inside?.node.startPosition.row, 1);
    const outside = r.resolveLocal(uri, at(src, 4, "anim"), "anim");
    assertEquals(outside?.role, "parameter");
    assertEquals(outside?.node.startPosition.row, 0);
  });

  it("resolves ||= and mass assignment as locals, not the shadowed block", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def use",
      "  hero ||= 1",
      "  left, right = 1, 2",
      "  hero.each do |hero|",
      "    hero.inside",
      "  end",
      "  hero.outside",
      "  left.later",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const inside = r.resolveLocal(uri, at(src, 4, "hero"), "hero");
    assertEquals(inside?.role, "block parameter");
    const outside = r.resolveLocal(uri, at(src, 6, "hero"), "hero");
    assertEquals(outside?.role, "local variable");
    assertEquals(outside?.node.startPosition.row, 1);
    const mass = r.resolveLocal(uri, at(src, 7, "left"), "left");
    assertEquals(mass?.role, "local variable");
    assertEquals(mass?.node.startPosition.row, 2);
    assertEquals(
      r.localsInScope(uri, at(src, 6, "hero")).sort(),
      ["hero", "left", "right"],
    );
  });
});

describe("Resolver.namespaceIndex", () => {
  it("indexes qualified classes/modules, skipping methods, first-wins", () => {
    const { resolver } = setup();
    const ns = resolver.namespaceIndex();
    assert(ns.has("Game"));
    assert(ns.has("Game::Player"));
    assert(ns.has("Game::Entity"));
    // Methods are excluded.
    assert(!ns.has("Game::Player::move"));
    assert(!ns.has("Game::Player::compute"));
    assertEquals(ns.get("Game::Player")!.superclass, "Entity");
  });

  it("caches against the workspace generation", () => {
    const { ws, resolver } = setup();
    const first = resolver.namespaceIndex();
    assert(first === resolver.namespaceIndex());
    ws.indexFile(uri, "class Fresh\nend\n");
    const rebuilt = resolver.namespaceIndex();
    assert(rebuilt !== first);
    assert(rebuilt.has("Fresh"));
    assert(!rebuilt.has("Game"));
  });
});

describe("Resolver.resolveConstName / resolveConst", () => {
  it("walks outward from the container namespace", () => {
    const { resolver } = setup();
    assertEquals(
      resolver.resolveConstName("Entity", "Game::Player"),
      "Game::Entity",
    );
    assertEquals(resolver.resolveConstName("Player", "Game"), "Game::Player");
  });

  it("returns null for an unknown constant", () => {
    const { resolver } = setup();
    assertEquals(resolver.resolveConstName("Nope", "Game"), null);
    assertEquals(resolver.resolveConst("Nope", "Game"), null);
  });

  it("finds A::B in A's ancestors, never at top level", () => {
    // Ruby 3.4: Game::Enemy::LIMIT -> 9, UsesMix::MC -> 5, Kid::Inner::DEEP
    // -> 4, Plain::TOP / Plain::OBJ / Mixc::TOP -> NameError.
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Object; OBJ = 1; end",
        "TOP = 2",
        "module Game",
        "  class Player; LIMIT = 9; end",
        "  class Enemy < Player; end",
        "end",
        "module Mixc",
        "  MC = 5",
        "  class Inner; DEEP = 4; end",
        "end",
        "class UsesMix; include Mixc; end",
        "class Plain < Object; end",
        "class Pre; prepend Mixc; end",
        // A mixin named through an inherited constant: building the
        // ancestors resolves it, which must not walk them again.
        "class Kid < UsesMix; include Kid::Inner; end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    const at = (path: string) => r.resolveConstName(path, [""]);
    assertEquals(at("Game::Enemy::LIMIT"), "Game::Player::LIMIT");
    assertEquals(at("::Game::Enemy::LIMIT"), "Game::Player::LIMIT");
    assertEquals(at("UsesMix::MC"), "Mixc::MC");
    assertEquals(at("UsesMix::Inner::DEEP"), "Mixc::Inner::DEEP");
    assertEquals(at("Pre::MC"), "Mixc::MC");
    assertEquals(at("Plain::OBJ"), null);
    assertEquals(at("Plain::TOP"), null);
    assertEquals(at("Mixc::TOP"), null);
    assertEquals(at("Game::Enemy::Nope"), null);
    // The head is a bare constant from where it is written.
    assertEquals(
      r.resolveConstName("Enemy::LIMIT", ["Game"]),
      "Game::Player::LIMIT",
    );
    assertEquals(r.ancestors("Kid")[0], "Kid");
  });

  it("resolveConst returns the matching Def", () => {
    const { resolver } = setup();
    const def = resolver.resolveConst("Entity", "Game::Player");
    assert(def);
    assertEquals(def.kind, "class");
    assertEquals(def.container, "Game");
  });
});

describe("Resolver.lexicalScopes — compact and block nesting", () => {
  // Ruby: a compact `class Game::Enemy` opens one scope, so a bare constant
  // there is looked up in Game::Enemy, its ancestors, then top level — never
  // in Game. Block form opens one scope per keyword.
  const SRC = [
    "module Game", // 0
    "  class Player; end", // 1
    "  class Base; end", // 2
    "  module Tools; class Kit; end; end", // 3
    "  class Enemy < Player", // 4
    "    def a; Player; end", // 5
    "  end", // 6
    "end", // 7
    "class Player; end", // 8
    "class Game::Enemy", // 9
    "  def b; Player; end", // 10
    "end", // 11
    "module Game", // 12
    "  class Tools::Kit", // 13
    "    def c; Player; end", // 14
    "  end", // 15
    "end", // 16
    "module Mixin; class Helper; end; end", // 17
    "class Game::Boss < Game::Base", // 18
    "  include Mixin", // 19
    "  def d; Helper; Player; end", // 20
    "end", // 21
  ].join("\n");
  const nodeAt = (ws: Workspace, line: number, needle: string) =>
    ws.fileTree(uri)!.rootNode.descendantForPosition({
      row: line,
      column: SRC.split("\n")[line].indexOf(needle) + 1,
    })!;
  const build = () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, SRC);
    return { ws, r: new Resolver(ws) };
  };

  it("opens one scope per class or module keyword", () => {
    const { ws, r } = build();
    assertEquals(r.lexicalScopes(nodeAt(ws, 5, "Player")), [
      "Game::Enemy",
      "Game",
    ]);
    assertEquals(r.lexicalScopes(nodeAt(ws, 10, "Player")), ["Game::Enemy"]);
    assertEquals(r.lexicalScopes(nodeAt(ws, 14, "Player")), [
      "Game::Tools::Kit",
      "Game",
    ]);
  });

  it("resolves a bare constant by cref, then ancestors, then top level", () => {
    const { ws, r } = build();
    const at = (line: number, needle: string, word = needle) =>
      r.resolveConstName(word, r.lexicalScopes(nodeAt(ws, line, needle)));
    assertEquals(at(5, "Player"), "Game::Player");
    // Ruby (`ruby r1.rb`): compact `class Game::Enemy` sees ::Player.
    assertEquals(at(10, "Player"), "Player");
    // `module Game; class Tools::Kit` scopes are Game::Tools::Kit, then Game.
    assertEquals(at(14, "Player"), "Game::Player");
    // A mixin's constant is reached through the ancestors of the innermost
    // scope, before top level.
    assertEquals(at(20, "Helper"), "Mixin::Helper");
    assertEquals(at(20, "Player"), "Player");
  });

  it("reads mixins and superclasses in `module A::B` by its real cref", () => {
    // Ruby (`ruby`): in `module A::B; class C`, `include X` and `< Base` are
    // looked up in A::B::C (mixins only), A::B, then top level, never in A.
    // Block form `module A; module B` also searches A.
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module X; def top; end; end",
        "class Base; end",
        "module A",
        "  module X; def in_a; end; end",
        "  class Base; end",
        "  module B; end",
        "end",
        "module A::B",
        "  class C < Base",
        "    include X",
        "    extend X",
        "  end",
        "end",
        "module A; module B",
        "  class E < Base",
        "    include X",
        "  end",
        "end; end",
        "module A::B",
        "  module Y; end",
        "  class G",
        "    include Y",
        "  end",
        "end",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("A::B::C"), ["A::B::C", "X", "Base"]);
    assertEquals(
      r.methodsOf("A::B::C", { singleton: true }).map((m) => m.name),
      ["top"],
    );
    assertEquals(r.ancestors("A::B::E"), ["A::B::E", "A::X", "A::Base"]);
    assertEquals(r.ancestors("A::B::G"), ["A::B::G", "A::B::Y"]);
  });

  it("keeps a reopen's superclass cref with the superclass it copies", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Base; end",
        "module A",
        "  class Base; end",
        "  module B; class K; end; end",
        "end",
        "module A::B",
        "  class K < Base; end",
        "end",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("A::B::K"), ["A::B::K", "Base"]);
  });

  it("reads a compact class's superclass and mixins outside Game", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Game",
        "  class Player; def inner; end; end",
        "  module Walk; def inner_walk; end; end",
        "end",
        "class Player; def outer; end; end",
        "module Walk; def outer_walk; end; end",
        "class Game::Enemy < Player",
        "  include Walk",
        "end",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Game::Enemy"), ["Game::Enemy", "Walk", "Player"]);
  });

  it("a superclass name is not looked up inside its own class", () => {
    const { ws, r } = build();
    assertEquals(r.lexicalScopes(nodeAt(ws, 4, "Player")), ["Game"]);
    assertEquals(r.lexicalScopes(nodeAt(ws, 9, "Enemy")), []);
  });
});

describe("Resolver.contextCandidates", () => {
  it("prefers the enclosing class", () => {
    const { ws, resolver } = setup();
    const found = ws.defs.get("compute")!;
    assertEquals(found.length, 2);
    const hits = resolver.contextCandidates(
      uri,
      at(FIXTURE, 4, "compute"),
      found,
    )!;
    assertEquals(hits.length, 1);
    assertEquals(hits[0].container, "Game::Player");
  });

  it("walks the superclass chain when the enclosing class misses", () => {
    const { ws, resolver } = setup();
    const found = ws.defs.get("render")!;
    // render is defined only in Entity; call site is inside Player.
    const hits = resolver.contextCandidates(
      uri,
      at(FIXTURE, 6, "dx"),
      found,
    )!;
    assertEquals(hits.length, 1);
    assertEquals(hits[0].container, "Game::Entity");
  });

  it("falls back to same-file defs at top level", () => {
    const ws = new Workspace(ruby);
    const a = "file:///w/a.rb";
    const b = "file:///w/b.rb";
    ws.indexFile(a, "def helper\nend\nhelper\n");
    ws.indexFile(b, "def helper\nend\n");
    const resolver = new Resolver(ws);
    const found = ws.defs.get("helper")!;
    assertEquals(found.length, 2);
    const hits = resolver.contextCandidates(
      a,
      { line: 2, character: 0 },
      found,
    )!;
    assertEquals(hits.length, 1);
    assertEquals(hits[0].uri, a);
  });

  it("returns null when no tier hits", () => {
    const ws = new Workspace(ruby);
    const a = "file:///w/a.rb";
    const b = "file:///w/b.rb";
    ws.indexFile(a, "puts 1\n");
    ws.indexFile(b, "def helper\nend\n");
    const resolver = new Resolver(ws);
    const found = ws.defs.get("helper")!;
    assertEquals(
      resolver.contextCandidates(a, { line: 0, character: 0 }, found),
      null,
    );
  });
});

// Identity lookup: methodsOf returns the same Def objects stored in the index.
const nameOfDef = (ws: Workspace, def: Def) => {
  for (const [name, locs] of ws.defs) if (locs.includes(def)) return name;
  return null;
};

// First call whose method name is `method`, returning its receiver node.
const receiverOf = (ws: Workspace, u: string, method: string): Node => {
  let found: Node | null = null;
  const walk = (n: Node) => {
    if (found) return;
    if (n.type === "call" && n.childForFieldName("method")?.text === method) {
      found = n.childForFieldName("receiver");
      return;
    }
    for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i)!);
  };
  walk(ws.fileTree(u)!.rootNode);
  return found!;
};

describe("Resolver.methodsOf", () => {
  const OBJ = [
    "module Game", // 0
    "  class Entity", // 1
    "    def base_move", // 2
    "    end", // 3
    "    def self.spawn", // 4
    "    end", // 5
    "  end", // 6
    "  class Player < Entity", // 7
    "    def dash", // 8
    "    end", // 9
    "    def self.build", // 10
    "    end", // 11
    "  end", // 12
    "end", // 13
  ].join("\n");

  it("walks the superclass chain, nearest class first", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, OBJ);
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("Game::Player").map((d) => nameOfDef(ws, d)),
      ["dash", "base_move"],
    );
  });

  it("returns singleton methods separately, chain included", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, OBJ);
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("Game::Player", { singleton: true }).map((d) =>
        nameOfDef(ws, d)
      ),
      ["build", "spawn"],
    );
  });

  it("is cycle-safe when superclasses reference each other", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      "class A < B\n  def a\n  end\nend\nclass B < A\n  def b\n  end\nend\n",
    );
    const r = new Resolver(ws);
    // Terminates; visits each class once.
    assertEquals(r.methodsOf("A").map((d) => nameOfDef(ws, d)).sort(), [
      "a",
      "b",
    ]);
  });

  it("returns nothing for an unknown class", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "class A\nend\n");
    assertEquals(new Resolver(ws).methodsOf("Nope"), []);
  });

  it("resolves an unqualified superclass from the subclass's namespace", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Game", // 0
        "  class Entity", // 1
        "    def base_move", // 2
        "    end", // 3
        "  end", // 4
        "  module Ui", // 5
        "    class Widget < Entity", // 6
        "      def draw", // 7
        "      end", // 8
        "    end", // 9
        "  end", // 10
        "end", // 11
      ].join("\n"),
    );
    const r = new Resolver(ws);
    // `Entity` is written bare inside Game::Ui but lives at Game::Entity;
    // #superclassOf must resolve it from the subclass's enclosing namespace.
    assertEquals(
      r.methodsOf("Game::Ui::Widget").map((d) => nameOfDef(ws, d)),
      ["draw", "base_move"],
    );
  });

  it("inherits through a parenthesized path in the superclass", () => {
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
        "class Foo < (Bar)::Baz",
        "  def own",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.methodsOf("Foo").map((d) => nameOfDef(ws, d)), [
      "own",
      "from_baz",
    ]);
  });

  it("inherits through a superclass written with a space before ::", () => {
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
        "class Foo < (Bar) ::Baz",
        "  def own",
        "  end",
        "end",
        "class Qux < ((Bar)) ::Baz",
        "  def own_q",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.methodsOf("Foo").map((d) => nameOfDef(ws, d)), [
      "own",
      "from_baz",
    ]);
    assertEquals(r.methodsOf("Qux").map((d) => nameOfDef(ws, d)), [
      "own_q",
      "from_baz",
    ]);
  });

  it("inherits through (Foo::Bar) ::Baz", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Foo",
        "  class Bar",
        "    def from_bar",
        "    end",
        "    class Baz",
        "      def from_baz",
        "      end",
        "    end",
        "  end",
        "end",
        "class Host < (Foo::Bar) ::Baz",
        "  def own",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.methodsOf("Host").map((d) => nameOfDef(ws, d)), [
      "own",
      "from_baz",
    ]);
  });

  it("inherits through (((Foo::Bar)) ::Baz)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Foo",
        "  class Bar",
        "    def from_bar",
        "    end",
        "    class Baz",
        "      def from_baz",
        "      end",
        "    end",
        "  end",
        "end",
        "class Host < (((Foo::Bar)) ::Baz)",
        "end",
        "class Host2 < ((Foo::Bar) ::Baz)",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(ws.defs.get("Host")![0].superclass, "Foo::Bar::Baz");
    assertEquals(r.methodsOf("Host").map((d) => d.name), ["from_baz"]);
    assertEquals(ws.defs.get("Host2")![0].superclass, "Foo::Bar::Baz");
    assertEquals(r.methodsOf("Host2").map((d) => d.name), ["from_baz"]);
  });

  it("inherits the last statement inside the superclass parentheses", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Foo",
        "  def from_foo",
        "  end",
        "end",
        "class Baz",
        "  def from_baz",
        "  end",
        "end",
        "class Host < (((Foo))",
        "::Baz)",
        "end",
        "class HostSemi < ((Foo); ::Baz)",
        "end",
        "class HostJoin < ((Foo) ::Bar; ::Baz)",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(ws.defs.get("Host")![0].superclass, "::Baz");
    assertEquals(r.methodsOf("Host").map((d) => d.name), ["from_baz"]);
    assertEquals(ws.defs.get("HostSemi")![0].superclass, "::Baz");
    assertEquals(r.methodsOf("HostSemi").map((d) => d.name), ["from_baz"]);
    assertEquals(ws.defs.get("HostJoin")![0].superclass, "::Baz");
    assertEquals(r.methodsOf("HostJoin").map((d) => d.name), ["from_baz"]);
  });

  it("mixes in an included module's instance methods (include)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      "file:///m/mods.rb",
      "module Movable\n  def move\n  end\nend\n",
    );
    ws.indexFile(
      uri,
      "class Base\n  def base_m\n  end\nend\n" +
        "class Entity < Base\n  include Movable\n  def tick\n  end\nend\n",
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Entity"), ["Entity", "Movable", "Base"]);
    assertEquals(
      r.methodsOf("Entity").map((d) => nameOfDef(ws, d)),
      ["tick", "move", "base_m"],
    );
  });

  it("resolves an included module by the class body's lexical scope", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Game",
        "  module Movable",
        "    def move",
        "    end",
        "  end",
        "  class Entity",
        "    include Movable", // bare `Movable` -> Game::Movable
        "    def tick",
        "    end",
        "  end",
        "end",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Game::Entity"), [
      "Game::Entity",
      "Game::Movable",
    ]);
  });

  it("unions includes across files that reopen the class", () => {
    const ws = new Workspace(ruby);
    ws.indexFile("file:///m/a.rb", "module A\n  def a\n  end\nend\n");
    ws.indexFile("file:///m/b.rb", "module B\n  def b\n  end\nend\n");
    ws.indexFile("file:///m/c1.rb", "class C\n  include A\nend\n");
    ws.indexFile("file:///m/c2.rb", "class C\n  include B\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.ancestors("C").sort(), ["A", "B", "C"]);
  });

  it("adds an extended module's instance methods as singleton methods (extend)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      "file:///m/s.rb",
      "module Serializable\n  def to_h\n  end\nend\n",
    );
    ws.indexFile(
      uri,
      "class Registry\n  extend Serializable\n  def self.reset\n  end\nend\n",
    );
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("Registry", { singleton: true }).map((d) => nameOfDef(ws, d)),
      ["reset", "to_h"],
    );
    // extend does not touch the instance side.
    assertEquals(r.methodsOf("Registry"), []);
  });

  it("walks includes and extends last to first", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module A",
        "  def build",
        "  end",
        "  def from_a",
        "  end",
        "end",
        "module B",
        "  def build",
        "  end",
        "  def from_b",
        "  end",
        "end",
        "class C",
        "  include A",
        "  include B",
        "  extend A",
        "  extend B",
        "  def own",
        "  end",
        "  def self.own_s",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.ancestors("C"), ["C", "B", "A"]);
    // A second call must not flip a cached mixin list.
    assertEquals(r.ancestors("C"), ["C", "B", "A"]);
    assertEquals(r.nearestMethod("C", "build")?.container, "B");
    assertEquals(r.nearestMethod("C", "build", true)?.container, "B");
    assertEquals(
      r.methodsOf("C").map((d) => nameOfDef(ws, d)),
      ["own", "build", "from_b", "build", "from_a"],
    );
    assertEquals(
      r.methodsOf("C", { singleton: true }).map((d) => nameOfDef(ws, d)),
      ["own_s", "build", "from_b", "build", "from_a"],
    );
  });

  it("orders mixins the way Ruby's ancestors does", () => {
    // Ruby 3.4 (`ruby -e 'p K.ancestors'`) for each class below.
    const ws = new Workspace(ruby);
    const mods = ["A", "B", "M", "N", "In", "P", "Q"]
      .map((m) => `module ${m}\n  def m\n  end\nend`);
    ws.indexFile(
      uri,
      [
        ...mods,
        "module Out",
        "  include In",
        "end",
        "module Pre",
        "  prepend Q",
        "end",
        "class Pair", // include A, B is include B; include A
        "  include A, B",
        "end",
        "class Again",
        "  include M",
        "  include N",
        "  include M", // already there: does nothing
        "end",
        "class Late", // In is already mixed in; Out goes before it
        "  include In",
        "  include Out",
        "end",
        "class Base",
        "  include M",
        "end",
        "class Kid < Base", // Base already has M
        "  include M",
        "  include N",
        "end",
        "class Wrap",
        "  prepend P, Q",
        "end",
        "class Wrap2",
        "  prepend P",
        "  prepend Q",
        "  prepend P",
        "end",
        "class Deep",
        "  prepend Out",
        "  include Pre",
        "end",
        "",
      ].join("\n"),
    );
    // A class reopened in another file: its include is a later call.
    ws.indexFile("file:///workspace/b.rb", "class Pair\n  include M\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.ancestors("Pair"), ["Pair", "M", "A", "B"]);
    assertEquals(r.ancestors("Again"), ["Again", "N", "M"]);
    assertEquals(r.ancestors("Late"), ["Late", "Out", "In"]);
    assertEquals(r.ancestors("Kid"), ["Kid", "N", "Base", "M"]);
    assertEquals(r.ancestors("Wrap"), ["P", "Q", "Wrap"]);
    assertEquals(r.ancestors("Wrap2"), ["Q", "P", "Wrap2"]);
    assertEquals(r.ancestors("Deep"), ["Out", "In", "Deep", "Q", "Pre"]);
    // The nearest owner answers: dispatch follows the chain.
    assertEquals(r.nearestMethod("Again", "m")?.container, "N");
    assertEquals(r.nearestMethod("Wrap", "m")?.container, "P");
    // `Out` has no `m` of its own; the module it includes does.
    assertEquals(r.nearestMethod("Deep", "m")?.container, "In");
    // A prepended module answers before the class's own method.
    const own = new Workspace(ruby);
    own.indexFile(
      uri,
      "module P\n  def m\n  end\nend\nclass K\n  prepend P\n  def m\n  end\nend\n",
    );
    assertEquals(new Resolver(own).nearestMethod("K", "m")?.container, "P");
  });

  it("orders extends the way Ruby's singleton ancestors does", () => {
    // Ruby: `class S1; extend M; end; class S2 < S1; extend M, N; end`
    // gives `S2.singleton_class.ancestors` [#<Class:S2>, N, #<Class:S1>, M].
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module M",
        "  def m",
        "  end",
        "end",
        "module N",
        "  def m",
        "  end",
        "end",
        "class Pair",
        "  extend M, N",
        "end",
        "class S1",
        "  extend M",
        "  def self.s1",
        "  end",
        "end",
        "class S2 < S1",
        "  extend M, N",
        "  def self.s2",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.nearestMethod("Pair", "m", true)?.container, "M");
    assertEquals(
      r.methodsOf("S2", { singleton: true }).map((d) =>
        `${d.container}.${d.name}`
      ),
      ["S2.s2", "N.m", "S1.s1", "M.m"],
    );
  });

  it("treats include inside class << self as the class's extend", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module M",
        "  def from_m",
        "  end",
        "end",
        "module N",
        "  def from_n",
        "  end",
        "end",
        "class Host",
        "  class << self",
        "    include M",
        "    extend N",
        "  end",
        "  def self.keep",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(ws.defs.get("Host")![0].includes, undefined);
    assertEquals(ws.defs.get("Host")![0].extends, ["M"]);
    assertEquals(
      r.methodsOf("Host", { singleton: true }).map((d) => nameOfDef(ws, d)),
      ["keep", "from_m"],
    );
    assertEquals(r.methodsOf("Host"), []);
  });
});

describe("Resolver.receiverType — literal (rule 1)", () => {
  const cases: [string, string, string][] = [
    ["a = []", "a.each", "Array"],
    ["a = {}", "a.each", "Hash"],
    ["a = ''", "a.each", "String"],
    ["a = 5", "a.each", "Numeric"],
    ["a = :sym", "a.each", "Symbol"],
  ];
  for (const [assign, use, cls] of cases) {
    it(`${assign} -> ${cls}`, () => {
      const ws = new Workspace(ruby);
      ws.indexFile(uri, `def m\n  ${assign}\n  ${use}\nend\n`);
      const r = new Resolver(ws);
      assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), {
        class: cls,
        source: "literal",
      });
    });
  }

  it("a = 1.5 -> Numeric, marked as a Float", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  a = 1.5\n  a.each\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), {
      class: "Numeric",
      source: "literal",
      float: true,
    });
  });

  it("uses the nearest preceding assignment on reassignment", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  a = []\n  a = {}\n  a.each\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), {
      class: "Hash",
      source: "literal",
    });
  });

  it("returns null for an unassigned local", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  a.each\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), null);
  });

  it("exposes a hash literal's symbol keys (DragonRuby dot-access)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      'def m\n  a = { x: 1, :y => 2, "s" => 3 }\n  a.each\nend\n',
    );
    const r = new Resolver(ws);
    const g = r.receiverType(uri, receiverOf(ws, uri, "each"));
    assertEquals(g?.class, "Hash");
    // Symbol keys only; the string key "s" is not dot-accessible.
    assertEquals(g?.keys, ["x", "y"]);
  });

  it("types a local before a dangling dot", () => {
    // `h.` before `end` would parse as `h.end` and collapse the def. The
    // index parses with the dot blanked, so the receiver is a plain `h`.
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  h = { k: 1 }\n  h.\nend\n");
    const r = new Resolver(ws);
    const dot = ws.fileTree(uri)!.rootNode.descendantForPosition({
      row: 2,
      column: 2,
    })!;
    assertEquals(dot.type, "identifier");
    assertEquals(enclosingMethod(dot)?.type, "method");
    assertEquals(r.receiverType(uri, dot)?.class, "Hash");
    assertEquals(r.receiverType(uri, dot)?.keys, ["k"]);
  });
});

describe("Resolver.receiverType — new (rule 2)", () => {
  it("types `Klass.new` to the workspace class", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module App",
        "  class Anim",
        "  end",
        "  class S",
        "    def go",
        "      x = Anim.new",
        "      x.play",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play")), {
      class: "App::Anim",
      source: "new",
    });
  });

  it("types `(Klass).new` as Klass, not a custom @return on new", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class ZBase",
        "end",
        "class ZFactory",
        "  # @return [ZBase]",
        "  def self.new",
        "  end",
        "end",
        "def boot",
        "  x = (ZFactory).new",
        "  x.play",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play")), {
      class: "ZFactory",
      source: "new",
    });
  });

  it("returns null when the class isn't in the workspace", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  x = Unknown.new\n  x.play\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play")), null);
  });
});

describe("Resolver.receiverType — ivar (rule 3)", () => {
  it("types a consistently-assigned @ivar across the class body", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class C",
        "  def setup",
        "    @items = []",
        "  end",
        "  def run",
        "    @items.each",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), {
      class: "Array",
      source: "ivar",
    });
  });

  it("returns null when @ivar assignments conflict", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class C",
        "  def a",
        "    @v = []",
        "  end",
        "  def b",
        "    @v = {}",
        "  end",
        "  def c",
        "    @v.each",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), null);
  });

  it("returns null when any @ivar assignment is untypeable", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class C",
        "  def a",
        "    @v = []",
        "  end",
        "  def b",
        "    @v = build_it",
        "  end",
        "  def c",
        "    @v.each",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each")), null);
  });

  it("types an @ivar before a dangling dot, inside its class", () => {
    // `@players.` before `end` would parse as `@players.end` and turn the
    // class into an ERROR node. The blanked dot keeps `class Game`.
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      "class Game\n  def setup\n    @players = [{ n: 1 }]\n    @players.\n  end\nend\n",
    );
    const r = new Resolver(ws);
    const dot = ws.fileTree(uri)!.rootNode.descendantForPosition({
      row: 3,
      column: 4,
    })!;
    assertEquals(dot.type, "instance_variable");
    assertEquals(r.enclosingNamespace(dot), "Game");
    assertEquals(r.receiverType(uri, dot)?.class, "Array");
  });

  it("ignores ivar assignments that live only in a nested class", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class Animation",
        "end",
        "class Outer",
        "  def set",
        "    @anim = Animation.new",
        "    @@anim = Animation.new",
        "  end",
        "  class Inner",
        "    def set",
        "      @anim = []",
        "      @@anim = []",
        "    end",
        "    def use",
        "      @anim.inner_each",
        "      @@anim.inner_c_each",
        "    end",
        "  end",
        "  def use",
        "    @anim.outer_play",
        "    @@anim.outer_c_play",
        "  end",
        "end",
        "class OnlyInner",
        "  class Inner",
        "    def set",
        "      @anim = Animation.new",
        "      @@anim = Animation.new",
        "    end",
        "  end",
        "  def use",
        "    @anim.missing_outer",
        "    @@anim.missing_c_outer",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "outer_play")), {
      class: "Animation",
      source: "ivar",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "outer_c_play")), {
      class: "Animation",
      source: "ivar",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "inner_each")), {
      class: "Array",
      source: "ivar",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "inner_c_each")), {
      class: "Array",
      source: "ivar",
    });
    assertEquals(
      r.receiverType(uri, receiverOf(ws, uri, "missing_outer")),
      null,
    );
    assertEquals(
      r.receiverType(uri, receiverOf(ws, uri, "missing_c_outer")),
      null,
    );
  });
});

describe("Resolver.receiverType — assignment shapes", () => {
  const anim = [
    "class Animation",
    "  def play",
    "  end",
    "end",
    "class Sidebar",
    "  def slide",
    "  end",
    "end",
    "",
  ];

  it("types +=, ||=, &&=, and @type on operator assignment", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        ...anim,
        "class Scene",
        "  # @param [Animation] anim",
        "  def plus(anim)",
        "    anim += 1",
        "    anim.after_plus",
        "  end",
        "  def ops",
        "    # @type [Animation]",
        "    hero ||= something_untyped",
        "    hero.play_op",
        "    # @type [Animation] hero",
        "    other &&= Animation.new",
        "    other.nope_op",
        "    @bag ||= []",
        "    @bag.each_bag",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "after_plus")), {
      class: "Numeric",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play_op")), {
      class: "Animation",
      source: "yard",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "nope_op")), {
      class: "",
      source: "yard",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each_bag")), {
      class: "Array",
      source: "ivar",
    });
  });

  it("ends a param on mass assignment and applies a named @type to one name", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        ...anim,
        "class Scene",
        "  # @param [Animation] anim",
        "  def mass(anim)",
        "    anim.before_mass",
        "    anim, other = 1, 2",
        "    anim.after_mass",
        "  end",
        "  def typed",
        "    # @type [Animation] x",
        "    x, y = something_untyped",
        "    x.play_named",
        "    y.nope_named",
        "    # @type [Animation]",
        "    a, b = something_untyped",
        "    a.nope_unnamed",
        "    # @type [Animation] z",
        "    p, q = Animation.new",
        "    p.nope_mismatch",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "before_mass")), {
      class: "Animation",
      source: "yard",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "after_mass")), {
      class: "Numeric",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play_named")), {
      class: "Animation",
      source: "yard",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "nope_named")), {
      class: "",
      source: "yard",
    });
    assertEquals(
      r.receiverType(uri, receiverOf(ws, uri, "nope_unnamed")),
      null,
    );
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "nope_mismatch")), {
      class: "",
      source: "yard",
    });
  });

  it("unwraps parentheses around a receiver and an assignment RHS", () => {
    const ws = new Workspace(ruby);
    const src = [
      ...anim,
      "def m",
      "  anim = Animation.new",
      "  (anim).play",
      "  ((anim)).play_double",
      "  x = (Animation.new)",
      "  x.play_rhs",
      "  y = ([])",
      "  y.each_y",
      "  z = (([]))",
      "  z.each_z",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const guess = { class: "Animation", source: "new" as const };
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play")), guess);
    assertEquals(
      r.receiverType(uri, receiverOf(ws, uri, "play_double")),
      guess,
    );
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "play_rhs")), guess);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each_y")), {
      class: "Array",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "each_z")), {
      class: "Array",
      source: "literal",
    });
    let paren: Node | null = null;
    const walk = (n: Node) => {
      if (paren) return;
      if (!n.isNamed && n.text === ")" && n.parent?.text === "(anim)") {
        paren = n;
        return;
      }
      for (let i = 0; i < n.childCount; i++) walk(n.child(i)!);
    };
    walk(ws.fileTree(uri)!.rootNode);
    assert(paren);
    assertEquals(r.receiverType(uri, paren), guess);
  });

  it("types a block parameter from assignments inside the block only", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        ...anim,
        "class Scene",
        "  # @param [Animation] anim",
        "  def shadow(anim)",
        "    anim.each do |anim|",
        "      anim.inside",
        "      anim = Sidebar.new",
        "      anim.blocked",
        "    end",
        "    anim.after_block",
        "  end",
        "  # @param [Animation] anim",
        "  def leaks(anim)",
        "    anim.each do |other|",
        "      anim.before_leak",
        "      anim = something_untyped",
        "      anim.after_leak",
        "    end",
        "    anim.later",
        "  end",
        "  def rebind",
        "    anim = Animation.new",
        "    anim.each do |anim|",
        "      anim.outer_hidden",
        "    end",
        "    anim.outer_kept",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "inside")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "blocked")), {
      class: "Sidebar",
      source: "new",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "after_block")), {
      class: "Animation",
      source: "yard",
    });
    // The block may run twice, and then finds what it assigned.
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "before_leak")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "after_leak")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "later")), null);
    assertEquals(
      r.receiverType(uri, receiverOf(ws, uri, "outer_hidden")),
      null,
    );
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "outer_kept")), {
      class: "Animation",
      source: "new",
    });
  });
});

describe("Resolver.receiverType — return dispatch (rule 4)", () => {
  const FRAME = [
    "module App", // 0
    "  class UI", // 1
    "    def view", // 2
    "    end", // 3
    "  end", // 4
    "  class Camera", // 5
    "    # @return [UI]", // 6
    "    def ui", // 7
    "    end", // 8
    "  end", // 9
    "  class Scene", // 10
    "    def tick", // 11
    "      camera.ui.view", // 12
    "    end", // 13
    "  end", // 14
    "end", // 15
  ].join("\n");

  it("types `recv.meth` via a uniquely-named method's @return", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, FRAME);
    const r = new Resolver(ws);
    // receiver of `.view` is the `camera.ui` call.
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "view")), {
      class: "App::UI",
      source: "return",
    });
  });

  it("does not dispatch when two methods share the name", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module App",
        "  class UI",
        "    def view",
        "    end",
        "  end",
        "  class A",
        "    # @return [UI]",
        "    def ui",
        "    end",
        "  end",
        "  class B",
        "    # @return [UI]",
        "    def ui",
        "    end",
        "  end",
        "  class Scene",
        "    def tick",
        "      camera.ui.view",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "view")), null);
  });

  it("does not dispatch a two-hop chain (nested return typing is barred)", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module App",
        "  class X",
        "    def leaf",
        "    end",
        "  end",
        "  class Y",
        "    def leaf",
        "    end",
        "  end",
        "  class S",
        "    def go",
        "      a.mid.leaf",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    // `leaf` is ambiguous, and typing `a.mid` would need a second return hop.
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "leaf")), null);
  });

  it("disambiguates a shared name via the receiver's own type", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module App",
        "  class UI",
        "    def view",
        "    end",
        "  end",
        "  class Camera",
        "    # @return [UI]",
        "    def ui",
        "    end",
        "  end",
        "  class Other",
        "    # @return [Nope]",
        "    def ui",
        "    end",
        "  end",
        "  class Scene",
        "    def tick",
        "      cam = Camera.new",
        "      cam.ui.view",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    // `ui` is ambiguous globally, but `cam` types to Camera (rule 2), which
    // owns exactly one `ui`.
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "view")), {
      class: "App::UI",
      source: "return",
    });
  });
});

describe("Resolver.sameMethodLiteral", () => {
  const methodNode = (ws: Workspace, u: string): Node => {
    let found: Node | null = null;
    const walk = (n: Node) => {
      if (found) return;
      if (n.type === "method") {
        found = n;
        return;
      }
      for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i)!);
    };
    walk(ws.fileTree(u)!.rootNode);
    return found!;
  };

  it("returns the single unreassigned literal hash", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0, y: 0 }\n  use(p)\nend\n");
    const r = new Resolver(ws);
    const rhs = r.sameMethodLiteral(methodNode(ws, uri), "p");
    assert(rhs);
    assertEquals(rhs.type, "hash");
  });

  it("returns null when the local is reassigned", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  p = { y: 1 }\n  use(p)\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.sameMethodLiteral(methodNode(ws, uri), "p"), null);
  });

  it("returns null on element-assignment mutation", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  p[:y] = 1\n  use(p)\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.sameMethodLiteral(methodNode(ws, uri), "p"), null);
  });

  it("returns null on a bang or store mutating call", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  p.merge!(q)\nend\n");
    const r1 = new Resolver(ws);
    assertEquals(r1.sameMethodLiteral(methodNode(ws, uri), "p"), null);

    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  p.store(:y, 1)\nend\n");
    const r2 = new Resolver(ws);
    assertEquals(r2.sameMethodLiteral(methodNode(ws, uri), "p"), null);
  });

  it("returns null on `p.y = 1`, `update` and the like", () => {
    for (
      const line of [
        "p.y = 1",
        "p.y ||= 1",
        "p.update(y: 1)",
        "p.replace(q)",
        "p.delete(:x)",
      ]
    ) {
      const ws = new Workspace(ruby);
      ws.indexFile(uri, `def m\n  p = { x: 0 }\n  ${line}\n  use(p)\nend\n`);
      assertEquals(
        new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p"),
        null,
        line,
      );
    }
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  q.y = p.x\n  use(p)\nend\n");
    const rhs = new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p");
    assertEquals(rhs?.type, "hash", "a write to another");
  });

  it("returns null for a non-literal RHS", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = build\n  use(p)\nend\n");
    const r = new Resolver(ws);
    assertEquals(r.sameMethodLiteral(methodNode(ws, uri), "p"), null);
  });

  it("returns null after += or a mass assignment of the name", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  p += { y: 1 }\nend\n");
    assertEquals(
      new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p"),
      null,
    );
    ws.indexFile(uri, "def m\n  p = { x: 0 }\n  a, p = 1, 2\nend\n");
    assertEquals(
      new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p"),
      null,
    );
  });

  it("keeps the outer literal when a block parameter shadows the name", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      "def m\n  p = { x: 0 }\n  each do |p|\n    p = []\n    p.merge!(q)\n  end\nend\n",
    );
    const rhs = new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p");
    assertEquals(rhs?.type, "hash");
    ws.indexFile(
      uri,
      "def m\n  p = { x: 0 }\n  each do\n    p += { y: 1 }\n  end\nend\n",
    );
    assertEquals(
      new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p"),
      null,
    );
  });

  it("keeps the outer literal when a lambda parameter shadows the name", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      "def m\n  p = { x: 0 }\n  ->(p) { p = []\n    p[:y] = 1 }\nend\n",
    );
    assertEquals(
      new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p")?.type,
      "hash",
    );
    ws.indexFile(
      uri,
      "def m\n  p = { x: 0 }\n  -> { p = [] }\nend\n",
    );
    assertEquals(
      new Resolver(ws).sameMethodLiteral(methodNode(ws, uri), "p"),
      null,
    );
  });
});

describe("Resolver locals — blocks, lambdas, and bodies", () => {
  const rowOf = (src: string, exact: string) =>
    src.split("\n").findIndex((l) => l.includes(exact));

  it("does not offer a block parameter before or after its block", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def m",
      "  list = []",
      "  marker",
      "  list.each do |item|",
      "    item.inside_m",
      "  end",
      "  after",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "marker"), "marker")).sort(),
      [
        "list",
      ],
    );
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "item.inside_m"), "item")).sort(),
      ["item", "list"],
    );
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "after"), "after")).sort(),
      [
        "list",
      ],
    );
  });

  it("keeps a numbered parameter inside its block only", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def m",
      "  list.each do",
      '    _1 = "s"',
      "    _1.num_in",
      "  end",
      "  list.each { _1.num_inner }",
      "  bare",
      "  _1.num_out",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assert(
      r.localsInScope(uri, at(src, rowOf(src, "_1.num_in"), "_1")).includes(
        "_1",
      ),
    );
    assert(
      r.localsInScope(uri, at(src, rowOf(src, "_1.num_inner"), "_1")).includes(
        "_1",
      ),
    );
    assert(
      !r.localsInScope(uri, at(src, rowOf(src, "bare"), "bare")).includes("_1"),
    );
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "_1.num_out"), "_1")).includes(
        "_1",
      ),
      false,
    );
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "num_in")), {
      class: "String",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "num_out")), null);
    const inside = r.resolveLocal(
      uri,
      at(src, rowOf(src, "_1.num_in"), "_1"),
      "_1",
    );
    assertEquals(inside?.role, "block parameter");
    assertEquals(
      r.resolveLocal(uri, at(src, rowOf(src, "_1.num_out"), "_1"), "_1"),
      null,
    );
  });

  it("does not let a lambda parameter retype the outer local", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def m",
      "  lamx = []",
      "  ->(lamx) {",
      '    lamx = "s"',
      "    lamx.lam_in",
      "  }",
      "  lamx.lam_out",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "lam_in")), {
      class: "String",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "lam_out")), {
      class: "Array",
      source: "literal",
    });
    const inside = r.resolveLocal(
      uri,
      at(src, rowOf(src, "lamx.lam_in"), "lamx"),
      "lamx",
    );
    assertEquals(inside?.role, "block parameter");
    assertEquals(inside?.node.startPosition.row, rowOf(src, "->(lamx)"));
    const outside = r.resolveLocal(
      uri,
      at(src, rowOf(src, "lamx.lam_out"), "lamx"),
      "lamx",
    );
    assertEquals(outside?.role, "local variable");
    assertEquals(outside?.node.startPosition.row, rowOf(src, "lamx = []"));
  });

  it("sees a program or class-body assignment inside a later branch", () => {
    const ws = new Workspace(ruby);
    const src = [
      "x = []",
      "y = {}",
      "if cond",
      "  x.then_m",
      "else",
      "  y.else_m",
      "end",
      "marker",
      "x.each do |item|",
      "  x.in_each",
      "end",
      "class Host",
      "  y = {}",
      "  def m",
      "    y = 1",
      "  end",
      "  class Inner",
      "    y = []",
      "  end",
      "  if cond",
      "    y.use_m",
      "  end",
      "  def later",
      "    y.inside_m",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "then_m")), {
      class: "Array",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "else_m")), {
      class: "Hash",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "in_each")), {
      class: "Array",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "use_m")), {
      class: "Hash",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "inside_m")), null);
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "marker"), "marker")).sort(),
      ["x", "y"],
    );
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "x.in_each"), "x")).sort(),
      ["item", "x", "y"],
    );
    assertEquals(
      r.localsInScope(uri, at(src, rowOf(src, "y.use_m"), "y")).sort(),
      ["y"],
    );
  });
});

describe("Resolver.receiverType — paren-less call", () => {
  const src = [
    "class Item",
    "  def draw",
    "  end",
    "end",
    "# @return [Item]",
    "def only_helper",
    "end",
    "def use_call",
    "  only_helper.draw_m",
    "  only_helper().draw_paren",
    "end",
    "def use_later",
    "  only_helper.draw_later",
    "  only_helper = []",
    "end",
    "def use_local",
    "  only_helper = []",
    "  only_helper.draw_arr",
    "end",
    "def use_param(only_helper)",
    "  only_helper.draw_param",
    "end",
    "",
  ].join("\n");

  it("uses @return when the name is not a local or parameter", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_m")), {
      class: "Item",
      source: "return",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_paren")), {
      class: "Item",
      source: "return",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_later")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_arr")), {
      class: "Array",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_param")), null);
  });
});

describe("Resolver — later def and absolute class", () => {
  it("uses a later def's @return, not an earlier attr_reader", () => {
    const ws = new Workspace(ruby);
    const src = [
      "class Item",
      "end",
      "class Unit",
      "  # @return [String]",
      "  attr_reader :hp",
      "  # @return [Item]",
      "  def hp",
      "  end",
      "  # @return [String]",
      "  attr_reader :mp",
      "  def mp",
      "  end",
      "end",
      "def use_unit",
      "  unit = Unit.new",
      "  unit.hp.draw_hp",
      "  unit.mp.draw_mp",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_hp")), {
      class: "Item",
      source: "return",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "draw_mp")), null);
  });

  it("sees class ::Foo inside a module as top-level Foo", () => {
    const ws = new Workspace(ruby);
    const src = [
      "module Game",
      "  class ::Foo",
      "    def ping",
      "      self.ping_m",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.enclosingNamespace(receiverOf(ws, uri, "ping_m")), "Foo");
    assertEquals(ws.defs.get("ping")![0].container, "Foo");
  });

  it("names a parenthesized class path and a spaced ::", () => {
    const ws = new Workspace(ruby);
    const src = [
      "class Bar",
      "  class Baz",
      "  end",
      "end",
      "class ((Bar))::Baz",
      "  def tick",
      "    self.extra",
      "  end",
      "end",
      "module Game",
      "  class :: Foo",
      "    def ping",
      "      self.ping_m",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "extra")),
      "Bar::Baz",
    );
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "ping_m")),
      "Foo",
    );
  });

  it("joins a constant written before a spaced ::", () => {
    const ws = new Workspace(ruby);
    const src = [
      "module Bar",
      "  module Baz",
      "    module Qux",
      "    end",
      "  end",
      "end",
      "module ((Bar)) ::Baz",
      "  def spaced",
      "    self.spaced_m",
      "  end",
      "end",
      "module ((Bar)) ::Baz::Qux",
      "  def spaced_q",
      "    self.spaced_q_m",
      "  end",
      "end",
      "module Game",
      "  class ((Bar)) ::Baz",
      "    def nested",
      "      self.nested_m",
      "    end",
      "  end",
      "  class Out",
      "    class Item",
      "    end",
      "  end",
      "  class ((::Out)) ::Item",
      "    def abs_item",
      "      self.abs_m",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "spaced_m")),
      "Bar::Baz",
    );
    assertEquals(ws.defs.get("spaced")![0].container, "Bar::Baz");
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "spaced_q_m")),
      "Bar::Baz::Qux",
    );
    assertEquals(ws.defs.get("spaced_q")![0].container, "Bar::Baz::Qux");
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "nested_m")),
      "Game::Bar::Baz",
    );
    assertEquals(ws.defs.get("nested")![0].container, "Game::Bar::Baz");
    assertEquals(
      r.enclosingNamespace(receiverOf(ws, uri, "abs_m")),
      "Out::Item",
    );
    assertEquals(ws.defs.get("abs_item")![0].container, "Out::Item");
  });
});

describe("Resolver.receiverType — percent, symbol, command, heredoc", () => {
  it("types the literal, including when it is the receiver", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def m",
      "  w = %w[a b]",
      "  w.wlocal",
      "  %w[a b].wcall",
      "  i = %i[a]",
      "  i.ilocal",
      "  %i[a].icall",
      "  r = %r/a/",
      "  r.rlocal",
      "  %r/a/.rcall",
      "  s = %s{a}",
      "  s.slocal",
      "  %s{a}.scall",
      "  x = %x{ls}",
      "  x.xlocal",
      "  %x{ls}.xcall",
      "  b = `ls`",
      "  b.blocal",
      "  `ls`.bcall",
      "  q = %q{a}",
      "  q.qlocal",
      "  %q{a}.qcall",
      "  qq = %Q{a}",
      "  qq.Qlocal",
      "  %Q{a}.Qcall",
      '  d = :"sym"',
      "  d.dlocal",
      '  :"sym".dcall',
      "  e = :'sym'",
      "  e.elocal",
      "  :'sym'.ecall",
      "  h = <<~EOF",
      "hello",
      "EOF",
      "  h.hlocal",
      '  t = <<"EOF"',
      "hi",
      "EOF",
      "  t.tlocal",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const expectLit = (method: string, cls: string, element?: string) => {
      const guess = r.receiverType(uri, receiverOf(ws, uri, method));
      assertEquals(guess?.element?.class, element);
      assertEquals([guess?.class, guess?.source], [cls, "literal"]);
      assertEquals(
        literalCoreClass(receiverOf(ws, uri, method.replace("local", "call"))),
        cls,
      );
    };
    expectLit("wlocal", "Array", "String");
    expectLit("ilocal", "Array", "Symbol");
    expectLit("rlocal", "Regexp");
    expectLit("slocal", "Symbol");
    expectLit("xlocal", "String");
    expectLit("blocal", "String");
    expectLit("qlocal", "String");
    expectLit("Qlocal", "String");
    expectLit("dlocal", "Symbol");
    expectLit("elocal", "Symbol");
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "hlocal")), {
      class: "String",
      source: "literal",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "tlocal")), {
      class: "String",
      source: "literal",
    });
  });
});

describe("Resolver — Factory.new and leading ::", () => {
  it("types Factory.new as an instance, ignoring @return on new", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "class ZBase",
        "  def shared",
        "  end",
        "end",
        "class ZOther",
        "  def other_m",
        "  end",
        "end",
        "class ZFactory < ZBase",
        "  # @return [ZOther]",
        "  def self.new",
        "  end",
        "  def draw",
        "  end",
        "  def self.build",
        "  end",
        "end",
        "def use",
        "  ZFactory.new.z_draw",
        "  x = ZFactory.new",
        "  x.z_play",
        "  Nope.new.z_missing",
        "  ::ZFactory.new.z_abs",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "z_draw")), {
      class: "ZFactory",
      source: "new",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "z_play")), {
      class: "ZFactory",
      source: "new",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "z_missing")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "z_abs")), {
      class: "ZFactory",
      source: "new",
    });
  });

  it("resolves a leading :: only from the root", () => {
    const { resolver } = setup();
    assertEquals(
      resolver.resolveConstName("::Game::Player", "Z"),
      "Game::Player",
    );
    assertEquals(
      resolver.resolveConstName("::Game::Player", "Game"),
      "Game::Player",
    );
    assertEquals(resolver.resolveConstName("::Missing", "Game"), null);
  });
});

describe("Resolver.receiverType — mixin ivars and superclass cvars", () => {
  it("reads an included module's ivar and a superclass cvar", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module Mixer",
        "  def setup",
        "    @mix = []",
        "  end",
        "end",
        "class Host",
        "  include Mixer",
        "  def use",
        "    @mix.mix_each",
        "  end",
        "  class Inner",
        "    def hide",
        "      @mix = {}",
        "    end",
        "  end",
        "end",
        "class Parent",
        "  def setup",
        "    @@count = {}",
        "  end",
        "end",
        "class Child < Parent",
        "  def use",
        "    @@count.count_each",
        "  end",
        "  class Nested",
        "    def hide",
        "      @@count = []",
        "    end",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "mix_each")), {
      class: "Array",
      source: "ivar",
    });
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "count_each")), {
      class: "Hash",
      source: "ivar",
    });
  });
});

describe("Resolver.methodsOf — extend walks included modules", () => {
  it("publishes an extended module's included instance methods", () => {
    const ws = new Workspace(ruby);
    ws.indexFile(
      uri,
      [
        "module ZA",
        "  def from_a",
        "  end",
        "  def self.not_s",
        "  end",
        "end",
        "module ZB",
        "  include ZA",
        "  def from_b",
        "  end",
        "end",
        "class ZC",
        "  extend ZB",
        "  def self.own_z",
        "  end",
        "end",
        "",
      ].join("\n"),
    );
    const r = new Resolver(ws);
    assertEquals(
      r.methodsOf("ZC", { singleton: true }).map((d) => nameOfDef(ws, d)),
      ["own_z", "from_b", "from_a"],
    );
    assertEquals(r.methodsOf("ZC"), []);
  });
});

describe("Resolver.receiverType — core and class self.new", () => {
  it("types Array.new, String.new, and Hash.new as those core classes", () => {
    const ws = new Workspace(ruby);
    const src = [
      "def tick",
      "  made = Array.new",
      "  made.each_here",
      "  text = String.new",
      "  text.up_here",
      "  bag = Hash.new",
      "  bag.key_here",
      "  Array.new.direct_each",
      "  (Array).new.paren_each",
      "  ::String.new.abs_up",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const got = (method: string) =>
      r.receiverType(uri, receiverOf(ws, uri, method));
    const want = { class: "Array", source: "new" as const };
    assertEquals(got("direct_each"), want);
    assertEquals(got("paren_each"), want);
    assertEquals(got("each_here"), want);
    assertEquals(got("abs_up"), { class: "String", source: "new" });
    assertEquals(got("up_here"), { class: "String", source: "new" });
    assertEquals(got("key_here"), { class: "Hash", source: "new" });
  });

  it("types self.new as the enclosing class when self is the class", () => {
    const ws = new Workspace(ruby);
    const src = [
      "class ZBase",
      "  def base_draw",
      "  end",
      "  def self.base_sing",
      "  end",
      "end",
      "class ZFactory < ZBase",
      "  def draw",
      "  end",
      "  def self.sing",
      "  end",
      "  def self.build",
      "    self.new.here",
      "    (self).new.paren_here",
      "  end",
      "  self.new.body_here",
      "  class << self",
      "    def eigen_m",
      "      self.new.eigen_here",
      "    end",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    const guess = { class: "ZFactory", source: "new" as const };
    for (const method of ["here", "paren_here", "body_here", "eigen_here"]) {
      assertEquals(r.receiverType(uri, receiverOf(ws, uri, method)), guess);
    }
  });

  it("does not borrow an unrelated new for instance or class self.new", () => {
    const ws = new Workspace(ruby);
    const src = [
      "class ZOther",
      "  # @return [ZOther]",
      "  def new",
      "  end",
      "end",
      "class ZFactory",
      "  def draw",
      "  end",
      "  def self.build",
      "    self.new.stolen",
      "  end",
      "  def inst",
      "    self.new.inst_stolen",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "inst_stolen")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "stolen")), {
      class: "ZFactory",
      source: "new",
    });
  });

  it("types (R7Game)::R7Host.new as R7Game::R7Host", () => {
    const ws = new Workspace(ruby);
    const src = [
      "module R7Game",
      "  class R7Host",
      "    def after_new",
      "    end",
      "  end",
      "end",
      "def tick",
      "  made = (R7Game)::R7Host.new",
      "  made.after_new",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "after_new")), {
      class: "R7Game::R7Host",
      source: "new",
    });
  });

  it("does not type A::(B)::C.new as the constant A::B::C", () => {
    const ws = new Workspace(ruby);
    const src = [
      "module R8A",
      "  def self.call(x)",
      "  end",
      "  module R8B",
      "    class R8C",
      "      def mid_new",
      "      end",
      "      def left_new",
      "      end",
      "    end",
      "  end",
      "end",
      "def tick",
      "  spot = R8A::(R8B)::R8C.new",
      "  spot.mid_new",
      "  left = (R8A)::R8B::R8C.new",
      "  left.left_new",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "mid_new")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "left_new")), {
      class: "R8A::R8B::R8C",
      source: "new",
    });
  });

  it("leaves an ivar untyped when the constructor does not name a class", () => {
    const ws = new Workspace(ruby);
    const src = [
      "class R7Sprite",
      "  def tick",
      "    @anim = R7Nope.new",
      "    @anim.nope_here",
      "    @mine = self.new",
      "    @mine.self_here",
      "  end",
      "end",
      "",
    ].join("\n");
    ws.indexFile(uri, src);
    const r = new Resolver(ws);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "nope_here")), null);
    assertEquals(r.receiverType(uri, receiverOf(ws, uri, "self_here")), null);
  });
});
