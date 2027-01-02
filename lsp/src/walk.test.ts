import { describe, it } from "@std/testing/bdd";
import { assertEquals } from "@std/assert";

import { Ruby, type RubyParser } from "./ruby.ts";
import { walk } from "./walk.ts";
import { Workspace } from "./workspace.ts";
import { Resolver } from "./resolve.ts";
import { YardRenderer } from "./yard.ts";
import { EngineIndex } from "./engine.ts";
import type { Ctx } from "./handlers/ctx.ts";
import { diagnostics } from "./handlers/diagnostics.ts";

const ruby = await Ruby.init();
const engine = await EngineIndex.build(ruby);
const uri = "file:///proj/mygame/app/main.rb";

const open = (text: string): Ctx => {
  const ws = new Workspace(ruby);
  ws.indexFile(uri, text);
  const resolver = new Resolver(ws);
  return { ws, resolver, yard: new YardRenderer(resolver), engine };
};
const messages = (ctx: Ctx): string[] =>
  (diagnostics(ctx, uri) as { message: string }[]).map((d) => d.message);

/** Runs `use` and returns the first line of each `console.error` it made. */
const errorsOf = (use: () => void): string[] => {
  const real = console.error;
  const out: string[] = [];
  console.error = (...args: unknown[]) => out.push(args.map(String).join(" "));
  try {
    use();
  } finally {
    console.error = real;
  }
  return out;
};

const DEEP = 4000;
const each = (line: (i: number) => string, by: string) =>
  Array.from({ length: DEEP }, (_, i) => line(i)).join(by);

describe("walk", () => {
  it("visits parents first, in source order, and skips below a false", () => {
    const tree = ruby.parse("def a(x)\n  b [1, 2]\n  c\nend\n");
    const seen: string[] = [];
    walk(tree.rootNode, (node) => {
      seen.push(node.type);
      return node.type !== "array";
    });
    assertEquals(
      seen.join(" "),
      [
        "program method identifier method_parameters identifier",
        "body_statement call identifier argument_list array identifier",
      ].join(" "),
    );
    const all: string[] = [];
    walk(tree.rootNode, (node) => {
      if (node.childCount === 0) all.push(node.text);
    }, true);
    assertEquals(all.join(" "), "def a ( x ) b [ 1 , 2 ] c end");
    tree.delete();
  });
});

describe("a tree deeper than the JS stack", () => {
  const around = (body: string) =>
    `class Credits
  def before_it
  end
  def text
    out = []
${body}
  end
  def after_it
    list = [1]
    list.each { |x| list.delete(x) }
  end
end
`;
  const valid: Record<string, string> = {
    "a `+` chain": `    s = ${each((i) => `"line ${i}"`, " +\n      ")}`,
    "a `<<` chain": `    out << ${each((i) => `"line ${i}"`, " <<\n      ")}`,
    "a method chain": `    out${each((i) => `\n      .push(${i})`, "")}`,
    "nested brackets": `    out = ${"[".repeat(DEEP)}1${"]".repeat(DEEP)}`,
  };
  for (const [name, body] of Object.entries(valid)) {
    it(`keeps the methods and the diagnostics of a file with ${name}`, () => {
      const errors = errorsOf(() => {
        const ctx = open(around(body));
        for (const def of ["before_it", "text", "after_it"]) {
          assertEquals(ctx.ws.defs.get(def)?.[0]?.container, "Credits");
        }
        assertEquals(messages(ctx).length, 1);
        // A warning that needs no engine on this machine.
        assertEquals(
          /`list` is .* while it's being iterated/.test(messages(ctx)[0]),
          true,
        );
        // What is in scope below the chain.
        const row = ctx.ws.fileText(uri)!.split("\n").length - 7;
        assertEquals(
          ctx.resolver.localsInScope(uri, { line: row, character: 4 })
            .includes("out"),
          true,
        );
      });
      assertEquals(errors, []);
    });
  }
});

describe("a walk that fails", () => {
  it("costs the index only the statement it failed on, and is logged", () => {
    const ws = new Workspace(ruby);
    const set = ws.defs.set.bind(ws.defs);
    ws.defs.set = (name, defs) => {
      if (name === "bad") throw new Error("boom");
      return set(name, defs);
    };
    const errors = errorsOf(() =>
      ws.indexFile(
        uri,
        "class A\n  def a; end\n  def bad; end\n  def b; end\nend\n",
      )
    );
    assertEquals([...ws.defs.keys()], ["A", "a", "b"]);
    assertEquals(errors.length, 1);
    assertEquals(errors[0].includes(uri), true);
  });

  it("costs the diagnostics only the node it failed on, and is logged", () => {
    const ctx = open("foo(1 2)\nGeometry.rotate(1)\n");
    const broken = {
      ...ctx,
      engine: {
        get validityReceivers(): never {
          throw new Error("boom");
        },
      },
    } as unknown as Ctx;
    let found: string[] = [];
    const errors = errorsOf(() => found = messages(broken));
    assertEquals(found.includes("syntax error"), true);
    assertEquals(errors.length, 1);
  });

  it("leaves a file its unrepaired tree when the repair fails", async () => {
    let calls = 0;
    const flaky = await Ruby.init((real: RubyParser): RubyParser => ({
      parse: (...args) => {
        if (++calls === 2) throw new Error("boom");
        return real.parse(...args);
      },
      reset: () => real.reset(),
      delete: () => real.delete(),
    }));
    const ws = new Workspace(flaky);
    const errors = errorsOf(() =>
      ws.indexFile(uri, "def a; end\nclass K\n  def b\n    k.\n  end\nend\n")
    );
    assertEquals(ws.parseError(uri), undefined);
    assertEquals(ws.defs.has("a"), true);
    assertEquals(errors.length, 1);
  });
});
