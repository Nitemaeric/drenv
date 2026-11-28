import { afterEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertRejects } from "@std/assert";

import selfUpdate from "./self-update.ts";
import { drenvBinPath } from "../constants.ts";

const originalFetch = globalThis.fetch;

const targetAsset = `${Deno.build.target}.drenv`;

describe("selfUpdate", () => {
  let backup: Uint8Array | null;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (backup) {
      await Deno.writeFile(drenvBinPath, backup);
    }
    await Deno.remove(`${drenvBinPath}.new`).catch(() => {});
    await Deno.remove(`${drenvBinPath}.old`).catch(() => {});
  });

  const rememberBinary = async () => {
    try {
      backup = await Deno.readFile(drenvBinPath);
    } catch {
      backup = null;
    }
  };

  it("fails a non-OK latest-release response without reading tag_name", async () => {
    await rememberBinary();
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(JSON.stringify({ message: "Not Found" }), { status: 404 }),
      )) as typeof fetch;

    await assertRejects(
      () => selfUpdate(),
      Error,
      "drenv: failed to read the latest release (status 404)",
    );
    if (backup) {
      assertEquals(await Deno.readFile(drenvBinPath), backup);
    }
  });

  it("does not install a non-OK asset body", async () => {
    await rememberBinary();
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
      if (url.includes("/releases/latest")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              tag_name: "v9.9.9",
              assets: [{
                name: targetAsset,
                browser_download_url: "https://example.invalid/drenv",
              }],
            }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("NOT_A_BINARY", { status: 502 }));
    }) as typeof fetch;

    await assertRejects(
      () => selfUpdate(),
      Error,
      "drenv: failed to download the update (status 502)",
    );
    if (backup) {
      assertEquals(await Deno.readFile(drenvBinPath), backup);
    } else {
      await assertRejects(() => Deno.stat(drenvBinPath), Deno.errors.NotFound);
    }
  });
});
