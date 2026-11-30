import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertStringIncludes } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import list, { describeSource } from "./list.ts";
import { bundle } from "../utils/bundler.ts";
import type { Project } from "../utils/project.ts";

/** Builds a tmp project with one path dependency and returns it. */
const scaffold = async (
  prefix: string,
): Promise<{ tmp: string; project: Project }> => {
  const tmp = await Deno.makeTempDir({ prefix });

  await ensureDir(join(tmp, "lib"));
  await Deno.writeTextFile(join(tmp, "lib", "conjuration.rb"), "# lib\n");

  const mygame = join(tmp, "game", "mygame");
  await ensureDir(join(mygame, "app"));
  await Deno.writeTextFile(
    join(mygame, "drenv.toml"),
    '[dependencies.conjuration]\npath = "../../lib"\nentrypoint = "conjuration.rb"\n',
  );
  await Deno.writeTextFile(
    join(mygame, "app", "main.rb"),
    "def tick args\nend\n",
  );

  return {
    tmp,
    project: {
      root: join(tmp, "game"),
      mygame,
      manifestPath: join(mygame, "drenv.toml"),
      lockPath: join(mygame, "drenv.lock"),
    },
  };
};

describe("list", () => {
  let cwd: string;
  let tmp: string;
  let project: Project;
  let logs: string[];
  let realLog: typeof console.log;

  beforeEach(async () => {
    cwd = Deno.cwd();
    ({ tmp, project } = await scaffold("drenv-list-"));
    await bundle(project);
    Deno.chdir(project.root);

    logs = [];
    realLog = console.log;
    console.log = (...args) => logs.push(args.map(String).join(" "));
  });

  afterEach(async () => {
    console.log = realLog;
    Deno.chdir(cwd);
    await Deno.remove(tmp, { recursive: true });
  });

  it("lists each dependency with its source", async () => {
    await list();

    const out = logs.join("\n");
    assertStringIncludes(out, "conjuration");
    assertStringIncludes(out, "path:../../lib");
  });

  it("labels the checked-out ref when a tag is also set", async () => {
    await Deno.writeTextFile(
      project.manifestPath,
      [
        "[dependencies.timer]",
        'git = "https://example.com/timer.git"',
        'tag = "v1"',
        'ref = "abcdef1234567890"',
        "",
      ].join("\n"),
    );

    logs.length = 0;
    await list();

    const out = logs.join("\n");
    assertStringIncludes(
      out,
      "git:https://example.com/timer.git@abcdef1234567890",
    );
    assertEquals(out.includes("@v1"), false);
  });
});

describe("describeSource", () => {
  const git = "https://example.com/timer.git";

  it("prefers ref over tag", () => {
    assertEquals(
      describeSource({ name: "timer", git, tag: "v1", ref: "abc123" }),
      "git:https://example.com/timer.git@abc123",
    );
  });

  it("labels a tag when no ref is set", () => {
    assertEquals(
      describeSource({ name: "timer", git, tag: "v1" }),
      "git:https://example.com/timer.git@v1",
    );
  });

  it("labels a branch when that is the only pin", () => {
    assertEquals(
      describeSource({ name: "timer", git, branch: "main" }),
      "git:https://example.com/timer.git#main",
    );
  });
});
