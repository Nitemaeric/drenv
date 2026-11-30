import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assert, assertEquals, assertRejects } from "@std/assert";
import { ensureDir, exists } from "@std/fs";
import { dirname, join } from "@std/path";
import {
  BlobWriter,
  configure,
  Uint8ArrayReader,
  ZipWriter,
} from "@zip-js/zip-js";

import type { DependencySpec } from "../manifest.ts";
import type { VendorContext } from "./resolve.ts";
import { vendorGithub } from "./github.ts";

configure({ useWebWorkers: false });

const zipBlob = async (files: Record<string, string>): Promise<Blob> => {
  const writer = new ZipWriter(new BlobWriter("application/zip"));
  const enc = new TextEncoder();
  for (const [name, text] of Object.entries(files)) {
    await writer.add(name, new Uint8ArrayReader(enc.encode(text)));
  }
  return await writer.close();
};

describe("vendorGithub zip entries", () => {
  let tmp: string;
  const realFetch = globalThis.fetch;
  const leaks: string[] = [];

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-gh-test-" });
  });

  afterEach(async () => {
    globalThis.fetch = realFetch;
    for (const leak of leaks) await Deno.remove(leak).catch(() => {});
    leaks.length = 0;
    await Deno.remove(tmp, { recursive: true });
  });

  const ctx = (mygame: string): VendorContext => ({
    mygame,
    manifestDir: mygame,
    log: () => {},
  });

  const mockZip = (bytes: Blob) => {
    globalThis.fetch = (input) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.includes("codeload.github.com")) {
        return Promise.resolve(new Response(bytes, { status: 200 }));
      }
      return Promise.resolve(new Response("", { status: 404 }));
    };
  };

  const spec = (name: string): DependencySpec => ({
    name,
    github: "owner/repo",
    ref: "main",
  });

  it("extracts a normal archive under the staging directory", async () => {
    const bytes = await zipBlob({
      "repo-main/drenv.toml":
        '[package]\nroot = "lib"\nentrypoint = "widget.rb"\n',
      "repo-main/lib/widget.rb": "# widget\n",
    });
    mockZip(bytes);
    const mygame = join(tmp, "mygame");
    await ensureDir(mygame);

    const result = await vendorGithub(spec("widget"), ctx(mygame));

    assertEquals(result.locked.require, ["vendor/widget/widget.rb"]);
    assertEquals(
      await Deno.readTextFile(join(mygame, "vendor", "widget", "widget.rb")),
      "# widget\n",
    );
  });

  it("rejects a zip entry whose stripped path contains ..", async () => {
    const probe = await Deno.makeTempDir({ prefix: "drenv-probe-" });
    const leak = join(
      dirname(probe),
      `drenv-zip-leak-${crypto.randomUUID()}.txt`,
    );
    leaks.push(leak, probe);
    const bytes = await zipBlob({
      [`repo-main/../${leak.split("/").pop()}`]: "LEAK",
    });
    mockZip(bytes);
    const mygame = join(tmp, "mygame");
    await ensureDir(mygame);

    await assertRejects(
      () => vendorGithub(spec("widget"), ctx(mygame)),
      Error,
      "escapes the staging directory",
    );
    assert(!(await exists(leak)), "zip entry wrote outside staging");
  });

  it("rejects a zip entry whose stripped path is absolute", async () => {
    const abs = join(tmp, "abs-leak.txt");
    const bytes = await zipBlob({
      // Leading slash on the stripped path: `repo-main/` + `/tmp/...`.
      [`repo-main/${abs}`]: "LEAK",
      "repo-main/drenv.toml":
        '[package]\nroot = "lib"\nentrypoint = "widget.rb"\n',
      "repo-main/lib/widget.rb": "# widget\n",
    });
    mockZip(bytes);
    const mygame = join(tmp, "mygame");
    await ensureDir(mygame);

    await assertRejects(
      () => vendorGithub(spec("widget"), ctx(mygame)),
      Error,
      "escapes the staging directory",
    );
    assert(!(await exists(abs)));
    assert(!(await exists(join(mygame, "vendor", "widget"))));
  });
});
