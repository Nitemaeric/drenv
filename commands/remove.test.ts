import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import remove from "./remove.ts";
import { bundle } from "../utils/bundler.ts";
import { readLock } from "../utils/lockfile.ts";
import type { Project } from "../utils/project.ts";

describe("remove", () => {
  let cwd: string;
  let tmp: string;
  let project: Project;

  const lib = async (name: string, manifest?: string) => {
    const dir = join(tmp, name);
    await ensureDir(join(dir, "lib"));
    await Deno.writeTextFile(join(dir, "lib", `${name}.rb`), `# ${name}\n`);
    if (manifest) await Deno.writeTextFile(join(dir, "drenv.toml"), manifest);
    return dir;
  };

  beforeEach(async () => {
    cwd = Deno.cwd();
    tmp = await Deno.makeTempDir({ prefix: "drenv-remove-" });

    await lib(
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );
    await lib("dragon_input");
    await lib("other");

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(join(mygame, "app"));
    await Deno.writeTextFile(
      join(mygame, "drenv.toml"),
      [
        "[dependencies.conjuration]",
        'path = "../../conjuration"',
        "",
        "[dependencies.dragon_input]",
        'path = "../../dragon_input"',
        "",
        "[dependencies.other]",
        'path = "../../other"',
        "",
      ].join("\n"),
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
    await bundle(project);
  });

  afterEach(async () => {
    Deno.chdir(cwd);
    await Deno.remove(tmp, { recursive: true });
  });

  const lockNames = async () => {
    const lock = await readLock(project.lockPath);
    return lock?.dependencies.map((dep) => dep.name).sort();
  };

  it("drops an unused dependency and keeps the others", async () => {
    await remove("other");

    assertEquals(await lockNames(), ["conjuration", "dragon_input"]);
    assert(
      await exists(
        join(project.mygame, "vendor", "conjuration", "conjuration.rb"),
      ),
    );
    assert(
      await exists(
        join(project.mygame, "vendor", "dragon_input", "dragon_input.rb"),
      ),
    );
    assertEquals(
      await exists(join(project.mygame, "vendor", "other")),
      false,
    );

    const bundleFile = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(bundleFile.includes("vendor/conjuration/"));
    assert(bundleFile.includes("vendor/dragon_input/"));
    assert(!bundleFile.includes("vendor/other/"));
  });

  it("keeps a removed top-level package that another dep still requires", async () => {
    await remove("dragon_input");

    assertEquals(await lockNames(), ["conjuration", "dragon_input", "other"]);
    const lock = await readLock(project.lockPath);
    assertEquals(
      lock?.dependencies.find((dep) => dep.name === "dragon_input")?.via,
      ["conjuration"],
    );
    assert(
      await exists(
        join(project.mygame, "vendor", "dragon_input", "dragon_input.rb"),
      ),
    );
    assert(
      await exists(join(project.mygame, "vendor", "other", "other.rb")),
    );
  });

  it("removes orphans that nothing requires anymore", async () => {
    // dragon_input is only required by conjuration, not declared top-level.
    await Deno.writeTextFile(
      project.manifestPath,
      [
        "[dependencies.conjuration]",
        'path = "../../conjuration"',
        "",
        "[dependencies.other]",
        'path = "../../other"',
        "",
      ].join("\n"),
    );
    await bundle(project);

    await remove("conjuration");

    assertEquals(await lockNames(), ["other"]);
    assertEquals(
      await exists(join(project.mygame, "vendor", "conjuration")),
      false,
    );
    assertEquals(
      await exists(join(project.mygame, "vendor", "dragon_input")),
      false,
    );
    assert(await exists(join(project.mygame, "vendor", "other", "other.rb")));

    const bundleFile = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(!bundleFile.includes("vendor/conjuration/"));
    assert(!bundleFile.includes("vendor/dragon_input/"));
  });
});
