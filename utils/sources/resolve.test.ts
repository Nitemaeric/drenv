import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import { resolveEntrypoint, stageIntoVendor } from "./resolve.ts";

describe("resolveEntrypoint", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-resolve-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("uses an explicit override, rooted at the fetched tree", async () => {
    assertEquals(
      await resolveEntrypoint(tmp, "conjuration", "lib/conjuration.rb"),
      { root: ".", entrypoint: "lib/conjuration.rb", include: [] },
    );
  });

  it("reads the library's [package] declaration", async () => {
    await Deno.writeTextFile(
      join(tmp, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "conjuration.rb"\n',
    );

    assertEquals(await resolveEntrypoint(tmp, "conjuration"), {
      root: "lib",
      entrypoint: "conjuration.rb",
      include: [],
    });
  });

  it("defaults the [package] root to '.'", async () => {
    await Deno.writeTextFile(
      join(tmp, "drenv.toml"),
      '[package]\nentrypoint = "main.rb"\n',
    );

    assertEquals(await resolveEntrypoint(tmp, "x"), {
      root: ".",
      entrypoint: "main.rb",
      include: [],
    });
  });

  it("reads [package] include paths", async () => {
    await Deno.writeTextFile(
      join(tmp, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "x.rb"\ninclude = ["sprites", "data"]\n',
    );

    assertEquals(await resolveEntrypoint(tmp, "x"), {
      root: "lib",
      entrypoint: "x.rb",
      include: ["sprites", "data"],
    });
  });

  it("falls back to lib/<name>.rb by convention", async () => {
    await ensureDir(join(tmp, "lib"));
    await Deno.writeTextFile(join(tmp, "lib", "conjuration.rb"), "");

    assertEquals(await resolveEntrypoint(tmp, "conjuration"), {
      root: "lib",
      entrypoint: "conjuration.rb",
      include: [],
    });
  });

  it("falls back to <name>.rb at the root", async () => {
    await Deno.writeTextFile(join(tmp, "draco.rb"), "");

    assertEquals(await resolveEntrypoint(tmp, "draco"), {
      root: ".",
      entrypoint: "draco.rb",
      include: [],
    });
  });

  it("throws when nothing matches", async () => {
    await assertRejects(
      () => resolveEntrypoint(tmp, "mystery"),
      Error,
      "couldn't determine an entrypoint",
    );
  });
});

describe("stageIntoVendor", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-stage-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string) => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  it("vendors declared asset paths alongside the code", async () => {
    // A library with lib/<name>.rb plus a top-level sprites/ directory.
    const staging = join(tmp, "lib-src");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites", "glyphs"));
    await Deno.writeTextFile(
      join(staging, "lib", "dragon_input.rb"),
      "# lib\n",
    );
    await Deno.writeTextFile(
      join(staging, "sprites", "glyphs", "xbox_a.png"),
      "PNG",
    );
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "dragon_input.rb"\ninclude = ["sprites"]\n',
    );

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const { require } = await stageIntoVendor(
      staging,
      ctx(mygame),
      "dragon_input",
    );

    assertEquals(require, "vendor/dragon_input/dragon_input.rb");
    // Code is vendored (root flattened)...
    assert(
      await exists(join(mygame, "vendor", "dragon_input", "dragon_input.rb")),
    );
    // ...and so are the declared assets, preserving their path.
    assert(
      await exists(
        join(
          mygame,
          "vendor",
          "dragon_input",
          "sprites",
          "glyphs",
          "xbox_a.png",
        ),
      ),
    );
  });

  it("rejects an include path that escapes the vendor directory", async () => {
    const staging = join(tmp, "evil");
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "x.rb"), "");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "x.rb"\ninclude = ["../secrets"]\n',
    );

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "x"),
      Error,
      "invalid include path",
    );
  });
});

describe("stageIntoVendor path safety", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-stage-safe-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string) => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  const seed = async (staging: string) => {
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# original\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\n',
    );
  };

  const prime = async () => {
    const staging = join(tmp, "src");
    await seed(staging);
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);
    await stageIntoVendor(staging, ctx(mygame), "lib");
    const vendor = join(mygame, "vendor", "lib");
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "keep");
    return { staging, mygame, vendor };
  };

  it("keeps the previous vendor copy when an include path contains ..", async () => {
    const { staging, vendor } = await prime();
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["../secrets"]\n',
    );

    await assertRejects(
      () => stageIntoVendor(staging, ctx(join(tmp, "game", "mygame")), "lib"),
      Error,
      "invalid include path",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(
      await Deno.readTextFile(join(vendor, "lib.rb")),
      "# original\n",
    );
  });

  it("keeps the previous vendor copy when an include path is absolute", async () => {
    const { staging, vendor } = await prime();
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["/tmp/secrets"]\n',
    );

    await assertRejects(
      () => stageIntoVendor(staging, ctx(join(tmp, "game", "mygame")), "lib"),
      Error,
      "invalid include path",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
  });

  it("keeps the previous vendor copy when an include path is missing", async () => {
    const { staging, vendor } = await prime();
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["nope"]\n',
    );

    await assertRejects(
      () => stageIntoVendor(staging, ctx(join(tmp, "game", "mygame")), "lib"),
      Error,
      "include path 'nope' not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(
      await Deno.readTextFile(join(vendor, "lib.rb")),
      "# original\n",
    );
  });

  it("keeps the previous vendor copy when the entrypoint is gone", async () => {
    const { staging, vendor } = await prime();
    await Deno.remove(join(staging, "lib", "lib.rb"));

    await assertRejects(
      () => stageIntoVendor(staging, ctx(join(tmp, "game", "mygame")), "lib"),
      Error,
      "entrypoint 'lib.rb' not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(
      await Deno.readTextFile(join(vendor, "lib.rb")),
      "# original\n",
    );
  });

  it("rejects a package root that escapes the staging directory", async () => {
    const staging = join(tmp, "staging");
    const outside = join(tmp, "secret");
    await ensureDir(staging);
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "secret.rb"), "SECRET");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "foo/../../secret"\nentrypoint = "secret.rb"\n',
    );

    const mygame = join(tmp, "game", "mygame");
    await ensureDir(join(mygame, "vendor", "pkg"));
    await Deno.writeTextFile(
      join(mygame, "vendor", "pkg", "keep.rb"),
      "keep",
    );

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "escapes",
    );
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "pkg", "keep.rb")),
      "keep",
    );
    assert(!(await exists(join(mygame, "vendor", "pkg", "secret.rb"))));
    assertEquals(await Deno.readTextFile(join(outside, "secret.rb")), "SECRET");
  });

  it("rejects dependency names that escape vendor/<name> before removing", async () => {
    const staging = join(tmp, "src");
    await seed(staging);
    const names = ["", ".", "..", "foo/bar", "foo\\bar", "foo..bar", "../x"];

    for (const [index, name] of names.entries()) {
      // `..` in the directory name is a parent segment on Windows.
      const mygame = join(tmp, `game-${index}`);
      await ensureDir(join(mygame, "vendor", "other"));
      await Deno.writeTextFile(join(mygame, "keep.txt"), "game");
      await Deno.writeTextFile(
        join(mygame, "vendor", "other", "keep.rb"),
        "keep",
      );

      await assertRejects(
        () => stageIntoVendor(staging, ctx(mygame), name),
        Error,
        "invalid dependency name",
      );
      assertEquals(
        await Deno.readTextFile(join(mygame, "vendor", "other", "keep.rb")),
        "keep",
        `name ${name} removed vendor`,
      );
      assertEquals(
        await Deno.readTextFile(join(mygame, "keep.txt")),
        "game",
        `name ${name} removed the game directory`,
      );
      assert(
        !(await exists(join(mygame, "vendor", "foo"))),
        `name ${name} nested under vendor/foo`,
      );
    }
  });
});

describe("stageIntoVendor caching", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-cache-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string) => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  // A library with lib/<name>.rb code plus a declared sprites/ asset directory.
  const seed = async (staging: string) => {
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(join(staging, "sprites", "a.png"), "PNG");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["sprites"]\n',
    );
  };

  const stage = (staging: string, mygame: string, cache = true) =>
    stageIntoVendor(staging, ctx(mygame), "lib", undefined, { cache });

  const setup = async () => {
    const staging = join(tmp, "src");
    await seed(staging);
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);
    return { staging, mygame };
  };

  it("skips the copy when the source is unchanged", async () => {
    const { staging, mygame } = await setup();

    assertEquals((await stage(staging, mygame)).staged, true);
    assertEquals((await stage(staging, mygame)).staged, false);
  });

  it("skips the copy for a nested include file and a nested include directory", async () => {
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const nestedFile = join(tmp, "nested-file");
    await ensureDir(join(nestedFile, "lib"));
    await ensureDir(join(nestedFile, "metadata"));
    await Deno.writeTextFile(join(nestedFile, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(join(nestedFile, "metadata", "app.json"), "{}\n");
    await Deno.writeTextFile(
      join(nestedFile, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["metadata/app.json"]\n',
    );
    assertEquals((await stage(nestedFile, mygame)).staged, true);
    assertEquals((await stage(nestedFile, mygame)).staged, false);

    const nestedDir = join(tmp, "nested-dir");
    await ensureDir(join(nestedDir, "lib"));
    await ensureDir(join(nestedDir, "sprites", "glyphs"));
    await Deno.writeTextFile(join(nestedDir, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(
      join(nestedDir, "sprites", "glyphs", "a.png"),
      "PNG",
    );
    await Deno.writeTextFile(
      join(nestedDir, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["sprites/glyphs"]\n',
    );
    assertEquals((await stage(nestedDir, mygame)).staged, true);
    assertEquals((await stage(nestedDir, mygame)).staged, false);
  });

  it("re-vendors when a source file changes", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# changed\n");

    assertEquals((await stage(staging, mygame)).staged, true);
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "lib", "lib.rb")),
      "# changed\n",
    );
  });

  it("re-vendors when an included asset changes", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.writeTextFile(join(staging, "sprites", "a.png"), "PNG2");

    assertEquals((await stage(staging, mygame)).staged, true);
    assertEquals(
      await Deno.readTextFile(
        join(mygame, "vendor", "lib", "sprites", "a.png"),
      ),
      "PNG2",
    );
  });

  it("re-vendors when the vendor directory is missing", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.remove(join(mygame, "vendor", "lib"), { recursive: true });

    assertEquals((await stage(staging, mygame)).staged, true);
    assert(await exists(join(mygame, "vendor", "lib", "lib.rb")));
  });

  it("re-vendors a deleted vendored file even when the source is unchanged", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.remove(join(mygame, "vendor", "lib", "sprites", "a.png"));

    assertEquals((await stage(staging, mygame)).staged, true);
    assert(await exists(join(mygame, "vendor", "lib", "sprites", "a.png")));
  });

  it("always re-copies without the cache option", async () => {
    const { staging, mygame } = await setup();

    assertEquals((await stage(staging, mygame, false)).staged, true);
    assertEquals((await stage(staging, mygame, false)).staged, true);
  });

  it("throws when a newly declared include path does not exist", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["sprites", "nope"]\n',
    );

    await assertRejects(
      () => stage(staging, mygame),
      Error,
      "include path 'nope' not found",
    );
  });

  it("does not cache a hit when the entrypoint file is gone", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "missing.rb"\ninclude = ["sprites"]\n',
    );

    await assertRejects(
      () => stage(staging, mygame),
      Error,
      "entrypoint 'missing.rb' not found",
    );
  });

  it("re-vendors when an empty directory is added under the package", async () => {
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await ensureDir(join(staging, "lib", "sounds"));

    assertEquals((await stage(staging, mygame)).staged, true);
    assert(
      await exists(join(mygame, "vendor", "lib", "sounds"), {
        isDirectory: true,
      }),
    );
  });

  it("re-vendors when an empty included directory is deleted from vendor", async () => {
    const { staging, mygame } = await setup();
    await Deno.remove(join(staging, "sprites", "a.png"));

    assertEquals((await stage(staging, mygame)).staged, true);
    const vendored = join(mygame, "vendor", "lib", "sprites");
    assert(await exists(vendored, { isDirectory: true }));

    await Deno.remove(vendored, { recursive: true });

    assertEquals((await stage(staging, mygame)).staged, true);
    assert(await exists(vendored, { isDirectory: true }));
  });

  it("re-vendors when a file's executable bit changes", async () => {
    if (Deno.build.os === "windows") return;
    const { staging, mygame } = await setup();
    await stage(staging, mygame);

    await Deno.chmod(join(staging, "lib", "lib.rb"), 0o755);

    assertEquals((await stage(staging, mygame)).staged, true);
    const mode = (await Deno.stat(join(mygame, "vendor", "lib", "lib.rb")))
      .mode ?? 0;
    assert((mode & 0o111) !== 0, "executable bit was not copied");
    assertEquals((await stage(staging, mygame)).staged, false);
  });
});

describe("stageIntoVendor escapes", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-stage-escape-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string) => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  it("rejects an entrypoint outside the package before removing vendor", async () => {
    const staging = join(tmp, "nest", "staging");
    const outside = join(tmp, "outside.rb");
    await ensureDir(staging);
    await Deno.writeTextFile(outside, "OUTSIDE");
    await Deno.writeTextFile(join(staging, "inside.rb"), "INSIDE");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = "../../outside.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "keep");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "escapes the vendor directory",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(await Deno.readTextFile(outside), "OUTSIDE");
  });

  it("accepts an entrypoint that normalizes back inside the package", async () => {
    const staging = join(tmp, "staging");
    await ensureDir(staging);
    await Deno.writeTextFile(join(staging, "lib.rb"), "# lib\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = "lib/../lib.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");
    assertEquals(result.require, "vendor/pkg/lib/../lib.rb");
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "pkg", "lib.rb")),
      "# lib\n",
    );
  });

  it("rejects a package root reached through a symlink", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(join(outside, "nested"));
    await Deno.writeTextFile(join(outside, "nested", "secret.txt"), "SECRET");
    const staging = join(tmp, "staging");
    await ensureDir(staging);
    await Deno.symlink(outside, join(staging, "linked"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "linked/nested"\nentrypoint = "secret.txt"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "keep");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "escapes the source",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(await exists(join(vendor, "secret.txt")), false);
    assertEquals(
      await Deno.readTextFile(join(outside, "nested", "secret.txt")),
      "SECRET",
    );
  });

  it("rejects an include reached through a symlink", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(join(outside, "nested"));
    await Deno.writeTextFile(join(outside, "nested", "secret.txt"), "SECRET");
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await Deno.symlink(outside, join(staging, "linked"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["linked/nested"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "keep");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "escapes the source",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "keep");
    assertEquals(await exists(join(vendor, "linked")), false);
  });

  it("does not copy an include through a symlink the package root staged", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "payload.txt"), "ORIGINAL");
    await Deno.writeTextFile(join(outside, "keep.txt"), "KEEP");

    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.symlink(outside, join(staging, "lib", "hole"));
    await ensureDir(join(staging, "hole"));
    await Deno.writeTextFile(join(staging, "hole", "payload.txt"), "PWNED");
    await ensureDir(join(staging, "hole", "nested"));
    await Deno.writeTextFile(
      join(staging, "hole", "nested", "payload.txt"),
      "PWNED",
    );
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["hole/payload.txt", "hole/nested"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(
      await Deno.readTextFile(join(outside, "payload.txt")),
      "ORIGINAL",
    );
    assertEquals(await Deno.readTextFile(join(outside, "keep.txt")), "KEEP");
    assertEquals(await exists(join(outside, "nested")), false);
  });

  it("does not delete an outside directory when the include is a symlink under that hole", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(join(outside, "nested"));
    await Deno.writeTextFile(
      join(outside, "nested", "precious.txt"),
      "PRECIOUS",
    );
    await Deno.writeTextFile(join(outside, "keep.txt"), "KEEP");
    const elsewhere = join(tmp, "elsewhere");
    await ensureDir(elsewhere);

    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.symlink(outside, join(staging, "lib", "hole"));
    await ensureDir(join(staging, "hole"));
    await Deno.symlink(elsewhere, join(staging, "hole", "nested"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["hole/nested"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(
      await Deno.readTextFile(join(outside, "nested", "precious.txt")),
      "PRECIOUS",
    );
    assertEquals(await Deno.readTextFile(join(outside, "keep.txt")), "KEEP");
    assertEquals((await Deno.lstat(join(outside, "nested"))).isSymlink, false);
  });

  it("re-copies a symlink whose target changed but whose bytes did not", async () => {
    if (Deno.build.os === "windows") return;
    const first = join(tmp, "a.txt");
    const second = join(tmp, "b.txt");
    await Deno.writeTextFile(first, "SAME");
    await Deno.writeTextFile(second, "SAME");
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.symlink(first, join(staging, "lib", "leak"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);
    await stageIntoVendor(staging, ctx(mygame), "pkg", undefined, {
      cache: true,
    });

    await Deno.remove(join(staging, "lib", "leak"));
    await Deno.symlink(second, join(staging, "lib", "leak"));
    const again = await stageIntoVendor(
      staging,
      ctx(mygame),
      "pkg",
      undefined,
      { cache: true },
    );

    assertEquals(again.staged, true);
    assertEquals(
      await Deno.readLink(join(mygame, "vendor", "pkg", "leak")),
      second,
    );
  });

  it("does not hash a symlink to a directory when the cache is warm", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside-dir");
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "hidden.txt"), "HIDDEN");
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.symlink(outside, join(staging, "lib", "linked-dir"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);
    await stageIntoVendor(staging, ctx(mygame), "pkg", undefined, {
      cache: true,
    });

    const again = await stageIntoVendor(
      staging,
      ctx(mygame),
      "pkg",
      undefined,
      { cache: true },
    );
    const linkPath = join(mygame, "vendor", "pkg", "linked-dir");
    assertEquals(again.staged, false);
    assert((await Deno.lstat(linkPath)).isSymlink);
    assertEquals(await Deno.readLink(linkPath), outside);
    assertEquals(
      await Deno.readTextFile(join(outside, "hidden.txt")),
      "HIDDEN",
    );
  });

  it("does not write includes through a package root that is a symlink", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "keep.txt"), "KEEP");
    await Deno.writeTextFile(join(outside, "lib.rb"), "LIB");

    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "sprites"));
    await Deno.symlink(outside, join(staging, "lib"));
    await Deno.writeTextFile(join(staging, "keep.txt"), "PWNED");
    await Deno.writeTextFile(join(staging, "payload.txt"), "PWNED");
    await Deno.writeTextFile(join(staging, "sprites", "a.png"), "PWNED");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["keep.txt", "payload.txt", "sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(await Deno.readTextFile(join(outside, "keep.txt")), "KEEP");
    assertEquals(await exists(join(outside, "payload.txt")), false);
    assertEquals(await exists(join(outside, "sprites", "a.png")), false);
  });

  it("does not delete an outside directory when an include symlink is copied through a symlinked package root", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(join(outside, "nested"));
    await Deno.writeTextFile(
      join(outside, "nested", "precious.txt"),
      "PRECIOUS",
    );
    await Deno.writeTextFile(join(outside, "keep.txt"), "KEEP");
    await Deno.writeTextFile(join(outside, "lib.rb"), "LIB");
    const elsewhere = join(tmp, "elsewhere");
    await ensureDir(elsewhere);

    const staging = join(tmp, "staging");
    await ensureDir(staging);
    await Deno.symlink(outside, join(staging, "lib"));
    await Deno.symlink(elsewhere, join(staging, "nested"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["nested"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(
      await Deno.readTextFile(join(outside, "nested", "precious.txt")),
      "PRECIOUS",
    );
    assertEquals(await Deno.readTextFile(join(outside, "keep.txt")), "KEEP");
    assertEquals((await Deno.lstat(join(outside, "nested"))).isSymlink, false);
  });

  it("keeps the previous vendor copy when an entrypoint climbs out of an include", async () => {
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# real\n");
    await Deno.writeTextFile(join(staging, "secret.rb"), "SECRET");
    await Deno.writeTextFile(join(staging, "sprites", "a.png"), "PNG");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "sprites/../secret.rb"\ninclude = ["sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
    assertEquals(await exists(join(vendor, "secret.rb")), false);
  });

  for (const entrypoint of [".git/config", ".DS_Store"]) {
    it(`keeps the previous vendor copy when the entrypoint is ${entrypoint}`, async () => {
      const staging = join(
        tmp,
        `staging-${entrypoint.replaceAll(/[^\w]+/g, "-")}`,
      );
      await ensureDir(join(staging, "lib", ".git"));
      await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# real\n");
      await Deno.writeTextFile(join(staging, "lib", ".git", "config"), "GIT\n");
      await Deno.writeTextFile(join(staging, "lib", ".DS_Store"), "DS\n");
      await Deno.writeTextFile(
        join(staging, "drenv.toml"),
        `[package]\nroot = "lib"\nentrypoint = "${entrypoint}"\n`,
      );
      const mygame = join(tmp, "game", "mygame");
      const vendor = join(mygame, "vendor", "pkg");
      await ensureDir(vendor);
      await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

      await assertRejects(
        () => stageIntoVendor(staging, ctx(mygame), "pkg"),
        Error,
        "not found",
      );
      assertEquals(
        await Deno.readTextFile(join(vendor, "sentinel.txt")),
        "SENT",
      );
    });
  }

  it("keeps the previous vendor copy when the entrypoint is under a .DS_Store directory", async () => {
    const staging = join(tmp, "staging-ds-dir");
    await ensureDir(join(staging, "foo", ".DS_Store"));
    await Deno.writeTextFile(
      join(staging, "foo", ".DS_Store", "config"),
      "DS\n",
    );
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = "foo/.DS_Store/config"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
  });

  it("copies an entrypoint under .github", async () => {
    const staging = join(tmp, "staging-github");
    await ensureDir(join(staging, ".github", "workflows"));
    await Deno.writeTextFile(
      join(staging, ".github", "workflows", "x"),
      "WORK\n",
    );
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = ".github/workflows/x"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");
    assertEquals(
      await Deno.readTextFile(
        join(mygame, "vendor", "pkg", ".github", "workflows", "x"),
      ),
      "WORK\n",
    );
  });

  it("rejects a package root named .git before removing vendor", async () => {
    const staging = join(tmp, "staging-git-root");
    await ensureDir(join(staging, "nested", ".git"));
    await Deno.writeTextFile(
      join(staging, "nested", ".git", "config"),
      "GIT\n",
    );
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "nested/.git"\nentrypoint = "config"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
    assertEquals(await exists(join(vendor, "config")), false);
  });

  it("rejects a package root that is a .DS_Store directory before removing vendor", async () => {
    const staging = join(tmp, "staging-ds-root");
    await ensureDir(join(staging, ".DS_Store"));
    await Deno.writeTextFile(join(staging, ".DS_Store", "config"), "DS\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = ".DS_Store"\nentrypoint = "config"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
  });

  it("copies a normal entrypoint when an ancestor directory is named .git", async () => {
    const staging = join(tmp, ".git", "modules", "pkg");
    await ensureDir(staging);
    await Deno.writeTextFile(join(staging, "lib.rb"), "LIB\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = "lib.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "pkg", "lib.rb")),
      "LIB\n",
    );
  });

  it("keeps the previous vendor copy when the entrypoint is only inside a directory symlink", async () => {
    if (Deno.build.os === "windows") return;
    const staging = join(tmp, "staging-link");
    const outside = join(tmp, "outside-link");
    await ensureDir(staging);
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "secret.rb"), "SECRET\n");
    await Deno.symlink("../outside-link", join(staging, "linked"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "."\nentrypoint = "linked/secret.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
    assertEquals(await exists(join(vendor, "linked", "secret.rb")), false);
    assertEquals(
      await Deno.readTextFile(join(outside, "secret.rb")),
      "SECRET\n",
    );
  });

  it("keeps the previous vendor copy when an include entrypoint crosses a directory symlink", async () => {
    if (Deno.build.os === "windows") return;
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "real"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(join(staging, "real", "glyph.rb"), "GLYPH\n");
    await Deno.symlink("../real", join(staging, "sprites", "linked"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "sprites/linked/glyph.rb"\ninclude = ["sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    await assertRejects(
      () => stageIntoVendor(staging, ctx(mygame), "pkg"),
      Error,
      "not found",
    );
    assertEquals(await Deno.readTextFile(join(vendor, "sentinel.txt")), "SENT");
    assertEquals(
      await exists(join(vendor, "sprites", "linked", "glyph.rb")),
      false,
    );
  });

  it("vendors an include file when the package root symlinks that directory", async () => {
    if (Deno.build.os === "windows") return;
    // lib/sprites -> ../sprites is a convenience link. The include is the
    // real directory, so sprites/glyph.rb is copied as a file.
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.symlink("../sprites", join(staging, "lib", "sprites"));
    await Deno.writeTextFile(join(staging, "sprites", "glyph.rb"), "GLYPH\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "sprites/glyph.rb"\ninclude = ["sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");

    const glyph = join(mygame, "vendor", "pkg", "sprites", "glyph.rb");
    assertEquals(result.require, "vendor/pkg/sprites/glyph.rb");
    assertEquals(await Deno.readTextFile(glyph), "GLYPH\n");
    assertEquals((await Deno.lstat(glyph)).isSymlink, false);
    assertEquals(
      await Deno.readTextFile(join(staging, "sprites", "glyph.rb")),
      "GLYPH\n",
    );
  });

  it("vendors an include opened through a parent directory symlink", async () => {
    if (Deno.build.os === "windows") return;
    // assets -> real, and the include is assets/sprites. The copy starts at
    // the real sprites directory, so glyph.rb is a file.
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "real", "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(
      join(staging, "real", "sprites", "glyph.rb"),
      "GLYPH\n",
    );
    await Deno.symlink("real", join(staging, "assets"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "assets/sprites/glyph.rb"\ninclude = ["assets/sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");

    const glyph = join(
      mygame,
      "vendor",
      "pkg",
      "assets",
      "sprites",
      "glyph.rb",
    );
    assertEquals(result.require, "vendor/pkg/assets/sprites/glyph.rb");
    assertEquals(await Deno.readTextFile(glyph), "GLYPH\n");
    assertEquals((await Deno.lstat(glyph)).isSymlink, false);
    assertEquals(
      await Deno.readTextFile(join(staging, "real", "sprites", "glyph.rb")),
      "GLYPH\n",
    );
  });

  it("vendors a later include when an earlier one is a directory symlink", async () => {
    if (Deno.build.os === "windows") return;
    // `assets` is the symlink. `assets/sprites` is the real directory, and
    // that second include is what copies glyph.rb.
    const staging = join(tmp, "staging");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "real", "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(
      join(staging, "real", "sprites", "glyph.rb"),
      "GLYPH\n",
    );
    await Deno.symlink("real", join(staging, "assets"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "assets/sprites/glyph.rb"\ninclude = ["assets", "assets/sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    const vendor = join(mygame, "vendor", "pkg");
    await ensureDir(vendor);
    await Deno.writeTextFile(join(vendor, "sentinel.txt"), "SENT");

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");

    const glyph = join(vendor, "assets", "sprites", "glyph.rb");
    assertEquals(result.require, "vendor/pkg/assets/sprites/glyph.rb");
    assertEquals(await Deno.readTextFile(glyph), "GLYPH\n");
    assertEquals((await Deno.lstat(glyph)).isSymlink, false);
  });

  it("copies a symlink package root as a symlink when nothing is included", async () => {
    if (Deno.build.os === "windows") return;
    const outside = join(tmp, "outside");
    await ensureDir(outside);
    await Deno.writeTextFile(join(outside, "lib.rb"), "LIB");
    await Deno.writeTextFile(join(outside, "keep.txt"), "KEEP");

    const staging = join(tmp, "staging");
    await ensureDir(staging);
    await Deno.symlink(outside, join(staging, "lib"));
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    await stageIntoVendor(staging, ctx(mygame), "pkg");

    const dest = join(mygame, "vendor", "pkg");
    assertEquals((await Deno.lstat(dest)).isSymlink, true);
    assertEquals(await Deno.readTextFile(join(outside, "keep.txt")), "KEEP");
  });

  it("vendors an entrypoint that lives in an include path starting with ./", async () => {
    const staging = join(tmp, "staging-dot-include");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "sprites", "glyph.rb"), "GLYPH\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "sprites/glyph.rb"\ninclude = ["./sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(result.require, "vendor/pkg/sprites/glyph.rb");
    assertEquals(
      await Deno.readTextFile(
        join(mygame, "vendor", "pkg", "sprites", "glyph.rb"),
      ),
      "GLYPH\n",
    );
  });

  it("vendors an entrypoint that lives in an include with a trailing slash", async () => {
    const staging = join(tmp, "staging-slash-include");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "sprites", "glyph.rb"), "GLYPH\n");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "sprites/glyph.rb"\ninclude = ["sprites/"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);

    const result = await stageIntoVendor(staging, ctx(mygame), "pkg");

    assertEquals(result.require, "vendor/pkg/sprites/glyph.rb");
    assertEquals(
      await Deno.readTextFile(
        join(mygame, "vendor", "pkg", "sprites", "glyph.rb"),
      ),
      "GLYPH\n",
    );
  });

  it("skips the copy when an unchanged include is written as ./sprites", async () => {
    const staging = join(tmp, "staging-dot-cache");
    await ensureDir(join(staging, "lib"));
    await ensureDir(join(staging, "sprites"));
    await Deno.writeTextFile(join(staging, "lib", "lib.rb"), "# lib\n");
    await Deno.writeTextFile(join(staging, "sprites", "a.png"), "PNG");
    await Deno.writeTextFile(
      join(staging, "drenv.toml"),
      '[package]\nroot = "lib"\nentrypoint = "lib.rb"\ninclude = ["./sprites"]\n',
    );
    const mygame = join(tmp, "game", "mygame");
    await ensureDir(mygame);
    const stage = () =>
      stageIntoVendor(staging, ctx(mygame), "pkg", undefined, { cache: true });

    assertEquals((await stage()).staged, true);
    const file = join(mygame, "vendor", "pkg", "lib.rb");
    const mtime = (await Deno.stat(file)).mtime;
    const again = await stage();
    assertEquals(again.staged, false);
    assertEquals((await Deno.stat(file)).mtime, mtime);
  });
});
