import { afterEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";

import versions from "./versions.ts";
import { versionsPath } from "../constants.ts";

const originalFetch = globalThis.fetch;

describe("versions", () => {
  let cwd = Deno.cwd();
  const created: string[] = [];
  let logs: string[] = [];
  let realLog: typeof console.log = console.log;

  const capture = () => {
    logs = [];
    realLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
  };

  const installVersion = async (version: string) => {
    const dir = `${versionsPath}/${version}`;
    await ensureDir(dir);
    created.push(dir);
  };

  afterEach(async () => {
    console.log = realLog;
    globalThis.fetch = originalFetch;
    Deno.chdir(cwd);
    for (const dir of created) {
      await Deno.remove(dir, { recursive: true }).catch(() => {});
    }
    created.length = 0;
  });

  const offline = () => {
    globalThis.fetch =
      (() => Promise.reject(new Error("offline"))) as typeof fetch;
  };

  it("stars the project engine from inside mygame/", async () => {
    cwd = Deno.cwd();
    capture();
    offline();
    await installVersion("98.71");

    const tmp = await Deno.makeTempDir({ prefix: "drenv-versions-" });
    try {
      await ensureDir(`${tmp}/mygame`);
      await Deno.writeTextFile(`${tmp}/CHANGELOG-CURR.txt`, "* 98.71\n");
      await Deno.writeTextFile(`${tmp}/mygame/CHANGELOG-CURR.txt`, "* 1.2\n");
      Deno.chdir(`${tmp}/mygame`);

      await versions();

      assert(logs.includes("* 98.71"));
      assert(!logs.includes("* 1.2"));
    } finally {
      Deno.chdir(cwd);
      await Deno.remove(tmp, { recursive: true });
    }
  });

  it("reads the cwd changelog when there is no project", async () => {
    cwd = Deno.cwd();
    capture();
    offline();
    await installVersion("98.72");

    const tmp = await Deno.makeTempDir({ prefix: "drenv-versions-noproj-" });
    try {
      await Deno.writeTextFile(`${tmp}/CHANGELOG-CURR.txt`, "* 98.72\n");
      Deno.chdir(tmp);

      await versions();

      assert(logs.includes("* 98.72"));
    } finally {
      Deno.chdir(cwd);
      await Deno.remove(tmp, { recursive: true });
    }
  });

  it("does not throw when there is no project and no changelog", async () => {
    cwd = Deno.cwd();
    capture();
    offline();
    await installVersion("98.73");

    const tmp = await Deno.makeTempDir({ prefix: "drenv-versions-bare-" });
    try {
      Deno.chdir(tmp);
      await versions();
      assertEquals(
        logs.some((line) => line.startsWith("*")),
        false,
      );
    } finally {
      Deno.chdir(cwd);
      await Deno.remove(tmp, { recursive: true });
    }
  });
});
