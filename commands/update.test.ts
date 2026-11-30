import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import {
  assert,
  assertEquals,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import update from "./update.ts";
import { bundle } from "../utils/bundler.ts";
import { readLock } from "../utils/lockfile.ts";
import type { Project } from "../utils/project.ts";

describe("update", () => {
  let cwd: string;
  let tmp: string;
  let project: Project;
  let logs: string[];
  let realLog: typeof console.log;

  beforeEach(async () => {
    cwd = Deno.cwd();
    tmp = await Deno.makeTempDir({ prefix: "drenv-update-" });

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

    project = {
      root: join(tmp, "game"),
      mygame,
      manifestPath: join(mygame, "drenv.toml"),
      lockPath: join(mygame, "drenv.lock"),
    };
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

  it("resolves and reports newly added dependencies", async () => {
    await update();

    const out = logs.join("\n");
    assertStringIncludes(out, "conjuration");
    assertStringIncludes(out, "added");
    assert(await exists(join(project.mygame, "drenv.lock")));
  });

  it("reports up to date when nothing changed", async () => {
    await bundle(project);

    // A path dependency has no revision, so re-resolving changes nothing.
    assertEquals(await update("conjuration"), "drenv: already up to date");
  });

  it("rejects an unknown dependency name", async () => {
    await bundle(project);

    await assertRejects(
      () => update("nope"),
      Error,
      "no dependency named 'nope'",
    );
  });

  it("rejects an unknown dependency name when there is no lockfile", async () => {
    await assertRejects(
      () => update("nope"),
      Error,
      "no dependency named 'nope'",
    );
    assertEquals(await exists(project.lockPath), false);
  });

  it("reports a dependency that disappeared", async () => {
    await ensureDir(join(tmp, "other"));
    await Deno.writeTextFile(join(tmp, "other", "other.rb"), "# other\n");
    await Deno.writeTextFile(
      project.manifestPath,
      [
        "[dependencies.conjuration]",
        'path = "../../lib"',
        'entrypoint = "conjuration.rb"',
        "",
        "[dependencies.other]",
        'path = "../../other"',
        'entrypoint = "other.rb"',
        "",
      ].join("\n"),
    );
    await bundle(project);
    logs.length = 0;

    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../lib"\nentrypoint = "conjuration.rb"\n',
    );

    await update();

    const out = logs.join("\n");
    assertStringIncludes(out, "other");
    assertStringIncludes(out, "removed");
    assert(!out.includes("→"));
    assert(!out.includes("conjuration  added"));
  });

  it("reports a path source change when the ref does not move", async () => {
    await bundle(project);
    logs.length = 0;

    await ensureDir(join(tmp, "other"));
    await Deno.writeTextFile(join(tmp, "other", "conjuration.rb"), "# other\n");
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../other"\nentrypoint = "conjuration.rb"\n',
    );

    const result = await update();

    assert(result !== "drenv: already up to date");
    const out = logs.join("\n");
    assertStringIncludes(out, "drenv: updated");
    assertStringIncludes(out, "path:../../lib");
    assertStringIncludes(out, "path:../../other");
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.source,
      "path:../../other",
    );
  });

  it("reports a require change when the ref and source stay put", async () => {
    const repo = join(tmp, "repo");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "old.rb"), "# old\n");
    await Deno.writeTextFile(join(repo, "lib", "new.rb"), "# new\n");
    await Deno.writeTextFile(
      join(repo, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "old.rb"\n',
    );
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.mylib]\npath = "../../repo"\n',
    );
    await bundle(project);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.require,
      ["vendor/mylib/old.rb"],
    );

    await Deno.remove(join(repo, "lib", "old.rb"));
    await Deno.writeTextFile(
      join(repo, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "new.rb"\n',
    );

    const result = await update();
    assert(result !== "drenv: already up to date");
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.require,
      ["vendor/mylib/new.rb"],
    );
  });
});
