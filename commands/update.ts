import { exists } from "@std/fs";

import { findProject } from "../utils/project.ts";
import { bundle, updateDependency } from "../utils/bundler.ts";
import { type Lockfile, readLock } from "../utils/lockfile.ts";
import { readManifest } from "../utils/manifest.ts";

const shortRef = (ref: string | undefined): string =>
  ref ? ref.slice(0, 7) : "local";

/** Lines describing what changed between two locks, newest resolution wins. */
const diff = (before: Lockfile | null, after: Lockfile): string[] => {
  const changes: string[] = [];

  for (const dep of after.dependencies) {
    const prev = before?.dependencies.find((d) => d.name === dep.name);

    if (!prev) {
      changes.push(`  ${dep.name}  added (${shortRef(dep.ref)})`);
    } else if (prev.ref !== dep.ref) {
      changes.push(
        `  ${dep.name}  ${shortRef(prev.ref)} → ${shortRef(dep.ref)}`,
      );
    } else if (prev.declared_ref !== dep.declared_ref) {
      changes.push(
        `  ${dep.name}  ${shortRef(prev.declared_ref)} → ${
          shortRef(dep.declared_ref)
        }`,
      );
    } else if (prev.source !== dep.source) {
      changes.push(`  ${dep.name}  ${prev.source} → ${dep.source}`);
    } else if ((prev.tag ?? "") !== (dep.tag ?? "")) {
      changes.push(`  ${dep.name}  ${prev.tag ?? ""} → ${dep.tag ?? ""}`);
    } else if ((prev.branch ?? "") !== (dep.branch ?? "")) {
      changes.push(
        `  ${dep.name}  ${prev.branch ?? ""} → ${dep.branch ?? ""}`,
      );
    } else if (
      prev.require.length !== dep.require.length ||
      prev.require.some((path, index) => path !== dep.require[index])
    ) {
      changes.push(
        `  ${dep.name}  ${prev.require.join(", ")} → ${dep.require.join(", ")}`,
      );
    } else if ((prev.entrypoint ?? "") !== (dep.entrypoint ?? "")) {
      changes.push(
        `  ${dep.name}  ${prev.entrypoint ?? ""} → ${dep.entrypoint ?? ""}`,
      );
    } else if (
      (prev.via ?? []).length !== (dep.via ?? []).length ||
      (prev.via ?? []).some((parent, index) => parent !== dep.via?.[index])
    ) {
      changes.push(
        `  ${dep.name}  ${(prev.via ?? []).join(", ")} → ${
          (dep.via ?? []).join(", ")
        }`,
      );
    } else if (prev.integrity !== dep.integrity) {
      changes.push(`  ${dep.name}  content changed`);
    }
  }

  for (const prev of before?.dependencies ?? []) {
    if (!after.dependencies.some((dep) => dep.name === prev.name)) {
      changes.push(`  ${prev.name}  removed (${shortRef(prev.ref)})`);
    }
  }

  // Same dependencies in a new order change `drenv_bundle.rb` require order.
  if (
    before &&
    before.dependencies.length === after.dependencies.length &&
    before.dependencies.length > 0 &&
    before.dependencies.every((dep) =>
      after.dependencies.some((next) => next.name === dep.name)
    ) &&
    before.dependencies.some((dep, index) =>
      dep.name !== after.dependencies[index]?.name
    )
  ) {
    changes.push(
      `  order  ${before.dependencies.map((dep) => dep.name).join(", ")} → ${
        after.dependencies.map((dep) => dep.name).join(", ")
      }`,
    );
  }

  return changes;
};

export default async function update(name?: string) {
  const project = await findProject();

  if (!await exists(project.manifestPath)) {
    throw new Error(
      "drenv: no mygame/drenv.toml — add a dependency with `drenv add <source>`",
    );
  }

  const before = await readLock(project.lockPath);
  const log = (message: string) => console.log(message);

  // A named update with no lock still has to reject an unknown name. With a
  // lock, updateDependency applies the same check (including transitives).
  if (name && !before) {
    const manifest = await readManifest(project.manifestPath);
    if (!manifest.dependencies.some((dep) => dep.name === name)) {
      throw new Error(
        `drenv: no dependency named '${name}' in ${project.manifestPath}`,
      );
    }
  }

  // Updating one dependency needs a baseline lock to preserve the others;
  // without it (or without a name), fall back to a full re-resolve.
  const { lock: after } = name && before
    ? await updateDependency(project, name, { log })
    : await bundle(project, { log });

  const changes = diff(before, after);

  if (changes.length === 0) {
    return "drenv: already up to date";
  }

  console.log("drenv: updated");
  for (const change of changes) console.log(change);
}
