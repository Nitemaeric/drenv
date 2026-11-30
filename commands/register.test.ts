import { afterEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertRejects } from "@std/assert";
import { exists } from "@std/fs";
import { join } from "@std/path";
import {
  BlobWriter,
  configure,
  TextReader,
  Uint8ArrayReader,
  ZipWriter,
} from "@zip-js/zip-js";

import register from "./register.ts";
import { homePath, versionsPath } from "../constants.ts";

configure({ useWebWorkers: false });

type ZipEntry = {
  name: string;
  text?: string;
  directory?: boolean;
  executable?: boolean;
};

const zipFile = async (dir: string, entries: ZipEntry[]): Promise<string> => {
  const writer = new ZipWriter(new BlobWriter("application/zip"));
  for (const entry of entries) {
    if (entry.directory) {
      await writer.add(entry.name, new Uint8ArrayReader(new Uint8Array()), {
        directory: true,
      });
    } else {
      await writer.add(entry.name, new TextReader(entry.text ?? ""), {
        executable: entry.executable,
      });
    }
  }
  const blob = await writer.close();
  const path = join(dir, "engine.zip");
  await Deno.writeFile(path, new Uint8Array(await blob.arrayBuffer()));
  return path;
};

const script = (version: string) => `#!/bin/sh\necho ${version}\n`;

describe("register zip extraction", () => {
  const cleanup: string[] = [];

  afterEach(async () => {
    for (const path of cleanup) {
      await Deno.remove(path, { recursive: true }).catch(() => {});
    }
    cleanup.length = 0;
  });

  const track = (path: string) => {
    cleanup.push(path);
    return path;
  };

  it("rejects an absolute entry before writing it", async () => {
    const dir = track(await Deno.makeTempDir({ prefix: "drenv-reg-" }));
    const leaked = track(join(homePath, `abs-${crypto.randomUUID()}.txt`));
    const path = await zipFile(dir, [{ name: leaked, text: "pwned" }]);

    await assertRejects(
      () => register(path),
      Error,
      "drenv: refusing absolute zip entry",
    );
    assertEquals(await exists(leaked), false);
  });

  it("rejects a .. entry that escapes the extract directory", async () => {
    const dir = track(await Deno.makeTempDir({ prefix: "drenv-reg-" }));
    const stamp = crypto.randomUUID();
    const leaked = track(join(homePath, `slip-${stamp}`));
    const path = await zipFile(dir, [{
      name: `../slip-${stamp}/pwned.txt`,
      text: "pwned",
    }]);

    await assertRejects(
      () => register(path),
      Error,
      "drenv: zip entry",
    );
    assertEquals(await exists(join(leaked, "pwned.txt")), false);
  });

  it("fails a zip with no directory", async () => {
    const dir = track(await Deno.makeTempDir({ prefix: "drenv-reg-" }));
    const installed = track(join(versionsPath, "98.81"));
    const path = await zipFile(dir, [{
      name: "engine/dragonruby",
      text: script("98.81"),
      executable: true,
    }]);

    await assertRejects(
      () => register(path),
      Error,
      "drenv: zip has no directory",
    );
    assertEquals(await exists(installed), false);
  });

  it("fails when the first directory is not the engine root", async () => {
    const dir = track(await Deno.makeTempDir({ prefix: "drenv-reg-" }));
    const decoy = track(join(versionsPath, "98.82"));
    const engine = track(join(versionsPath, "98.83"));
    const path = await zipFile(dir, [
      { name: "decoy/", directory: true },
      {
        name: "decoy/dragonruby",
        text: script("98.82"),
        executable: true,
      },
      { name: "engine/", directory: true },
      {
        name: "engine/dragonruby",
        text: script("98.83"),
        executable: true,
      },
    ]);

    await assertRejects(
      () => register(path),
      Error,
      "drenv: zip's first directory is not the engine root",
    );
    assertEquals(await exists(decoy), false);
    assertEquals(await exists(engine), false);
  });

  it("installs a zip whose first directory is the engine root", async () => {
    // The fixture binary is a shell script. Windows needs a real PE executable.
    if (Deno.build.os === "windows") return;

    const dir = track(await Deno.makeTempDir({ prefix: "drenv-reg-" }));
    const installed = track(join(versionsPath, "98.85"));
    const path = await zipFile(dir, [
      { name: "engine/", directory: true },
      {
        name: "engine/dragonruby",
        text: script("98.85"),
        executable: true,
      },
      { name: "engine/mygame/", directory: true },
    ]);

    assertEquals(await register(path), "drenv: Installed 98.85");
    assertEquals(
      await Deno.readTextFile(join(installed, "dragonruby")),
      script("98.85"),
    );
  });
});
