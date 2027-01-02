import { describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import process from "node:process";

import { chainPath } from "./chain.ts";
import { Ruby } from "./ruby.ts";
import { Workspace } from "./workspace.ts";
import { Resolver } from "./resolve.ts";
import { YardRenderer } from "./yard.ts";
import { EngineIndex } from "./engine.ts";
import type { Ctx } from "./handlers/ctx.ts";
import { completion } from "./handlers/completion.ts";
import { hover } from "./handlers/hover.ts";
import { signatureHelp } from "./handlers/signature.ts";

const ruby = await Ruby.init();
const engine = await EngineIndex.build(ruby);
/** More than the JS stack has room for, one function call or more a link. */
const LINKS = 1500;
const uri = "file:///proj/mygame/app/main.rb";

const open = (text: string): Ctx => {
  const ws = new Workspace(ruby);
  ws.indexFile(uri, text);
  const resolver = new Resolver(ws);
  return { ws, resolver, yard: new YardRenderer(resolver), engine };
};

/** What hover says of the last call on line `line`. */
const hovered = (ctx: Ctx, text: string, line = 2): string => {
  const character = text.split("\n")[line].lastIndexOf(".") + 2;
  const shown = hover(ctx, uri, { line, character }) as
    | { contents: { value: string } }
    | null;
  return shown?.contents.value ?? "";
};

describe("a long chain of calls", () => {
  const pushes = (n: number) =>
    `def tick args\n  list = []\n  list${".push(1)".repeat(n)}\nend\n`;

  it("is typed at its end, past the depth of the JS stack", () => {
    const text = pushes(LINKS);
    const ctx = open(text);
    assert(hovered(ctx, text).startsWith("**Array#push**"));
    const character = text.split("\n")[2].length;
    signatureHelp(ctx, uri, { line: 2, character: character - 1 });
    const offered = completion(ctx, uri, { line: 2, character: character - 4 });
    assert(JSON.stringify(offered).includes("Array#push"));
  });

  it("is typed once per link, not again for each link after it", () => {
    const text = pushes(250);
    const ctx = open(text);
    const start = process.cpuUsage();
    assert(hovered(ctx, text).startsWith("**Array#push**"));
    const { user, system } = process.cpuUsage(start);
    // About 0.1 s; over 10 s when each link types the ones before it.
    assert((user + system) / 1e6 < 4, `${(user + system) / 1e6} s`);
  });

  it("is an engine path however many links it has", () => {
    const pathOf = (chain: string) => {
      const ctx = open(`def tick args\n  ${chain}.last\nend\n`);
      const call = ctx.ws.fileTree(uri)!.rootNode.descendantForPosition({
        row: 1,
        column: 2,
      }, { row: 1, column: chain.length + 7 })!;
      return chainPath(ctx, uri, call.childForFieldName("receiver")!);
    };
    const many = ".a".repeat(LINKS);
    assertEquals(pathOf(`args.state${many}`), `args.state${many}`);
    assertEquals(
      pathOf(`args${".render_target(:a)".repeat(LINKS)}`),
      "args.outputs",
    );
    assertEquals(pathOf(`args.outputs${"[:a]".repeat(LINKS)}`), "args.outputs");
    assertEquals(pathOf("(args.outputs)[:a].labels"), "args.outputs.labels");
    assertEquals(pathOf("args.foo(1).labels"), null);
  });
});

describe("what a link of a chain is", () => {
  it("is known in a field that is written from itself", () => {
    const text = `def tick args
  args.state.rate ||= 60
  args.state.rate = (args.state.rate * 0.85).floor
end
`;
    assert(hovered(open(text), text).startsWith("**Numeric#floor**"));
  });

  it("is the list after `<<`, with and without spaces", () => {
    for (const append of ["list << 1", "list<<1", "list<<1<<2", "list<<one"]) {
      const text = `def go(one)
  list = []
  (${append}).push
end
`;
      assert(
        hovered(open(text), text).startsWith("**Array#push**"),
        append,
      );
    }
  });
});
