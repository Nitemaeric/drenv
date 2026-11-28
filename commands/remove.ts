import { exists } from "@std/fs";

import { findProject } from "../utils/project.ts";
import { removeDependencyFromManifest } from "../utils/manifest-edit.ts";
import { bundle } from "../utils/bundler.ts";

export default async function remove(name: string) {
  const project = await findProject();

  if (!await exists(project.manifestPath)) {
    throw new Error("drenv: no mygame/drenv.toml — nothing to remove");
  }

  // Throws if the dependency isn't present.
  await removeDependencyFromManifest(project.manifestPath, name);

  // Re-resolve from the edited manifest. Surviving deps stay, a removed
  // top-level package that another remaining package still requires stays
  // vendored, and orphans drop out of the lock and bundle.
  await bundle(project);

  console.log(`drenv: removed ${name}`);
}
