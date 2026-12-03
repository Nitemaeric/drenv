import { describe, it } from "@std/testing/bdd";
import { assertEquals, assertThrows } from "@std/assert";

import { Ruby } from "./ruby.ts";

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
});
