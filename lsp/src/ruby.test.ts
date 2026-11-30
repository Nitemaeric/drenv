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
});
