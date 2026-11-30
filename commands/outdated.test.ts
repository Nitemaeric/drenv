import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import outdated from "./outdated.ts";
import { bundle } from "../utils/bundler.ts";
import { fileDigest } from "../utils/integrity.ts";
import { LOCKFILE_VERSION, readLock, writeLock } from "../utils/lockfile.ts";
import type { Project } from "../utils/project.ts";
import { gitRef } from "../utils/sources/git.ts";

const git = async (args: string[], cwd: string): Promise<string> => {
  const { success, stdout, stderr } = await new Deno.Command("git", {
    args: [
      "-c",
      "user.name=drenv-test",
      "-c",
      "user.email=test@drenv.test",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ],
    cwd,
    stdout: "piped",
    stderr: "piped",
  }).output();

  if (!success) {
    throw new Error(
      `git ${args.join(" ")}: ${new TextDecoder().decode(stderr)}`,
    );
  }

  return new TextDecoder().decode(stdout).trim();
};

describe("outdated", () => {
  let cwd: string;
  let tmp: string;
  let project: Project;

  beforeEach(async () => {
    cwd = Deno.cwd();
    tmp = await Deno.makeTempDir({ prefix: "drenv-outdated-" });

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
  });

  afterEach(async () => {
    Deno.chdir(cwd);
    await Deno.remove(tmp, { recursive: true });
  });

  it("reports all up to date when only path deps are present", async () => {
    await bundle(project);

    // Path deps aren't revision-tracked, so there's nothing to flag.
    assertEquals(await outdated(), "drenv: all dependencies up to date");
  });

  it("rejects when there is no lockfile", async () => {
    await assertRejects(() => outdated(), Error, "no lockfile");
  });

  it("does not report an annotated tag whose commit has not moved", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v1\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await git(["tag", "-a", "v1", "-m", "annotated"], repo);
    const tagged = await git(["rev-parse", "v1^{}"], repo);

    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "v2"], repo);

    const url = repo.replaceAll("\\", "/");
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\n`,
    );
    await writeLock(project.lockPath, {
      lockfile_version: LOCKFILE_VERSION,
      manifest_digest: await fileDigest(project.manifestPath),
      dependencies: [{
        name: "timer",
        source: `git:${url}`,
        ref: tagged,
        tag: "v1",
        require: ["vendor/timer/timer.rb"],
      }],
    });

    assertEquals(await outdated(), "drenv: all dependencies up to date");
  });

  it("keeps a fresh ref pin in step with upstream when a lightweight tag and a branch share the name", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# tagged\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "tagged"], repo);
    await git(["tag", "v1"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# branched\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "branched"], repo);
    await git(["branch", "v1"], repo);

    const url = repo.replaceAll("\\", "/");
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${url}"\nref = "v1"\n`,
    );
    await bundle(project);

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer")?.ref;
    const upstream = await gitRef({ name: "timer", git: url, ref: "v1" });
    assertEquals(locked, upstream);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# branched\n",
    );
    assertEquals(await outdated(), "drenv: all dependencies up to date");
  });

  it("keeps a fresh ref pin in step with upstream when an annotated tag shares the default branch name", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# tagged\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "tagged"], repo);
    await git(["tag", "-a", "main", "-m", "annotated"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# branched\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "branched"], repo);

    const url = repo.replaceAll("\\", "/");
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${url}"\nref = "main"\n`,
    );
    await bundle(project);

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer")?.ref;
    const upstream = await gitRef({ name: "timer", git: url, ref: "main" });
    assertEquals(locked, upstream);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# branched\n",
    );
    assertEquals(await outdated(), "drenv: all dependencies up to date");
  });
});
