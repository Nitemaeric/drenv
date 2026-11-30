import { afterEach, beforeEach, describe, it } from "@std/testing/bdd";
import { assertEquals, assertRejects } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";

import { findProject, ProjectNotFound } from "./project.ts";

describe("findProject", () => {
  let tmp: string;

  beforeEach(async () => {
    tmp = await Deno.makeTempDir({ prefix: "drenv-proj-" });
    // A project is discovered by its mygame/ directory — no manifest required.
    await ensureDir(join(tmp, "game", "mygame", "app"));
  });

  afterEach(async () => {
    await Deno.remove(tmp, { recursive: true });
  });

  it("finds the project from its root", async () => {
    const project = await findProject(join(tmp, "game"));
    assertEquals(project.root, join(tmp, "game"));
    assertEquals(project.mygame, join(tmp, "game", "mygame"));
  });

  it("finds the project from inside the mygame directory", async () => {
    const project = await findProject(join(tmp, "game", "mygame", "app"));
    assertEquals(project.root, join(tmp, "game"));
  });

  it("rejects when no project is found", async () => {
    await assertRejects(() => findProject(tmp), ProjectNotFound);
  });

  it("does not treat a mygame directory that contains mygame as the root", async () => {
    await ensureDir(join(tmp, "game", "mygame", "mygame"));

    const fromRoot = await findProject(join(tmp, "game"));
    assertEquals(fromRoot.root, join(tmp, "game"));
    assertEquals(fromRoot.mygame, join(tmp, "game", "mygame"));

    const fromMygame = await findProject(join(tmp, "game", "mygame"));
    assertEquals(fromMygame.root, join(tmp, "game"));
    assertEquals(fromMygame.mygame, join(tmp, "game", "mygame"));

    const fromApp = await findProject(join(tmp, "game", "mygame", "app"));
    assertEquals(fromApp.root, join(tmp, "game"));
    assertEquals(fromApp.mygame, join(tmp, "game", "mygame"));
  });

  it("uses the outer game when a nested directory contains mygame", async () => {
    await ensureDir(join(tmp, "game", "mygame", "extra", "mygame"));

    const fromExtra = await findProject(
      join(tmp, "game", "mygame", "extra"),
    );
    assertEquals(fromExtra.root, join(tmp, "game"));
    assertEquals(fromExtra.mygame, join(tmp, "game", "mygame"));

    const fromApp = await findProject(join(tmp, "game", "mygame", "app"));
    assertEquals(fromApp.root, join(tmp, "game"));
  });

  it("returns the outer game from inside a nested mygame", async () => {
    await ensureDir(join(tmp, "game", "mygame", "extra", "mygame", "app"));

    const fromNested = await findProject(
      join(tmp, "game", "mygame", "extra", "mygame", "app"),
    );
    assertEquals(fromNested.root, join(tmp, "game"));
    assertEquals(fromNested.mygame, join(tmp, "game", "mygame"));

    // Starting at the inner game folder still names that folder's parent.
    const fromInner = await findProject(
      join(tmp, "game", "mygame", "extra", "mygame"),
    );
    assertEquals(fromInner.root, join(tmp, "game", "mygame", "extra"));
  });

  it("walks through a mygame directly inside mygame to the outer game", async () => {
    await ensureDir(join(tmp, "game", "mygame", "mygame", "app"));
    const project = await findProject(
      join(tmp, "game", "mygame", "mygame", "app"),
    );
    assertEquals(project.root, join(tmp, "game"));
    assertEquals(project.mygame, join(tmp, "game", "mygame"));
  });

  it("does not treat a file named mygame as the game directory", async () => {
    await Deno.writeTextFile(join(tmp, "mygame"), "not a directory\n");
    await assertRejects(
      () => findProject(join(tmp, "mygame")),
      ProjectNotFound,
    );
  });

  it("walks past a file named mygame to the real game directory", async () => {
    await ensureDir(join(tmp, "game", "mygame", "extra"));
    await Deno.writeTextFile(
      join(tmp, "game", "mygame", "extra", "mygame"),
      "not a directory\n",
    );
    const project = await findProject(
      join(tmp, "game", "mygame", "extra", "mygame"),
    );
    assertEquals(project.root, join(tmp, "game"));
  });
});
