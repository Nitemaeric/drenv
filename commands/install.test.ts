import { afterEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertRejects, assertThrows } from "@std/assert";

import {
  drOrgPlatform,
  matchesTier,
  resolveItchDownloadKey,
} from "./install.ts";
import { validateTier } from "../utils/tier.ts";

describe("validateTier", () => {
  it("accepts the known tiers, case-insensitively", () => {
    assertEquals(validateTier("standard"), "standard");
    assertEquals(validateTier("PRO"), "pro");
    assertEquals(validateTier(" Indie "), "indie");
  });

  it("throws on an unknown tier", () => {
    assertThrows(() => validateTier("ultimate"), Error, "unknown tier");
  });
});

describe("drOrgPlatform", () => {
  it("maps Linux ARM64 to the pi endpoint", () => {
    assertEquals(drOrgPlatform["aarch64-unknown-linux-gnu"], "pi");
  });

  it("maps Linux x86_64 to the linux endpoint", () => {
    assertEquals(drOrgPlatform["x86_64-unknown-linux-gnu"], "linux");
  });
});

const DRAGONRUBY_GAME_ID = 404609;
const originalFetch = globalThis.fetch;

const ownedKey = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status });

describe("resolveItchDownloadKey", () => {
  let reauths: number;

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  const stubOwnedKeys = (
    respond: (attempt: number) => Response | Promise<Response>,
  ) => {
    let attempt = 0;
    globalThis.fetch = ((input: string | URL | Request) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
        ? input.href
        : input.url;
      if (!url.includes("/profile/owned-keys")) {
        return Promise.reject(new Error(`unexpected fetch ${url}`));
      }
      attempt++;
      return Promise.resolve(respond(attempt));
    }) as typeof fetch;
  };

  const resolve = (respond: (attempt: number) => Response) => {
    reauths = 0;
    stubOwnedKeys(respond);
    return resolveItchDownloadKey("stale-key", () => {
      reauths++;
      return Promise.resolve("fresh-key");
    });
  };

  it("re-authenticates once when the key is rejected", async () => {
    const resolved = await resolve((attempt) =>
      attempt === 1 ? ownedKey({ errors: ["invalid key"] }, 401) : ownedKey({
        owned_keys: [{ game_id: DRAGONRUBY_GAME_ID, id: 42 }],
      })
    );

    assertEquals(reauths, 1);
    assertEquals(resolved.apiKey, "fresh-key");
    assertEquals(resolved.downloadKeyId, 42);
  });

  it("treats 403 and a 200 invalid-key body as auth failures", async () => {
    await resolve((attempt) =>
      attempt === 1 ? new Response("denied", { status: 403 }) : ownedKey({
        owned_keys: [{ game_id: DRAGONRUBY_GAME_ID, id: 7 }],
      })
    );
    assertEquals(reauths, 1);

    reauths = 0;
    await resolve((attempt) =>
      attempt === 1 ? ownedKey({ errors: ["invalid key"] }, 200) : ownedKey({
        owned_keys: [{ game_id: DRAGONRUBY_GAME_ID, id: 8 }],
      })
    );
    assertEquals(reauths, 1);
  });

  it("does not re-authenticate for a non-auth error", async () => {
    await assertRejects(
      () => resolve(() => ownedKey({ errors: ["server exploded"] }, 500)),
      Error,
      "server exploded",
    );
    assertEquals(reauths, 0);

    await assertRejects(
      () => resolve(() => ownedKey({ owned_keys: [] })),
      Error,
      "no DragonRuby GTK purchase",
    );
    assertEquals(reauths, 0);
  });

  it("surfaces a second auth failure instead of prompting again", async () => {
    await assertRejects(
      () => resolve(() => ownedKey({ errors: ["invalid key"] }, 401)),
      Error,
      "invalid key",
    );
    assertEquals(reauths, 1);
  });
});

describe("matchesTier", () => {
  it("treats non-pro/indie uploads as standard", () => {
    assertEquals(matchesTier("dragonruby-gtk-macos.zip", "standard"), true);
    assertEquals(
      matchesTier("dragonruby-gtk-pro-macos.zip", "standard"),
      false,
    );
    assertEquals(
      matchesTier("dragonruby-gtk-indie-macos.zip", "standard"),
      false,
    );
  });

  it("matches pro and indie by keyword", () => {
    assertEquals(matchesTier("dragonruby-gtk-pro-macos.zip", "pro"), true);
    assertEquals(matchesTier("dragonruby-gtk-indie-macos.zip", "indie"), true);
    assertEquals(matchesTier("dragonruby-gtk-macos.zip", "pro"), false);
  });
});
