import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { gitRef } from "./git.ts";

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

describe("gitRef", () => {
  let tmp: string;
  let repo: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-gitref-" });
    repo = join(tmp, "repo");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v1\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("returns the peeled commit for an annotated tag", async () => {
    await git(["tag", "-a", "v1", "-m", "annotated"], repo);
    const tagged = await git(["rev-parse", "v1^{}"], repo);
    const tagObject = await git(["rev-parse", "v1"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "v2"], repo);
    const head = await git(["rev-parse", "HEAD"], repo);

    assert(tagged !== tagObject);
    assert(tagged !== head);
    assertEquals(
      await gitRef({ name: "timer", git: repo, tag: "v1" }),
      tagged,
    );
  });

  it("returns the commit for a lightweight tag", async () => {
    const commit = await git(["rev-parse", "HEAD"], repo);
    await git(["tag", "v1"], repo);

    assertEquals(
      await gitRef({ name: "timer", git: repo, tag: "v1" }),
      commit,
    );
  });

  it("resolves ref HEAD to the advertised default branch", async () => {
    const head = await git(["rev-parse", "HEAD"], repo);
    assertEquals(
      await gitRef({ name: "timer", git: repo, ref: "HEAD" }),
      head,
    );
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "v2"], repo);
    const next = await git(["rev-parse", "HEAD"], repo);
    assert(next !== head);
    assertEquals(
      await gitRef({ name: "timer", git: repo, ref: "HEAD" }),
      next,
    );
  });

  it("returns null for a commit sha that is not advertised", async () => {
    const sha = await git(["rev-parse", "HEAD"], repo);

    assertEquals(await gitRef({ name: "timer", git: repo, ref: sha }), null);
  });

  it("peels the named annotated tag, not a tag with the same suffix", async () => {
    await git(["tag", "-a", "v1", "-m", "annotated"], repo);
    const tagged = await git(["rev-parse", "v1^{}"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# other\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "other"], repo);
    await git(["tag", "-a", "pre/v1", "-m", "suffix"], repo);
    const other = await git(["rev-parse", "pre/v1^{}"], repo);
    assert(tagged !== other);

    assertEquals(await gitRef({ name: "timer", git: repo, tag: "v1" }), tagged);
  });

  it("returns the named branch when another ref ends with that name", async () => {
    const main = await git(["rev-parse", "HEAD"], repo);
    await git(["checkout", "-b", "feature/main"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# feature\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "feature"], repo);
    assert(main !== await git(["rev-parse", "HEAD"], repo));

    assertEquals(
      await gitRef({ name: "timer", git: repo, branch: "main" }),
      main,
    );
  });

  it("resolves a branch when an annotated tag shares its name", async () => {
    await git(["tag", "-a", "v1", "-m", "annotated"], repo);
    const tagged = await git(["rev-parse", "v1^{}"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# branched\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "branched"], repo);
    await git(["branch", "v1"], repo);
    const branched = await git(["rev-parse", "refs/heads/v1"], repo);
    assert(tagged !== branched);

    assertEquals(
      await gitRef({ name: "timer", git: repo, branch: "v1" }),
      branched,
    );
    assertEquals(
      await gitRef({ name: "timer", git: repo, tag: "v1" }),
      tagged,
    );
  });
});
