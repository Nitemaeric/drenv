import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import {
  assert,
  assertEquals,
  assertExists,
  assertRejects,
  assertStringIncludes,
} from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import outdated from "../commands/outdated.ts";
import { bundle, reconcile, updateDependency } from "./bundler.ts";
import { readLock } from "./lockfile.ts";
import type { Project } from "./project.ts";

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

/** A library at <tmp>/<name> with lib/<name>.rb and an optional drenv.toml. */
const makeLib = async (
  tmp: string,
  name: string,
  manifest?: string,
  content = `# ${name}\n`,
) => {
  const dir = join(tmp, name);
  await ensureDir(join(dir, "lib"));
  await Deno.writeTextFile(join(dir, "lib", `${name}.rb`), content);
  if (manifest) {
    await Deno.writeTextFile(join(dir, "drenv.toml"), manifest);
  }
  return dir;
};

const makeGame = async (tmp: string, manifest: string): Promise<Project> => {
  const mygame = join(tmp, "game", "mygame");
  await ensureDir(join(mygame, "app"));
  await Deno.writeTextFile(join(mygame, "drenv.toml"), manifest);
  await Deno.writeTextFile(
    join(mygame, "app", "main.rb"),
    "def tick args\nend\n",
  );

  return {
    root: join(tmp, "game"),
    mygame,
    manifestPath: join(mygame, "drenv.toml"),
    lockPath: join(mygame, "drenv.lock"),
  };
};

describe("bundler (nested dependencies)", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-nested-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("resolves a transitive path dep flat, with via and require order", async () => {
    // dragon_input ships an asset dir via include; conjuration depends on it.
    const diDir = join(tmp, "dragon_input");
    await ensureDir(join(diDir, "lib"));
    await ensureDir(join(diDir, "sprites"));
    await Deno.writeTextFile(join(diDir, "lib", "dragon_input.rb"), "# di\n");
    await Deno.writeTextFile(join(diDir, "sprites", "a.png"), "PNG");
    await Deno.writeTextFile(
      join(diDir, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "dragon_input.rb"\ninclude = ["sprites"]\n',
    );

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );

    await bundle(project);

    // Both vendored flat, transitive include assets flowing through.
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
    assert(
      await exists(
        join(project.mygame, "vendor", "dragon_input", "sprites", "a.png"),
      ),
    );

    // The lock records the graph edge.
    const lock = await readLock(project.lockPath);
    const di = lock?.dependencies.find((d) => d.name === "dragon_input");
    assertEquals(di?.via, ["conjuration"]);
    assertEquals(
      lock?.dependencies.find((d) => d.name === "conjuration")?.via,
      undefined,
    );

    // Dependencies are required before their dependents.
    const bundleFile = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(
      bundleFile.indexOf("vendor/dragon_input/") <
        bundleFile.indexOf("vendor/conjuration/"),
      "dragon_input must be required before conjuration",
    );
  });

  it("prefers the game's top-level spec over a transitive one", async () => {
    await makeLib(tmp, "dragon_input", undefined, "# upstream\n");
    await makeLib(tmp, "dragon_input_alt", undefined, "# mine\n");
    // The alt library still exposes the dragon_input entrypoint name.
    await Deno.writeTextFile(
      join(tmp, "dragon_input_alt", "lib", "dragon_input.rb"),
      "# mine\n",
    );
    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.dragon_input]\npath = "../../dragon_input_alt"\n',
    );

    await bundle(project);

    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "dragon_input", "dragon_input.rb"),
      ),
      "# mine\n",
    );
  });

  it("rejects conflicting transitive specs without a top-level arbiter", async () => {
    await makeLib(tmp, "shared1");
    await makeLib(tmp, "shared2");
    await Deno.writeTextFile(
      join(tmp, "shared1", "lib", "shared.rb"),
      "# one\n",
    );
    await Deno.writeTextFile(
      join(tmp, "shared2", "lib", "shared.rb"),
      "# two\n",
    );
    await makeLib(
      tmp,
      "parent_a",
      '[package]\nroot = "lib"\nentrypoint = "parent_a.rb"\n\n' +
        '[dependencies.shared]\npath = "../shared1"\n',
    );
    await makeLib(
      tmp,
      "parent_b",
      '[package]\nroot = "lib"\nentrypoint = "parent_b.rb"\n\n' +
        '[dependencies.shared]\npath = "../shared2"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.parent_a]\npath = "../../parent_a"\n\n' +
        '[dependencies.parent_b]\npath = "../../parent_b"\n',
    );

    await assertRejects(
      () => bundle(project),
      Error,
      "conflicting specs for 'shared'",
    );
  });

  it("rejects a path dependency declared by a remote source", async () => {
    const repo = await makeLib(
      tmp,
      "remote_parent",
      '[package]\nroot = "lib"\nentrypoint = "remote_parent.rb"\n\n' +
        '[dependencies.local_helper]\npath = "../helper"\n',
    );
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);

    const project = await makeGame(
      tmp,
      `[dependencies.remote_parent]\ngit = "${repo.replaceAll("\\", "/")}"\n`,
    );

    await assertRejects(
      () => bundle(project),
      Error,
      "can't be transitive from remote sources",
    );
  });

  it("rejects dependency cycles", async () => {
    await makeLib(
      tmp,
      "lib_a",
      '[package]\nroot = "lib"\nentrypoint = "lib_a.rb"\n\n' +
        '[dependencies.lib_b]\npath = "../lib_b"\n',
    );
    await makeLib(
      tmp,
      "lib_b",
      '[package]\nroot = "lib"\nentrypoint = "lib_b.rb"\n\n' +
        '[dependencies.lib_a]\npath = "../lib_a"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.lib_a]\npath = "../../lib_a"\n',
    );

    await assertRejects(() => bundle(project), Error, "dependency cycle");
  });

  it("keeps a locked transitive ref when updating an unrelated dep", async () => {
    // timer: a git repo standing in for an unpinned remote transitive dep.
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );
    await makeLib(tmp, "other");

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.other]\npath = "../../other"\n',
    );

    await bundle(project);
    const lockedRef = (await readLock(project.lockPath))?.dependencies.find(
      (d) => d.name === "timer",
    )?.ref;
    assertExists(lockedRef);

    // Upstream moves on after we locked.
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    // Updating an unrelated dep must not move the transitive ref...
    await updateDependency(project, "other");
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find(
        (d) => d.name === "timer",
      )?.ref,
      lockedRef,
    );

    // ...and neither must updating its parent (spec unchanged = reuse).
    await updateDependency(project, "conjuration");
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find(
        (d) => d.name === "timer",
      )?.ref,
      lockedRef,
    );
  });

  it("updates a transitive dep directly, at its declared pin", async () => {
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);
    const before = (await readLock(project.lockPath))?.dependencies.find(
      (d) => d.name === "timer",
    );
    assertExists(before?.ref);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    await updateDependency(project, "timer");

    const after = (await readLock(project.lockPath))?.dependencies.find(
      (d) => d.name === "timer",
    );
    assert(after?.ref && after.ref !== before?.ref, "timer ref should move");
    assertEquals(after?.via, ["conjuration"]);
  });

  it("rejects updating a name that is neither declared nor locked", async () => {
    await makeLib(tmp, "conjuration");
    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);

    await assertRejects(
      () => updateDependency(project, "nope"),
      Error,
      "no dependency named 'nope'",
    );
  });

  it("restores a missing transitive vendor dir from the lock on reconcile", async () => {
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);

    // Upstream advances, then the vendored copy goes missing (fresh clone).
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    await Deno.remove(join(project.mygame, "vendor", "timer"), {
      recursive: true,
    });

    await reconcile(project);

    // Restored at the locked revision, not upstream HEAD. Normalize line
    // endings: git's autocrlf checks files out with \r\n on Windows runners.
    const restored = await Deno.readTextFile(
      join(project.mygame, "vendor", "timer", "timer.rb"),
    );
    assertEquals(restored.replaceAll("\r\n", "\n"), "# timer\n");
  });

  it("restores a missing top-level remote dep at its locked ref on reconcile", async () => {
    // An unpinned top-level remote dep, like `github = "owner/repo"`.
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const lockedRef = (await readLock(project.lockPath))?.dependencies.find(
      (d) => d.name === "timer",
    )?.ref;
    assertExists(lockedRef);

    // Upstream advances, then the vendored copy goes missing (fresh clone).
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    const vendored = join(project.mygame, "vendor", "timer", "timer.rb");
    await Deno.remove(join(project.mygame, "vendor", "timer"), {
      recursive: true,
    });

    await reconcile(project);

    // Restored at the locked revision, not upstream HEAD, and the lock is
    // untouched — vendor/ and the lock must agree.
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# timer\n",
    );
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find(
        (d) => d.name === "timer",
      )?.ref,
      lockedRef,
    );

    // A frozen reconcile (what build/publish run) accepts the restored copy.
    await Deno.remove(join(project.mygame, "vendor", "timer"), {
      recursive: true,
    });
    await reconcile(project, { frozen: true });
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# timer\n",
    );
  });

  it("drops orphaned packages when a parent stops depending on them", async () => {
    await makeLib(tmp, "dragon_input");
    const conjDir = await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);
    assert(await exists(join(project.mygame, "vendor", "dragon_input")));

    // Conjuration drops the dependency; updating it prunes the orphan.
    await Deno.writeTextFile(
      join(conjDir, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n',
    );
    await updateDependency(project, "conjuration");

    const lock = await readLock(project.lockPath);
    assertEquals(
      lock?.dependencies.some((d) => d.name === "dragon_input"),
      false,
    );
    assertEquals(
      await exists(join(project.mygame, "vendor", "dragon_input")),
      false,
    );
  });

  it("surfaces the top-level override in the log", async () => {
    await makeLib(tmp, "dragon_input");
    await makeLib(tmp, "dragon_input_alt");
    await Deno.writeTextFile(
      join(tmp, "dragon_input_alt", "lib", "dragon_input.rb"),
      "# mine\n",
    );
    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.dragon_input]\npath = "../../dragon_input_alt"\n',
    );

    const logs: string[] = [];
    await bundle(project, { log: (m) => logs.push(m) });

    assertStringIncludes(
      logs.join("\n"),
      "using your spec",
    );
  });

  it("rejects transitive git deps that declare different refs", async () => {
    const url = "https://example.com/shared.git";
    await makeLib(
      tmp,
      "parent_a",
      '[package]\nroot = "lib"\nentrypoint = "parent_a.rb"\n\n' +
        `[dependencies.shared]\ngit = "${url}"\nref = "aaa"\n`,
    );
    await makeLib(
      tmp,
      "parent_b",
      '[package]\nroot = "lib"\nentrypoint = "parent_b.rb"\n\n' +
        `[dependencies.shared]\ngit = "${url}"\nref = "bbb"\n`,
    );

    const project = await makeGame(
      tmp,
      '[dependencies.parent_a]\npath = "../../parent_a"\n\n' +
        '[dependencies.parent_b]\npath = "../../parent_b"\n',
    );

    await assertRejects(
      () => bundle(project),
      Error,
      "conflicting specs for 'shared'",
    );
  });

  it("requires a shared top-level dep before its parent after an unrelated update", async () => {
    await makeLib(tmp, "dragon_input");
    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );
    await makeLib(tmp, "other");

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.dragon_input]\npath = "../../dragon_input"\n\n' +
        '[dependencies.other]\npath = "../../other"\n',
    );

    await bundle(project);
    const before = await readLock(project.lockPath);
    assertEquals(
      before?.dependencies.find((d) => d.name === "dragon_input")?.via,
      ["conjuration"],
    );

    await updateDependency(project, "other");

    const bundleFile = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(
      bundleFile.indexOf("vendor/dragon_input/") <
        bundleFile.indexOf("vendor/conjuration/"),
      "dragon_input must stay required before conjuration",
    );
  });

  it("checks out a git ref when a tag is also declared", async () => {
    const repo = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await git(["tag", "v1"], repo);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "v2"], repo);
    const sha = await git(["rev-parse", "HEAD"], repo);

    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\ntag = "v1"\nref = "${sha}"\n`,
    );
    await bundle(project);

    const vendored = await Deno.readTextFile(
      join(project.mygame, "vendor", "timer", "timer.rb"),
    );
    assertEquals(vendored.replaceAll("\r\n", "\n"), "# v2\n");
  });

  it("restores vendored git bytes when a later dependency fails", async () => {
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const lockBefore = await Deno.readTextFile(project.lockPath);
    const vendored = join(project.mygame, "vendor", "timer", "timer.rb");
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# timer\n",
    );

    // Upstream moves, and the library now declares a path dep. Remote sources
    // reject that after the git tree has already been written into vendor/.
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await Deno.writeTextFile(
      join(timer, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "timer.rb"\n\n' +
        '[dependencies.helper]\npath = "../helper"\n',
    );
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    await assertRejects(
      () => bundle(project),
      Error,
      "can't be transitive from remote sources",
    );

    assertEquals(await Deno.readTextFile(project.lockPath), lockBefore);
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# timer\n",
    );
  });

  it("still refetches a git dependency when bundle succeeds", async () => {
    const timer = await makeLib(tmp, "timer");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);

    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${timer.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const before = (await readLock(project.lockPath))?.dependencies[0]?.ref;

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    await bundle(project);

    const after = (await readLock(project.lockPath))?.dependencies[0]?.ref;
    assert(after && after !== before);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
  });

  it("keeps a ref pin when updating a transitive git dependency", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\nref = "${pinned}"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "v1"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);

    const vendored = join(project.mygame, "vendor", "timer", "timer.rb");
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# v1\n",
    );

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v3\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v3"], timer);

    await updateDependency(project, "timer");

    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.ref,
      pinned,
    );
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# v1\n",
    );
  });

  it("keeps a ref pin declared by a path parent", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\nref = "${pinned}"\n`,
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v3\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v3"], timer);

    await updateDependency(project, "timer");

    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.ref,
      pinned,
    );
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v1\n",
    );
  });

  it("moves a tag-pinned transitive dep when the tag moves", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    await git(["tag", "v1"], timer);

    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\ntag = "v1"\n`,
    );

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n',
    );
    await bundle(project);
    const before = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer")?.ref;
    assertExists(before);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    await git(["tag", "-f", "v1"], timer);

    await updateDependency(project, "timer");

    const after = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer")?.ref;
    assert(after && after !== before);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
  });

  it("keeps an explicit ref when a transitive git dep also has a tag", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    await git(["tag", "v1"], timer);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);

    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\ntag = "v1"\nref = "${pinned}"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "v1"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const vendored = join(project.mygame, "vendor", "timer", "timer.rb");
    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# v2\n",
    );

    await updateDependency(project, "timer");

    assertEquals(
      (await Deno.readTextFile(vendored)).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.ref,
      pinned,
    );
  });

  it("does not refetch a sibling pinned with both a ref and a tag", async () => {
    const alpha = await makeLib(tmp, "alpha");
    const beta = await makeLib(tmp, "beta");
    for (const dir of [alpha, beta]) {
      await git(["init", "-b", "main"], dir);
      await git(["add", "."], dir);
      await git(["commit", "-m", "v1"], dir);
    }
    const betaSha = await git(["rev-parse", "HEAD"], beta);
    await git(["tag", "v1"], beta);

    const project = await makeGame(
      tmp,
      `[dependencies.alpha]\ngit = "${alpha.replaceAll("\\", "/")}"\n\n` +
        `[dependencies.beta]\ngit = "${
          beta.replaceAll("\\", "/")
        }"\ntag = "v1"\nref = "${betaSha}"\n`,
    );
    await bundle(project);

    await Deno.writeTextFile(join(alpha, "lib", "alpha.rb"), "# alpha2\n");
    await git(["add", "."], alpha);
    await git(["commit", "-m", "v2"], alpha);

    const logs: string[] = [];
    await updateDependency(project, "alpha", {
      log: (message) => logs.push(message),
    });

    assert(
      !logs.some((line) => line.includes("beta")),
      logs.join("\n"),
    );
  });

  it("vendors an annotated tag instead of a branch with the same name", async () => {
    const repo = await makeLib(tmp, "timer", undefined, "# tagged\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "tagged"], repo);
    await git(["tag", "-a", "v1", "-m", "annotated"], repo);
    const tagged = await git(["rev-parse", "v1^{}"], repo);

    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# branched\n");
    await git(["add", "."], repo);
    await git(["commit", "-m", "branched"], repo);
    await git(["branch", "v1"], repo);
    assert(tagged !== await git(["rev-parse", "refs/heads/v1"], repo));

    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\ntag = "v1"\n`,
    );
    await bundle(project);

    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# tagged\n",
    );
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.ref,
      tagged,
    );

    const cwd = Deno.cwd();
    Deno.chdir(project.root);
    try {
      assertEquals(await outdated(), "drenv: all dependencies up to date");
    } finally {
      Deno.chdir(cwd);
    }
  });

  it("follows a tag after a git parent drops an explicit ref", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);
    await git(["tag", "v1"], timer);

    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\ntag = "v1"\nref = "${pinned}"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "parent-v1"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    await git(["tag", "-f", "v1"], timer);
    const moved = await git(["rev-parse", "v1^{}"], timer);
    assert(moved !== pinned);

    await Deno.writeTextFile(
      join(parent, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${
          timer.replaceAll("\\", "/")
        }"\ntag = "v1"\n`,
    );
    await git(["add", "."], parent);
    await git(["commit", "-m", "drop-ref"], parent);

    await updateDependency(project, "parent");

    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.ref,
      moved,
    );
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
  });

  it("restores an earlier path dep when a later remote no longer matches the lock", async () => {
    let body = "# locked\n";
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      () => new Response(body),
    );
    const port = (server.addr as Deno.NetAddr).port;
    const url = `http://127.0.0.1:${port}/widget.rb`;
    const lib = await makeLib(
      tmp,
      "helper",
      '[package]\nroot = "lib"\nentrypoint = "old.rb"\n',
      "# old\n",
    );
    await Deno.writeTextFile(join(lib, "lib", "old.rb"), "# old\n");
    const project = await makeGame(
      tmp,
      `[dependencies.helper]\npath = "../../helper"\n\n` +
        `[dependencies.widget]\nurl = "${url}"\n`,
    );
    try {
      await bundle(project);
      const lockBefore = await Deno.readTextFile(project.lockPath);

      await Deno.writeTextFile(join(lib, "lib", "new.rb"), "# new\n");
      await Deno.writeTextFile(
        join(lib, "drenv.toml"),
        '[package]\nroot = "lib"\nentrypoint = "new.rb"\n',
      );
      await Deno.remove(join(lib, "lib", "old.rb"));
      body = "# other\n";
      await Deno.writeTextFile(
        join(project.mygame, "vendor", "widget", "widget.rb"),
        "# tampered\n",
      );

      await assertRejects(
        () => reconcile(project),
        Error,
        "does not match the lockfile",
      );
      assertEquals(await Deno.readTextFile(project.lockPath), lockBefore);
      assertEquals(
        await exists(join(project.mygame, "vendor", "helper", "old.rb")),
        true,
      );
      assertEquals(
        await exists(join(project.mygame, "vendor", "helper", "new.rb")),
        false,
      );
    } finally {
      await server.shutdown();
    }
  });

  it("does not move a path parent's ref pin when an unrelated dep updates", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    await git(["tag", "v1"], timer);

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);

    const url = timer.replaceAll("\\", "/");
    await makeLib(
      tmp,
      "conjuration",
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\nref = "${pinned}"\n`,
    );
    await makeLib(tmp, "other");

    const project = await makeGame(
      tmp,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.other]\npath = "../../other"\n',
    );
    await bundle(project);

    await Deno.writeTextFile(
      join(tmp, "conjuration", "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\n`,
    );
    await Deno.writeTextFile(
      join(tmp, "other", "lib", "other.rb"),
      "# moved\n",
    );
    await updateDependency(project, "other");

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer");
    assertEquals(locked?.ref, pinned);
    assertEquals(locked?.declared_ref, pinned);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
  });

  it("records an explicit ref a git parent adds at the already locked commit", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);
    await git(["tag", "v1"], timer);
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    const url = timer.replaceAll("\\", "/");
    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "parent-v1"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const parentBefore = (await readLock(project.lockPath))?.dependencies
      .find((dep) => dep.name === "parent")?.ref;

    await Deno.writeTextFile(
      join(parent, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\nref = "${pinned}"\n`,
    );
    await git(["add", "."], parent);
    await git(["commit", "-m", "pin-ref"], parent);
    await updateDependency(project, "parent");

    const parentAfter = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "parent")?.ref;
    assert(parentAfter && parentAfter !== parentBefore);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.declared_ref,
      pinned,
    );
  });

  it("keeps a git parent's explicit ref when the tag later moves", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const pinned = await git(["rev-parse", "HEAD"], timer);
    await git(["tag", "v1"], timer);
    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);

    const url = timer.replaceAll("\\", "/");
    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "parent-v1"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);

    await Deno.writeTextFile(
      join(parent, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\ntag = "v1"\nref = "${pinned}"\n`,
    );
    await git(["add", "."], parent);
    await git(["commit", "-m", "pin-ref"], parent);
    await updateDependency(project, "parent");

    await git(["tag", "-f", "v1"], timer);
    await updateDependency(project, "timer");

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer");
    assertEquals(locked?.ref, pinned);
    assertEquals(locked?.declared_ref, pinned);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v1\n",
    );
  });

  it("follows HEAD when a floating transitive git dep is updated", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const v1 = await git(["rev-parse", "HEAD"], timer);
    const url = timer.replaceAll("\\", "/");
    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "parent"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.declared_ref,
      undefined,
    );

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    const v2 = await git(["rev-parse", "HEAD"], timer);
    assert(v2 !== v1);

    await updateDependency(project, "timer");
    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer");
    assertEquals(locked?.ref, v2);
    assertEquals(locked?.declared_ref, undefined);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
  });

  it("does not pin a floating transitive git dep when a sibling updates", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const v1 = await git(["rev-parse", "HEAD"], timer);
    const url = timer.replaceAll("\\", "/");
    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "parent"], parent);
    await makeLib(tmp, "other");

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n\n` +
        '[dependencies.other]\npath = "../../other"\n',
    );
    await bundle(project);

    await Deno.writeTextFile(
      join(tmp, "other", "lib", "other.rb"),
      "# moved\n",
    );
    const logs: string[] = [];
    await updateDependency(project, "other", {
      log: (message) => logs.push(message),
    });

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer");
    assertEquals(locked?.ref, v1);
    assertEquals(locked?.declared_ref, undefined);
    assert(
      !logs.some((line) => line.includes("timer")),
      logs.join("\n"),
    );
  });

  it('pins the commit when a git parent replaces ref = "main" with that sha', async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const sha1 = await git(["rev-parse", "HEAD"], timer);
    const url = timer.replaceAll("\\", "/");

    const parent = await makeLib(
      tmp,
      "parent",
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\nref = "main"\n`,
    );
    await git(["init", "-b", "main"], parent);
    await git(["add", "."], parent);
    await git(["commit", "-m", "pin-main"], parent);

    const project = await makeGame(
      tmp,
      `[dependencies.parent]\ngit = "${parent.replaceAll("\\", "/")}"\n`,
    );
    await bundle(project);
    const timerDep = () =>
      readLock(project.lockPath).then((lock) =>
        lock?.dependencies.find((dep) => dep.name === "timer")
      );
    assertEquals((await timerDep())?.declared_ref, "main");
    assertEquals((await timerDep())?.ref, sha1);

    await Deno.writeTextFile(
      join(parent, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "parent.rb"\n\n' +
        `[dependencies.timer]\ngit = "${url}"\nref = "${sha1}"\n`,
    );
    await git(["add", "."], parent);
    await git(["commit", "-m", "pin-sha"], parent);
    await updateDependency(project, "parent");

    await Deno.writeTextFile(join(timer, "lib", "timer.rb"), "# v2\n");
    await git(["add", "."], timer);
    await git(["commit", "-m", "v2"], timer);
    const sha2 = await git(["rev-parse", "HEAD"], timer);
    assert(sha2 !== sha1);

    await updateDependency(project, "timer");
    const locked = await timerDep();
    assertEquals(
      {
        declared_ref: locked?.declared_ref,
        ref: locked?.ref,
        body: (await Deno.readTextFile(
          join(project.mygame, "vendor", "timer", "timer.rb"),
        )).replaceAll("\r\n", "\n"),
      },
      { declared_ref: sha1, ref: sha1, body: "# v1\n" },
    );
  });

  it("stores the full sha when a short ref is expanded and a sibling updates", async () => {
    const timer = await makeLib(tmp, "timer", undefined, "# v1\n");
    await git(["init", "-b", "main"], timer);
    await git(["add", "."], timer);
    await git(["commit", "-m", "v1"], timer);
    const full = await git(["rev-parse", "HEAD"], timer);
    const short = full.slice(0, 7);
    const url = timer.replaceAll("\\", "/");
    await makeLib(tmp, "other");
    const project = await makeGame(
      tmp,
      `[dependencies.timer]\ngit = "${url}"\nref = "${short}"\n\n` +
        '[dependencies.other]\npath = "../../other"\n',
    );
    await bundle(project);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "timer"
      )?.declared_ref,
      short,
    );

    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${url}"\nref = "${full}"\n\n` +
        '[dependencies.other]\npath = "../../other"\n',
    );
    await Deno.writeTextFile(join(tmp, "other", "lib", "other.rb"), "# y\n");
    await updateDependency(project, "other");

    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "timer");
    assertEquals(
      { declared_ref: locked?.declared_ref, ref: locked?.ref },
      { declared_ref: full, ref: full },
    );
  });
});
