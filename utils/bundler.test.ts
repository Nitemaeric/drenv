import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertFalse, assertRejects } from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import { bundle, lockedToDeclaredSpec, reconcile } from "./bundler.ts";
import { readLock } from "./lockfile.ts";
import type { Project } from "./project.ts";

describe("bundler (path source)", () => {
  let tmp: string;
  let project: Project;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-bundle-" });

    // Canonical library at <tmp>/lib, mirroring conjuration's layout.
    await ensureDir(join(tmp, "lib", "conjuration"));
    await Deno.writeTextFile(
      join(tmp, "lib", "conjuration.rb"),
      'require_relative "conjuration/node"\n',
    );
    await Deno.writeTextFile(
      join(tmp, "lib", "conjuration", "node.rb"),
      "class Node; end\n",
    );

    // Project at <tmp>/game with a mygame/ game directory.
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
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("copies the library tree into mygame/vendor", async () => {
    await bundle(project);

    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "conjuration", "conjuration.rb"),
      ),
      'require_relative "conjuration/node"\n',
    );
    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "conjuration", "conjuration", "node.rb"),
      ),
      "class Node; end\n",
    );
  });

  it("generates a bundle file that requires the entrypoint", async () => {
    await bundle(project);

    const generated = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(generated.includes("require 'vendor/conjuration/conjuration.rb'"));
  });

  it("writes a vendor/.gitignore so vendored deps stay out of git", async () => {
    await bundle(project);

    const ignore = await Deno.readTextFile(
      join(project.mygame, "vendor", ".gitignore"),
    );
    assert(ignore.includes("*"));
  });

  it("locks the path dependency without an integrity hash", async () => {
    await bundle(project);

    const lock = await readLock(project.lockPath);
    assert(lock);
    assertEquals(lock.dependencies.length, 1);
    assertEquals(lock.dependencies[0].name, "conjuration");
    assertEquals(lock.dependencies[0].source, "path:../../lib");
    assertEquals(lock.dependencies[0].require, [
      "vendor/conjuration/conjuration.rb",
    ]);
    assertEquals(lock.dependencies[0].integrity, undefined);
  });

  it("flags main.rb until it requires the bundle", async () => {
    assert((await bundle(project)).needsRequireLine);

    await Deno.writeTextFile(
      join(project.mygame, "app", "main.rb"),
      "require 'app/drenv_bundle.rb'\ndef tick args\nend\n",
    );

    assertFalse((await bundle(project)).needsRequireLine);
  });

  it("re-syncs path deps on reconcile when the source changes", async () => {
    await bundle(project);

    await Deno.writeTextFile(
      join(tmp, "lib", "conjuration", "node.rb"),
      "class Node; def x; end; end\n",
    );

    await reconcile(project);

    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "conjuration", "conjuration", "node.rb"),
      ),
      "class Node; def x; end; end\n",
    );
  });

  it("removes vendored files that disappear from the source", async () => {
    await bundle(project);
    await Deno.remove(join(tmp, "lib", "conjuration", "node.rb"));

    // Drop the require_relative so the entrypoint check still passes.
    await Deno.writeTextFile(join(tmp, "lib", "conjuration.rb"), "# empty\n");

    await reconcile(project);

    assertFalse(
      await exists(
        join(project.mygame, "vendor", "conjuration", "conjuration", "node.rb"),
      ),
    );
  });
});

describe("bundler (library-resolved entrypoint)", () => {
  let tmp: string;
  let project: Project;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-resolve-bundle-" });

    // A library "repo" with code under lib/ and unrelated junk at the root.
    await ensureDir(join(tmp, "repo", "lib", "mylib"));
    await Deno.writeTextFile(
      join(tmp, "repo", "lib", "mylib.rb"),
      'require_relative "mylib/helper"\n',
    );
    await Deno.writeTextFile(
      join(tmp, "repo", "lib", "mylib", "helper.rb"),
      "class Helper; end\n",
    );
    await Deno.writeTextFile(
      join(tmp, "repo", "README.md"),
      "# not vendored\n",
    );

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(join(mygame, "app"));
    // No entrypoint — resolved by convention (lib/<name>.rb).
    await Deno.writeTextFile(
      join(mygame, "drenv.toml"),
      '[dependencies.mylib]\npath = "../../repo"\n',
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
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("resolves the entrypoint by convention and vendors only lib/", async () => {
    const { lock } = await bundle(project);

    // lib/ contents land at the vendor root...
    assert(await exists(join(project.mygame, "vendor", "mylib", "mylib.rb")));
    assert(
      await exists(
        join(project.mygame, "vendor", "mylib", "mylib", "helper.rb"),
      ),
    );
    // ...and the repo's junk does not.
    assertFalse(
      await exists(join(project.mygame, "vendor", "mylib", "README.md")),
    );

    assertEquals(lock.dependencies[0].require, ["vendor/mylib/mylib.rb"]);
  });

  it("reconcile follows a changed library entrypoint into the lock and bundle", async () => {
    await Deno.writeTextFile(join(tmp, "repo", "lib", "old.rb"), "# old\n");
    await Deno.writeTextFile(join(tmp, "repo", "lib", "new.rb"), "# new\n");
    await Deno.writeTextFile(
      join(tmp, "repo", "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "old.rb"\n',
    );

    await bundle(project);

    await Deno.remove(join(tmp, "repo", "lib", "old.rb"));
    await Deno.writeTextFile(
      join(tmp, "repo", "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "new.rb"\n',
    );

    await reconcile(project);

    const lock = await readLock(project.lockPath);
    assertEquals(lock?.dependencies[0].require, ["vendor/mylib/new.rb"]);
    const generated = await Deno.readTextFile(
      join(project.mygame, "app", "drenv_bundle.rb"),
    );
    assert(generated.includes("require 'vendor/mylib/new.rb'"));
    assertFalse(generated.includes("old.rb"));
    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "mylib", "new.rb"),
      ),
      "# new\n",
    );
  });
});

describe("lockedToDeclaredSpec", () => {
  const locked = {
    name: "timer",
    source: "git:/tmp/timer.git",
    ref: "abc123",
    require: ["vendor/timer/timer.rb"],
  };

  it("drops a resolved sha the manifest did not declare", () => {
    const spec = lockedToDeclaredSpec(locked);
    assertEquals(spec.ref, undefined);
    assertEquals(spec.git, "/tmp/timer.git");
    assertEquals(spec.tag, undefined);
    assertEquals(spec.branch, undefined);
  });

  it("keeps a commit ref the manifest declared", () => {
    assertEquals(
      lockedToDeclaredSpec({ ...locked, declared_ref: "abc123" }).ref,
      "abc123",
    );
  });

  it("drops the resolved sha when a tag or branch is the pin", () => {
    assertEquals(
      lockedToDeclaredSpec({ ...locked, tag: "v1" }).ref,
      undefined,
    );
    assertEquals(lockedToDeclaredSpec({ ...locked, tag: "v1" }).tag, "v1");
    assertEquals(
      lockedToDeclaredSpec({ ...locked, branch: "main" }).ref,
      undefined,
    );
    assertEquals(
      lockedToDeclaredSpec({ ...locked, branch: "main" }).branch,
      "main",
    );
  });

  it("keeps a ref the manifest declared next to a tag", () => {
    assertEquals(
      lockedToDeclaredSpec({
        ...locked,
        tag: "v1",
        declared_ref: "abc123",
      }).ref,
      "abc123",
    );
    assertEquals(
      lockedToDeclaredSpec({ ...locked, tag: "v1" }).ref,
      undefined,
    );
  });
});

describe("bundler (url reconcile)", () => {
  let tmp: string;
  let project: Project;
  let server: Deno.HttpServer;
  let body: string;
  let url: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-url-" });
    body = "# locked\n";
    server = Deno.serve(
      { port: 0, hostname: "127.0.0.1", onListen() {} },
      () => new Response(body),
    );
    const port = (server.addr as Deno.NetAddr).port;
    url = `http://127.0.0.1:${port}/widget.rb`;

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(join(mygame, "app"));
    await Deno.writeTextFile(
      join(mygame, "drenv.toml"),
      `[dependencies.widget]\nurl = "${url}"\n`,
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
  });

  afterEach(async () => {
    await server.shutdown();
    await Deno.remove(tmp, { recursive: true });
  });

  it("rejects a re-download that still does not match the lock", async () => {
    await bundle(project);
    const lockBefore = await Deno.readTextFile(project.lockPath);
    const integrity = (await readLock(project.lockPath))?.dependencies[0]
      ?.integrity;
    assert(integrity);

    await Deno.writeTextFile(
      join(project.mygame, "vendor", "widget", "widget.rb"),
      "# tampered\n",
    );
    body = "# other\n";

    await assertRejects(
      () => reconcile(project),
      Error,
      "does not match the lockfile",
    );
    assertEquals(await Deno.readTextFile(project.lockPath), lockBefore);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.integrity,
      integrity,
    );
    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "widget", "widget.rb"),
      ),
      "# tampered\n",
    );
  });

  it("accepts a re-download that restores the locked bytes", async () => {
    await bundle(project);
    const lockBefore = await Deno.readTextFile(project.lockPath);
    const integrity = (await readLock(project.lockPath))?.dependencies[0]
      ?.integrity;

    await Deno.writeTextFile(
      join(project.mygame, "vendor", "widget", "widget.rb"),
      "# tampered\n",
    );

    await reconcile(project);

    assertEquals(await Deno.readTextFile(project.lockPath), lockBefore);
    assertEquals(
      (await readLock(project.lockPath))?.dependencies[0]?.integrity,
      integrity,
    );
    assertEquals(
      await Deno.readTextFile(
        join(project.mygame, "vendor", "widget", "widget.rb"),
      ),
      "# locked\n",
    );
  });
});
