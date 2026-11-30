import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { join } from "@std/path";

import type { DependencySpec } from "../manifest.ts";
import type { VendorContext } from "./resolve.ts";
import { vendorUrl } from "./url.ts";

describe("vendorUrl", () => {
  let tmp: string;
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-url-" });
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string): VendorContext => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  const mockDownload = (body: string) => {
    globalThis.fetch = () =>
      Promise.resolve(new Response(body, { status: 200 }));
  };

  it("writes a single safe filename into vendor/<name>", async () => {
    mockDownload("# lib\n");
    const mygame = join(tmp, "mygame");
    await ensureDir(mygame);
    const spec: DependencySpec = {
      name: "widget",
      url: "https://example.com/files/widget.rb",
      entrypoint: "widget.rb",
    };

    const result = await vendorUrl(spec, ctx(mygame));

    assertEquals(result.locked.require, ["vendor/widget/widget.rb"]);
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "widget", "widget.rb")),
      "# lib\n",
    );
  });

  it("rejects an entrypoint that is not a single path segment", async () => {
    mockDownload("PWNED");
    const mygame = join(tmp, "mygame");
    const dest = join(mygame, "vendor", "lib");
    await ensureDir(dest);
    await Deno.writeTextFile(join(dest, "keep.rb"), "keep");
    const escaped = join(mygame, "vendor", "secret");
    const spec: DependencySpec = {
      name: "lib",
      url: "https://example.com/lib.rb",
      entrypoint: "foo/../../secret",
    };

    await assertRejects(
      () => vendorUrl(spec, ctx(mygame)),
      Error,
      "single path segment",
    );
    assertEquals(await Deno.readTextFile(join(dest, "keep.rb")), "keep");
    assert(!(await exists(escaped)));
    assert(!(await exists(join(dest, "foo"))));
  });

  it("rejects a nested entrypoint and '.' or '..'", async () => {
    mockDownload("PWNED");
    const mygame = join(tmp, "mygame");
    const names = ["foo/bar.rb", ".", "..", "foo\\bar.rb"];

    for (const entrypoint of names) {
      const dest = join(mygame, "vendor", "lib");
      await ensureDir(dest);
      await Deno.writeTextFile(join(dest, "keep.rb"), "keep");
      const spec: DependencySpec = {
        name: "lib",
        url: "https://example.com/lib.rb",
        entrypoint,
      };

      await assertRejects(
        () => vendorUrl(spec, ctx(mygame)),
        Error,
        "single path segment",
      );
      assertEquals(
        await Deno.readTextFile(join(dest, "keep.rb")),
        "keep",
        entrypoint,
      );
    }
  });
});
