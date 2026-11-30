import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertStringIncludes } from "@std/assert";
import { join } from "@std/path";

import { writeBundleFile } from "./bundle-file.ts";
import type { LockedDependency, Lockfile } from "./lockfile.ts";

const lock = (dependencies: LockedDependency[]): Lockfile => ({
  lockfile_version: 1,
  manifest_digest: "test",
  dependencies,
});

describe("writeBundleFile", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-bundle-file-" });
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  const read = () => Deno.readTextFile(join(tmp, "app", "drenv_bundle.rb"));

  it("escapes quotes and backslashes in require paths", async () => {
    const requirePaths = [
      "vendor/player/player's.rb",
      "vendor/player/a\\b.rb",
      "vendor/o\\'s.rb",
    ];
    const dependencies = [{
      name: "player",
      source: "path:../player",
      require: requirePaths,
    }];

    await writeBundleFile(tmp, lock(dependencies));

    const text = await read();
    assertEquals(
      text.split("\n").filter((line) => line.startsWith("require ")),
      [
        "require 'vendor/player/player\\'s.rb'",
        "require 'vendor/player/a\\\\b.rb'",
        "require 'vendor/o\\\\\\'s.rb'",
      ],
    );
    assertEquals(dependencies[0].require, [
      "vendor/player/player's.rb",
      "vendor/player/a\\b.rb",
      "vendor/o\\'s.rb",
    ]);
  });

  it("keeps a newline in the source comment from becoming code", async () => {
    await writeBundleFile(
      tmp,
      lock([{
        name: "weird",
        source: "path:../we\r\nird",
        require: ["vendor/weird/lib.rb"],
      }]),
    );

    const text = await read();
    for (const line of text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed === "") continue;
      assert(
        trimmed.startsWith("#") || trimmed.startsWith("require "),
        `line escaped the comment: ${JSON.stringify(line)}`,
      );
    }
    assertEquals(text.includes("\r"), false);
    assertStringIncludes(text, "# weird (path:../we\\r\\nird)");
    assertStringIncludes(text, "require 'vendor/weird/lib.rb'");
  });
});
