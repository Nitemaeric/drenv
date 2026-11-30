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

  const urlOf = (input: string | URL | Request) => {
    if (typeof input === "string") return input;
    if (input instanceof URL) return input.href;
    return input.url;
  };

  const mockRelease = (
    assets: { name: string; browser_download_url: string; state?: string }[],
    requested: string[],
  ) => {
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = urlOf(input);
      requested.push(url);
      if (url.includes("/releases/latest")) {
        return Promise.resolve(
          new Response(
            JSON.stringify({ tag_name: "v9.9.9", assets }),
            { status: 200 },
          ),
        );
      }
      return Promise.resolve(new Response("NOT_A_BINARY", { status: 502 }));
    }) as typeof fetch;
  };

  const assertBinaryUntouched = async () => {
    if (backup) {
      assertEquals(await Deno.readFile(drenvBinPath), backup);
    } else {
      await assertRejects(() => Deno.stat(drenvBinPath), Deno.errors.NotFound);
    }
  };

  it("selects the exact target asset, not a longer triple or its checksum", async () => {
    await rememberBinary();
    // `gnu` is a prefix of `gnueabihf` on this triple; the same prefix bug
    // exists for whatever Deno.build.target this process was built with.
    const triple = Deno.build.target;
    const realUrl = "https://example.invalid/real-binary";
    const requested: string[] = [];
    mockRelease([
      {
        name: `${triple}eabihf.drenv`,
        state: "uploaded",
        browser_download_url: "https://example.invalid/longer-triple",
      },
      {
        name: `${triple}eabihf.drenv.sha256`,
        state: "uploaded",
        browser_download_url: "https://example.invalid/longer-checksum",
      },
      {
        name: `${triple}.drenv`,
        state: "uploaded",
        browser_download_url: realUrl,
      },
    ], requested);

    await assertRejects(
      () => selfUpdate(),
      Error,
      "drenv: failed to download the update (status 502)",
    );
    assertEquals(
      requested.filter((url) => !url.includes("/releases/latest")),
      [realUrl],
    );
    await assertBinaryUntouched();
  });

  it("selects a path-segment target instead of an earlier longer triple", async () => {
    await rememberBinary();
    const triple = Deno.build.target;
    const realUrl = "https://example.invalid/path-segment";
    const requested: string[] = [];
    mockRelease([
      {
        name: `${triple}eabihf.drenv`,
        state: "uploaded",
        browser_download_url: "https://example.invalid/longer-triple",
      },
      {
        name: `dist/${triple}/drenv`,
        state: "uploaded",
        browser_download_url: realUrl,
      },
    ], requested);

    await assertRejects(
      () => selfUpdate(),
      Error,
      "drenv: failed to download the update (status 502)",
    );
    assertEquals(
      requested.filter((url) => !url.includes("/releases/latest")),
      [realUrl],
    );
    await assertBinaryUntouched();
  });

  it("skips a starter asset and downloads the later uploaded asset", async () => {
    await rememberBinary();
    const uploadedUrl = "https://example.invalid/uploaded";
    const requested: string[] = [];
    mockRelease([
      {
        name: targetAsset,
        state: "starter",
        browser_download_url: "https://example.invalid/starter",
      },
      {
        name: targetAsset,
        state: "uploaded",
        browser_download_url: uploadedUrl,
      },
    ], requested);

    await assertRejects(
      () => selfUpdate(),
      Error,
      "drenv: failed to download the update (status 502)",
    );
    assertEquals(
      requested.filter((url) => !url.includes("/releases/latest")),
      [uploadedUrl],
    );
    await assertBinaryUntouched();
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
