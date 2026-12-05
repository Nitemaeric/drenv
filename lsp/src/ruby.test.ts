import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertThrows } from "@std/assert";

import { Ruby, type RubyParser } from "./ruby.ts";

describe("Ruby", () => {
  it("parses a snippet into the expected node types", async () => {
    const ruby = await Ruby.init();
    const tree = ruby.parse(
      [
        "class Player < Scene",
        "  def move(dx, dy)",
        "    @x += dx",
        "  end",
        "end",
        "",
      ].join("\n"),
    );

    const root = tree.rootNode;
    assertEquals(root.type, "program");

    const klass = root.namedChild(0)!;
    assertEquals(klass.type, "class");
    assertEquals(klass.childForFieldName("name")?.text, "Player");
    assertEquals(
      klass.childForFieldName("superclass")?.namedChild(0)?.text,
      "Scene",
    );

    const method = klass.childForFieldName("body")!.namedChild(0)!;
    assertEquals(method.type, "method");
    assertEquals(method.childForFieldName("name")?.text, "move");

    const params = method.childForFieldName("parameters")!;
    assertEquals(params.type, "method_parameters");
    assertEquals(params.namedChildCount, 2);
    assertEquals(params.namedChild(0)!.type, "identifier");
  });

  it("marks malformed input with an ERROR node", async () => {
    const ruby = await Ruby.init();
    const tree = ruby.parse("def broken(\n");
    assertEquals(tree.rootNode.hasError, true);
  });

  it("parses a heredoc delimiter of 255 characters", async () => {
    const ruby = await Ruby.init();
    const delim = "A".repeat(255);
    const tree = ruby.parse(`x = <<~${delim}\nbody\n${delim}\n`);
    assertEquals(tree.rootNode.hasError, false);
    assertEquals(tree.rootNode.namedChild(0)?.type, "assignment");
    assertEquals(
      ruby.parse("class Ok\nend\n").rootNode.namedChild(0)?.type,
      "class",
    );
  });

  it("resets the parser after a 256-character heredoc delimiter throws", async () => {
    const ruby = await Ruby.init();
    const delim = "B".repeat(256);
    assertThrows(() => ruby.parse(`x = <<~${delim}\nbody\n${delim}\n`));
    const tree = ruby.parse("class Ok\nend\n");
    assertEquals(tree.rootNode.namedChild(0)?.type, "class");
    assertEquals(tree.rootNode.hasError, false);
  });

  it("parseRepaired blanks a dangling dot only where the tree gets better", async () => {
    const ruby = await Ruby.init();
    const types = (text: string) => {
      const tree = ruby.parseRepaired(text);
      return {
        root: tree.rootNode.namedChild(0)?.type,
        error: tree.rootNode.hasError,
        repairs: ruby.repairs(tree).map((r) =>
          `${r.token}@${r.start.line}:${r.start.character}`
        ),
      };
    };
    assertEquals(types("class Kid\n  def run\n    k.\n  end\nend\n"), {
      root: "class",
      error: false,
      repairs: [".@2:5"],
    });
    assertEquals(types("module M\n  def run\n    K::\r\n  end\nend\n"), {
      root: "module",
      error: false,
      repairs: ["::@2:5"],
    });
    // No error in the plain tree, but `k.else` leaves the `if` without its
    // else branch and `Kid.def` closes the class one `end` early.
    assertEquals(
      types("def m\n  if a\n    k.\n  else\n    1\n  end\nend\n").repairs,
      [".@2:5"],
    );
    assertEquals(
      types("class Kid\n  Kid.\n  def run\n  end\nend\n").repairs,
      [".@1:5"],
    );
    // A chain split after the dot is valid Ruby, even onto a keyword name.
    assertEquals(types("x = foo.\n  class.\n  name\n").repairs, []);
    assertEquals(types("x = foo.\n  bar\n").repairs, []);
    assertEquals(types("def last\n  @range.\n    end\nend\n").repairs, []);
    // A dot in a comment or a string is not a token.
    assertEquals(types("def m\n  # see k.\nend\n").repairs, []);
    assertEquals(types('def m\n  x = "k.\n  end"\nend\n').repairs, []);
    // Each dangling dot is repaired on its own.
    assertEquals(
      types("class A\n  def a\n    k.\n  end\n  def b\n    j.\n  end\nend\n"),
      { root: "class", error: false, repairs: [".@2:5", ".@5:5"] },
    );
  });

  it("still parses after 300 parses that threw", async () => {
    // Each throw used to leave about 1 KB on the wasm stack; the 75th
    // overran it ("memory access out of bounds") for every parser.
    const ruby = await Ruby.init();
    const delim = "C".repeat(300);
    for (let i = 0; i < 300; i++) {
      assertThrows(() => ruby.parse(`x = <<~${delim}\nbody\n${delim}\n`));
    }
    const tree = ruby.parse("class Ok\nend\n");
    assertEquals(tree.rootNode.namedChild(0)?.type, "class");
    assertEquals(tree.rootNode.hasError, false);
    tree.delete();
  });

  it("replaces a parser that stays dead after a failed parse", async () => {
    // The first parser throws on every parse, as one whose WASM state is
    // gone does. `reset` does not help it.
    let made = 0;
    const ruby = await Ruby.init((real: RubyParser): RubyParser => {
      made++;
      if (made > 1) return real;
      return {
        parse: () => {
          throw new Error("Aborted()");
        },
        reset: () => {},
        delete: () => real.delete(),
      };
    });
    assertThrows(() => ruby.parse("class Ok\nend\n"));
    assertEquals(made, 2);
    const tree = ruby.parse("class Ok\nend\n");
    assertEquals(tree.rootNode.namedChild(0)?.type, "class");
    tree.delete();
  });

  it("treats a parse that returns no tree as a failure, then recovers", async () => {
    let calls = 0;
    const ruby = await Ruby.init((real: RubyParser): RubyParser => ({
      parse: (...args) => ++calls === 1 ? null : real.parse(...args),
      reset: () => real.reset(),
      delete: () => real.delete(),
    }));
    assertThrows(() => ruby.parse("x = 1\n"));
    const tree = ruby.parseRepaired("x = 1\n");
    assertEquals(tree.rootNode.hasError, false);
    tree.delete();
  });

  it("parseRepaired closes what a method leaves open, at the end of its line", async () => {
    const ruby = await Ruby.init();
    const text =
      "class Kid\n  def run\n    foo([1,\n  end\n  def after; end\nend\n";
    const plain = ruby.parse(text);
    assertEquals(plain.rootNode.firstChild?.type, "ERROR");
    plain.delete();
    const tree = ruby.parseRepaired(text);
    assertEquals(tree.rootNode.hasError, false);
    // Rows and columns of the real text are unchanged: the closers sit past
    // the last character of the line.
    assertEquals(tree.rootNode.text.split("\n")[2], "    foo([1,])");
    assertEquals(tree.rootNode.text.replace("])", ""), text);
    assertEquals(ruby.repairs(tree), [{
      kind: "insert",
      token: "] )",
      start: { line: 2, character: 4 },
      end: { line: 2, character: 11 },
    }]);
    tree.delete();
  });

  it("parseRepaired frees every tree it does not return", async () => {
    const ruby = await Ruby.init();
    // Two dangling dots: the plain tree, the both-blanked tree and, with the
    // third unrepairable one, the one-at-a-time attempts.
    let text = "class Big\n";
    for (let i = 0; i < 400; i++) {
      text += `  def m${i}(a)\n    a.foo(${i}).bar { |z| z + 1 }\n  end\n`;
    }
    text += "  def x\n    k.\n  end\n  def y\n    j.\n  end\nend\n";
    ruby.parseRepaired(text).delete();
    const before = Ruby.heapBytes();
    assert(before > 0);
    for (let i = 0; i < 300; i++) {
      const tree = ruby.parseRepaired(`${text}# ${i}\n`);
      assertEquals(ruby.repairs(tree).length, 2);
      tree.delete();
    }
    const grown = Ruby.heapBytes() - before;
    assert(grown < 16 * 2 ** 20, `WASM heap grew ${grown} bytes`);
  });
});
