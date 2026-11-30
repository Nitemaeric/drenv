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

  it("reports a url content change", async () => {
    let body = "# locked\n";
    const server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      () => new Response(body),
    );
    const port = (server.addr as Deno.NetAddr).port;
    try {
      await Deno.writeTextFile(
        project.manifestPath,
        `[dependencies.widget]\nurl = "http://127.0.0.1:${port}/widget.rb"\n`,
      );
      await bundle(project);
      body = "# moved\n";
      const result = await update();
      assertEquals(
        await Deno.readTextFile(
          join(project.mygame, "vendor", "widget", "widget.rb"),
        ),
        "# moved\n",
      );
      assert(result !== "drenv: already up to date");
    } finally {
      await server.shutdown();
    }
  });

  it("reports a branch pin change when the commit does not move", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# timer\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await git(["branch", "stable"], repo);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\nbranch = "main"\n`,
    );
    await bundle(project);
    const before = (await readLock(project.lockPath))?.dependencies[0]?.ref;
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\nbranch = "stable"\n`,
    );
    const result = await update();
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.branch,
      "stable",
    );
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.ref,
      before,
    );
    assert(result !== "drenv: already up to date");
  });

  it("reports an entrypoint override when the require path stays put", async () => {
    await Deno.writeTextFile(join(tmp, "lib", "conjuration.rb"), "# lib\n");
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../lib"\n',
    );
    await bundle(project);
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../lib"\nentrypoint = "conjuration.rb"\n',
    );

    const result = await update();
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.entrypoint,
      "conjuration.rb",
    );
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.require,
      ["vendor/conjuration/conjuration.rb"],
    );
    assert(result !== "drenv: already up to date");
    assertEquals(logs[0], "drenv: updated");
  });

  it("reports a declared ref pin when the resolved commit stays put", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(join(repo, "lib"));
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# timer\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    const sha = await git(["rev-parse", "HEAD"], repo);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\nbranch = "main"\n`,
    );
    await bundle(project);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\nbranch = "main"\nref = "${sha}"\n`,
    );

    logs.length = 0;
    const result = await update();
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.declared_ref,
      sha,
    );
    assert(result !== "drenv: already up to date");
    assert(logs.includes("drenv: updated"));
  });

  it("reports a bundle order change when a path parent drops an edge", async () => {
    await ensureDir(join(tmp, "dragon_input", "lib"));
    await Deno.writeTextFile(
      join(tmp, "dragon_input", "lib", "dragon_input.rb"),
      "# di\n",
    );
    await ensureDir(join(tmp, "conjuration", "lib"));
    await Deno.writeTextFile(
      join(tmp, "conjuration", "lib", "conjuration.rb"),
      "# cj\n",
    );
    await Deno.writeTextFile(
      join(tmp, "conjuration", "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n\n' +
        '[dependencies.dragon_input]\npath = "../dragon_input"\n',
    );
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../conjuration"\n\n' +
        '[dependencies.dragon_input]\npath = "../../dragon_input"\n',
    );
    await bundle(project);
    const before = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(
      before.indexOf("vendor/dragon_input/") <
        before.indexOf("vendor/conjuration/"),
      before,
    );

    await Deno.writeTextFile(
      join(tmp, "conjuration", "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n',
    );
    logs.length = 0;
    const result = await update();
    const after = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(
      after.indexOf("vendor/conjuration/") <
        after.indexOf("vendor/dragon_input/"),
      after,
    );
    assert(result !== "drenv: already up to date");
    assertEquals(logs[0], "drenv: updated");
  });

  it("reports a require-order change when top-level deps are reordered", async () => {
    for (const name of ["alpha", "beta"]) {
      await ensureDir(join(tmp, name, "lib"));
      await Deno.writeTextFile(join(tmp, name, "lib", `${name}.rb`), "# x\n");
    }
    const manifest = (first: string, second: string) =>
      `[dependencies.${first}]\npath = "../../${first}"\n\n` +
      `[dependencies.${second}]\npath = "../../${second}"\n`;
    await Deno.writeTextFile(project.manifestPath, manifest("alpha", "beta"));
    await bundle(project);
    const before = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(before.indexOf("vendor/alpha/") < before.indexOf("vendor/beta/"));

    await Deno.writeTextFile(project.manifestPath, manifest("beta", "alpha"));
    logs.length = 0;
    const result = await update();
    const after = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(
      after.indexOf("vendor/beta/") < after.indexOf("vendor/alpha/"),
      after,
    );
    assert(result !== "drenv: already up to date", String(result));
    assertEquals(logs[0], "drenv: updated");
  });

  it("vendors a git dependency that contains a directory symlink", async () => {
    if (Deno.build.os === "windows") return;
    const repo = join(tmp, "timer");
    const outside = join(tmp, "outside");
    await ensureDir(join(repo, "lib"));
    await ensureDir(outside);
    await Deno.writeTextFile(join(repo, "lib", "timer.rb"), "# timer\n");
    await Deno.writeTextFile(join(outside, "a.png"), "PNG");
    await Deno.symlink(outside, join(repo, "lib", "sprites"));
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${repo.replaceAll("\\", "/")}"\n`,
    );

    await bundle(project);

    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "timer", "timer.rb"),
      ),
      "# timer\n",
    );
    assertEquals(
      (await Deno.lstat(join(project.mygame, "vendor", "timer", "sprites")))
        .isSymlink,
      true,
    );
    assert(await exists(project.lockPath));
  });

  it("does not report an update when an empty entrypoint is omitted from the lock", async () => {
    await Deno.writeTextFile(join(tmp, "lib", "conjuration.rb"), "# lib\n");
    await Deno.writeTextFile(
      project.manifestPath,
      '[dependencies.conjuration]\npath = "../../lib"\nentrypoint = ""\n',
    );
    await bundle(project);
    const before = await Deno.readTextFile(project.lockPath);
    logs.length = 0;

    const result = await update();

    assertEquals(result, "drenv: already up to date");
    assertEquals(logs.includes("drenv: updated"), false);
    assertEquals(await Deno.readTextFile(project.lockPath), before);
  });

  it("does not report an update when an empty branch is omitted from the lock", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(repo);
    await Deno.writeTextFile(join(repo, "timer.rb"), "# timer\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${
        repo.replaceAll("\\", "/")
      }"\nbranch = ""\n`,
    );
    await bundle(project);
    const before = await Deno.readTextFile(project.lockPath);
    logs.length = 0;

    const result = await update();

    assertEquals(result, "drenv: already up to date");
    assertEquals(logs.includes("drenv: updated"), false);
    assertEquals(await Deno.readTextFile(project.lockPath), before);
  });

  it("does not report an update when an empty tag is omitted from the lock", async () => {
    const repo = join(tmp, "timer");
    await ensureDir(repo);
    await Deno.writeTextFile(join(repo, "timer.rb"), "# timer\n");
    await git(["init", "-b", "main"], repo);
    await git(["add", "."], repo);
    await git(["commit", "-m", "v1"], repo);
    await Deno.writeTextFile(
      project.manifestPath,
      `[dependencies.timer]\ngit = "${repo.replaceAll("\\", "/")}"\ntag = ""\n`,
    );
    await bundle(project);
    const before = await Deno.readTextFile(project.lockPath);
    logs.length = 0;

    const result = await update();

    assertEquals(result, "drenv: already up to date");
    assertEquals(logs.includes("drenv: updated"), false);
    assertEquals(await Deno.readTextFile(project.lockPath), before);
  });

  it("records a ref-only pin at the current commit when a sibling is updated", async () => {
    const alpha = join(tmp, "alpha");
    await ensureDir(join(alpha, "lib"));
    await Deno.writeTextFile(join(alpha, "lib", "alpha.rb"), "# alpha\n");
    await git(["init", "-b", "main"], alpha);
    await git(["add", "."], alpha);
    await git(["commit", "-m", "v1"], alpha);
    const sha = await git(["rev-parse", "HEAD"], alpha);
    await ensureDir(join(tmp, "beta", "lib"));
    await Deno.writeTextFile(join(tmp, "beta", "lib", "beta.rb"), "# beta\n");
    const url = alpha.replaceAll("\\", "/");
    const manifest = (alphaBody: string) =>
      Deno.writeTextFile(
        project.manifestPath,
        `${alphaBody}\n\n[dependencies.beta]\npath = "../../beta"\n`,
      );

    await manifest(`[dependencies.alpha]\ngit = "${url}"\n`);
    await bundle(project);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies.find((dep) =>
        dep.name === "alpha"
      )?.declared_ref,
      undefined,
    );

    await manifest(`[dependencies.alpha]\ngit = "${url}"\nref = "${sha}"\n`);
    const pinned = await update("beta");
    const locked = (await readLock(project.lockPath))?.dependencies.find((
      dep,
    ) => dep.name === "alpha");
    assertEquals(locked?.ref, sha);
    assertEquals(locked?.declared_ref, sha);
    assert(pinned !== "drenv: already up to date", String(pinned));

    await Deno.writeTextFile(join(alpha, "lib", "alpha.rb"), "# v2\n");
    await git(["add", "."], alpha);
    await git(["commit", "-m", "v2"], alpha);
    const moved = await git(["rev-parse", "HEAD"], alpha);
    assert(moved !== sha);

    await manifest(`[dependencies.alpha]\ngit = "${url}"\n`);
    const followed = await update("beta");
    const next = (await readLock(project.lockPath))?.dependencies.find((dep) =>
      dep.name === "alpha"
    );
    assertEquals(next?.ref, moved);
    assertEquals(next?.declared_ref, undefined);
    assertEquals(
      (await Deno.readTextFile(
        join(project.mygame, "vendor", "alpha", "alpha.rb"),
      )).replaceAll("\r\n", "\n"),
      "# v2\n",
    );
    assert(followed !== "drenv: already up to date", String(followed));
  });
});
