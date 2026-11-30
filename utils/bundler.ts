import { exists } from "@std/fs";
import { dirname, join, relative, resolve } from "@std/path";

import {
  type DependencySpec,
  readManifest,
  type SourceKind,
  sourceKind,
} from "./manifest.ts";
import {
  type LockedDependency,
  type Lockfile,
  LOCKFILE_VERSION,
  readLock,
  writeLock,
} from "./lockfile.ts";
import { fileDigest, treeDigest } from "./integrity.ts";
import { copyTree } from "./copy-tree.ts";
import { type VendorContext, vendorDependency } from "./sources/mod.ts";
import { readLibraryDependencies, vendorDir } from "./sources/resolve.ts";
import { ensureVendorIgnore, writeBundleFile } from "./bundle-file.ts";
import type { Project } from "./project.ts";

export type BundleResult = {
  lock: Lockfile;
  /** True when `main.rb` does not yet require the generated bundle. */
  needsRequireLine: boolean;
};

type Options = { log?: (message: string) => void; frozen?: boolean };

const context = (
  project: Project,
  log: (message: string) => void,
): VendorContext => ({
  mygame: project.mygame,
  manifestDir: dirname(project.manifestPath),
  log,
});

/**
 * A dependency's declared identity — source plus pins — used to decide whether
 * two declarations of the same name agree. A declared `ref` participates; a
 * missing one is omitted so a floating spec still matches a lock identity.
 * The resolved lock sha is not part of that identity (it would look like a pin
 * change on every floating dep).
 */
const specIdentity = (spec: DependencySpec): string => {
  const kind = sourceKind(spec);
  const parts = [
    `${kind}:${spec[kind]}`,
    spec.tag ?? "",
    spec.branch ?? "",
    spec.entrypoint ?? "",
  ];
  if (spec.ref) parts.push(`ref:${spec.ref}`);
  return parts.join("|");
};

const lockedIdentity = (locked: LockedDependency): string =>
  [
    locked.source,
    locked.tag ?? "",
    locked.branch ?? "",
    locked.entrypoint ?? "",
  ].join("|");

/** Reconstructs a resolvable spec from a lock entry (exact ref for remotes). */
export const lockedToSpec = (locked: LockedDependency): DependencySpec => {
  const idx = locked.source.indexOf(":");
  const kind = locked.source.slice(0, idx) as SourceKind;
  const spec: DependencySpec = {
    name: locked.name,
    entrypoint: locked.entrypoint,
  };
  spec[kind] = locked.source.slice(idx + 1);

  if (kind === "github" || kind === "git") {
    spec.ref = locked.ref;
  }

  return spec;
};

/** Like lockedToSpec, but for an update. `declared_ref` is the commit the
 * manifest named. The lock's `ref` is only the commit last resolved, so a
 * floating dep follows HEAD instead of being replayed as a pin. */
export const lockedToDeclaredSpec = (
  locked: LockedDependency,
): DependencySpec => {
  const spec = lockedToSpec(locked);
  spec.tag = locked.tag;
  spec.branch = locked.branch;
  // An explicit sha stays even next to a tag. A lock with no declared_ref
  // resolved a tag, a branch, or HEAD, and that sha must not become a pin.
  if (locked.declared_ref) spec.ref = locked.declared_ref;
  else delete spec.ref;
  return spec;
};

type Node = {
  spec: DependencySpec;
  topLevel: boolean;
  via: Set<string>;
  children: string[];
  locked?: LockedDependency;
  sourceDir?: string;
};

type GraphOptions = {
  ctx: VendorContext;
  lock: Lockfile | null;
  /** Whether a locked entry should be re-fetched instead of reused. `spec` is
   * the declaration the graph is currently resolving for this name. */
  refetch: (
    name: string,
    locked: LockedDependency,
    spec: DependencySpec,
  ) => boolean;
};

/** Copies a vendor directory aside so a failed resolve can put it back. */
const backupVendorDir = async (dir: string): Promise<string | null> => {
  if (!await exists(dir)) return null;
  const backup = await Deno.makeTempDir({ prefix: "drenv-vendor-" });
  await copyTree(dir, backup);
  return backup;
};

const restoreVendorDir = async (
  dir: string,
  backup: string | null,
): Promise<void> => {
  await Deno.remove(dir, { recursive: true }).catch(() => {});
  if (backup) await copyTree(backup, dir);
};

/**
 * Resolves the full dependency graph — the game's declared dependencies plus
 * everything they declare in their own `[dependencies]` — into topologically
 * ordered lock entries (dependencies before their dependents).
 *
 * Dedupe is flat: one vendored copy per name. When the same name is declared
 * twice, the game's top-level declaration wins (with a warning on mismatch);
 * two disagreeing transitive declarations are an error, resolved by declaring
 * the package top-level.
 */
const resolveGraph = async (
  manifestDeps: DependencySpec[],
  { ctx, lock, refetch }: GraphOptions,
): Promise<LockedDependency[]> => {
  // vendorDependency writes into vendor/ before the lock is replaced. If a
  // later dependency throws, restore the directories this resolve changed.
  const backups = new Map<string, string | null>();
  const vendorTracked = async (spec: DependencySpec) => {
    // Reject an escaping name before snapshotting, so restore cannot delete
    // outside vendor/<name>.
    const dir = vendorDir(ctx, spec.name);
    if (!backups.has(spec.name)) {
      backups.set(spec.name, await backupVendorDir(dir));
    }
    return await vendorDependency(spec, ctx);
  };

  try {
    const nodes = new Map<string, Node>();
    const queue: string[] = [];

    for (const spec of manifestDeps) {
      nodes.set(spec.name, {
        spec,
        topLevel: true,
        via: new Set(),
        children: [],
      });
      queue.push(spec.name);
    }

    const register = (spec: DependencySpec, parent: Node) => {
      if (!parent.children.includes(spec.name)) {
        parent.children.push(spec.name);
      }

      const existing = nodes.get(spec.name);
      if (!existing) {
        nodes.set(spec.name, {
          spec,
          topLevel: false,
          via: new Set([parent.spec.name]),
          children: [],
        });
        queue.push(spec.name);
        return;
      }

      if (existing.topLevel) {
        if (specIdentity(existing.spec) !== specIdentity(spec)) {
          ctx.log(
            `drenv: '${parent.spec.name}' wants ${spec.name} (${
              specIdentity(spec).split("|")[0]
            }) but your drenv.toml declares it — using your spec`,
          );
        }
        // Still record the edge. A later update rebuilds children only from
        // `via`, and this package has to be required before `parent`.
        existing.via.add(parent.spec.name);
        return;
      }

      if (specIdentity(existing.spec) !== specIdentity(spec)) {
        const [other] = existing.via;
        throw new Error(
          `drenv: '${other}' and '${parent.spec.name}' declare conflicting specs for '${spec.name}' — declare it in mygame/drenv.toml to pick one`,
        );
      }

      existing.via.add(parent.spec.name);
    };

    /** Rewrites a library-declared child spec into game-relative terms. */
    const normalizeChild = (
      child: DependencySpec,
      parent: Node,
    ): DependencySpec => {
      if (sourceKind(child) !== "path") return child;

      // A relative path in a remote library points at nothing on this machine.
      if (!parent.sourceDir) {
        throw new Error(
          `drenv: '${parent.spec.name}' declares path dependency '${child.name}' — path dependencies can't be transitive from remote sources`,
        );
      }

      const absolute = resolve(parent.sourceDir, child.path!);
      return {
        ...child,
        path: (relative(ctx.manifestDir, absolute) || ".").replaceAll(
          "\\",
          "/",
        ),
      };
    };

    while (queue.length > 0) {
      const name = queue.shift()!;
      const node = nodes.get(name)!;
      const locked = lock?.dependencies.find((dep) => dep.name === name);

      if (locked && !refetch(name, locked, node.spec)) {
        node.locked = locked;

        // A path parent's manifest is still on disk, so a named update can
        // re-resolve a child at the pin that file declares. The lock's resolved
        // sha alone cannot tell that pin from a floating dep.
        let declared: Map<string, DependencySpec> | null = null;
        if (sourceKind(node.spec) === "path" && node.spec.path) {
          node.sourceDir ??= resolve(ctx.manifestDir, node.spec.path);
          const deps = await readLibraryDependencies(node.sourceDir);
          if (deps.length) {
            declared = new Map(deps.map((dep) => [dep.name, dep]));
          }
        }

        // Reused entries re-derive their children from the lock graph.
        for (const child of lock!.dependencies) {
          if (!child.via?.includes(name)) continue;
          const lockedSpec = lockedToDeclaredSpec(child);
          const fromDisk = declared?.get(child.name);
          if (!fromDisk) {
            register(lockedSpec, node);
            continue;
          }
          // Pass the locked declaration. Stripping its ref here made a pinned
          // child look dropped, so updating an unrelated dependency moved it
          // onto the tag. The named child or parent still re-resolves.
          register(
            refetch(child.name, child, lockedSpec)
              ? normalizeChild(fromDisk, node)
              : lockedSpec,
            node,
          );
        }
        continue;
      }

      const result = await vendorTracked(node.spec);
      node.locked = result.locked;
      node.sourceDir = result.sourceDir;

      for (const child of result.dependencies) {
        register(normalizeChild(child, node), node);
      }
    }

    // Post-order DFS from the top-level roots: children (dependencies) are
    // emitted before their parents, so the bundle file requires them in order.
    const ordered: LockedDependency[] = [];
    const state = new Map<string, "visiting" | "done">();

    const visit = (name: string, chain: string[]) => {
      const status = state.get(name);
      if (status === "done") return;
      if (status === "visiting") {
        throw new Error(
          `drenv: dependency cycle: ${[...chain, name].join(" -> ")}`,
        );
      }

      state.set(name, "visiting");
      const node = nodes.get(name)!;
      for (const child of node.children) {
        visit(child, [...chain, name]);
      }
      state.set(name, "done");

      const via = [...node.via].sort();
      ordered.push({
        ...node.locked!,
        // Keep parents even for a top-level package — `via` is the only edge
        // that survives into the lock, and require order is rebuilt from it.
        via: via.length ? via : undefined,
      });
    };

    for (const spec of manifestDeps) {
      visit(spec.name, []);
    }

    return ordered;
  } catch (error) {
    for (const [depName, backup] of backups) {
      await restoreVendorDir(join(ctx.mygame, "vendor", depName), backup);
    }
    throw error;
  } finally {
    for (const backup of backups.values()) {
      if (backup) {
        await Deno.remove(backup, { recursive: true }).catch(() => {});
      }
    }
  }
};

/** Removes vendor directories of packages that fell out of the graph. */
const removeOrphans = async (
  project: Project,
  oldLock: Lockfile | null,
  dependencies: LockedDependency[],
): Promise<void> => {
  if (!oldLock) return;

  const live = new Set(dependencies.map((dep) => dep.name));
  for (const dep of oldLock.dependencies) {
    if (!live.has(dep.name)) {
      await Deno.remove(vendorDir(context(project, () => {}), dep.name), {
        recursive: true,
      }).catch(() => {});
    }
  }
};

const finalize = async (
  project: Project,
  dependencies: LockedDependency[],
  oldLock: Lockfile | null,
): Promise<BundleResult> => {
  await removeOrphans(project, oldLock, dependencies);

  const lock: Lockfile = {
    lockfile_version: LOCKFILE_VERSION,
    manifest_digest: await fileDigest(project.manifestPath),
    dependencies,
  };

  await writeLock(project.lockPath, lock);
  await writeBundleFile(project.mygame, lock);
  await ensureVendorIgnore(project.mygame);

  return { lock, needsRequireLine: await needsRequireLine(project) };
};

/** Resolves every dependency from scratch and rewrites the lock + bundle. */
export const bundle = async (
  project: Project,
  options: Options = {},
): Promise<BundleResult> => {
  const log = options.log ?? (() => {});
  const manifest = await readManifest(project.manifestPath);
  const ctx = context(project, log);
  const oldLock = await readLock(project.lockPath);

  const dependencies = await resolveGraph(manifest.dependencies, {
    ctx,
    lock: oldLock,
    refetch: () => true,
  });

  return finalize(project, dependencies, oldLock);
};

/**
 * Brings the vendor directory in line with the existing lock without a full
 * re-resolve: path deps are always re-synced (they are mutable), remote deps
 * are only re-fetched when missing or when their checksum no longer matches.
 * Transitive dependencies are restored from their lock entries. Falls back to
 * a full {@link bundle} when the lock is missing or stale.
 *
 * With `frozen`, the lock is treated as authoritative: a missing/stale lock or
 * a remote dependency whose fetched contents don't match the recorded checksum
 * is an error rather than a re-resolve. Path deps are still synced from their
 * (in-repo) source. Use it for reproducible CI installs.
 */
export const reconcile = async (
  project: Project,
  options: Options = {},
): Promise<BundleResult> => {
  const log = options.log ?? (() => {});
  const frozen = options.frozen ?? false;
  const lock = await readLock(project.lockPath);
  const digest = await fileDigest(project.manifestPath).catch(() => null);

  if (!lock || !digest || lock.manifest_digest !== digest) {
    if (frozen) {
      throw new Error(
        "drenv: the lockfile is missing or out of date — run `drenv bundle`",
      );
    }
    return bundle(project, options);
  }

  const manifest = await readManifest(project.manifestPath);
  const ctx = context(project, log);

  // A later dependency can fail after an earlier one has already been
  // rewritten. Snapshot every directory this pass changes and put them all
  // back, so the lock and vendor stay on the same tree.
  const backups = new Map<string, string | null>();
  const remember = async (name: string): Promise<void> => {
    if (backups.has(name)) return;
    backups.set(name, await backupVendorDir(vendorDir(ctx, name)));
  };

  let requireChanged = false;
  try {
    for (const locked of lock.dependencies) {
      // Path deps sync from the manifest's spec (their source is mutable), or
      // from the lock for transitive ones. Remote deps are always restored from
      // the lock, pinned to the exact resolved ref: an unpinned manifest spec
      // would fetch upstream's latest and leave vendor/ out of step with the lock.
      const spec = manifest.dependencies.find((d) => d.name === locked.name) ??
        lockedToSpec(locked);
      const dir = vendorDir(ctx, locked.name);

      if (sourceKind(spec) === "path") {
        await remember(locked.name);
        const result = await vendorDependency(spec, ctx);
        // `[package].entrypoint` lives in the library, not the game manifest, so
        // the lock digest stays put while the file we need to require changes.
        const next = result.locked.require;
        if (
          next.length !== locked.require.length ||
          next.some((path, index) => path !== locked.require[index])
        ) {
          locked.require = next;
          requireChanged = true;
        }
      } else if (!await matches(dir, locked.integrity)) {
        // The download replaces vendor/ before we know it matches. Put the
        // previous tree back when it does not, including removing a download
        // into a directory that was missing.
        await remember(locked.name);
        await vendorDependency(lockedToSpec(locked), ctx);

        // A re-fetch that does not come back as the locked bytes must not be
        // required while the lock hash stays put — frozen or not.
        if (!await matches(dir, locked.integrity)) {
          throw new Error(
            `drenv: dependency '${locked.name}' does not match the lockfile — run \`drenv bundle\``,
          );
        }
      }
    }
  } catch (error) {
    for (const [depName, backup] of backups) {
      await restoreVendorDir(vendorDir(ctx, depName), backup);
    }
    throw error;
  } finally {
    for (const backup of backups.values()) {
      if (backup) {
        await Deno.remove(backup, { recursive: true }).catch(() => {});
      }
    }
  }

  if (requireChanged) await writeLock(project.lockPath, lock);
  await writeBundleFile(project.mygame, lock);
  await ensureVendorIgnore(project.mygame);

  return { lock, needsRequireLine: await needsRequireLine(project) };
};

/**
 * Re-resolves a single dependency to its latest, keeping every other
 * dependency at its currently locked revision. The target may be transitive —
 * the graph walk reaches it through its (reused) parents and re-resolves it at
 * its declared pin. Anything not yet locked — a new dependency, or one the
 * updated package newly declares — is resolved too, and packages that fell out
 * of the graph are dropped.
 */
export const updateDependency = async (
  project: Project,
  name: string,
  options: Options = {},
): Promise<BundleResult> => {
  const log = options.log ?? (() => {});
  const manifest = await readManifest(project.manifestPath);
  const oldLock = await readLock(project.lockPath);

  const known = manifest.dependencies.some((dep) => dep.name === name) ||
    oldLock?.dependencies.some(
      (dep) => dep.name === name && dep.via?.length,
    );

  if (!known) {
    throw new Error(
      `drenv: no dependency named '${name}' in ${project.manifestPath}`,
    );
  }

  const ctx = context(project, log);

  const dependencies = await resolveGraph(manifest.dependencies, {
    ctx,
    lock: oldLock,
    // Re-fetch the target, plus any entry whose declared spec no longer
    // matches what was locked (e.g. a parent update changed a child's pin).
    // A floating dep has no spec.ref, so the resolved sha alone does not
    // refetch it. Replacing `ref = "main"` or a short ref with that sha does.
    refetch: (depName, locked, spec) => {
      if (depName === name) return true;
      const comparable: DependencySpec = { ...spec };
      // The lock has not stored declared_ref yet. An explicit ref at the
      // current commit — with or without a tag — is a new pin and has to
      // be stored, or dropping it later cannot follow HEAD.
      const addsPin = !locked.declared_ref && !!spec.ref &&
        spec.ref === locked.ref;
      // Drop the ref only when the declaration still names the recorded pin.
      // Matching the resolved sha hid a change from "main" or a short ref
      // onto that same commit, so the next update followed the old name.
      if (
        comparable.ref &&
        !addsPin &&
        comparable.ref === locked.declared_ref
      ) {
        delete comparable.ref;
      }
      // The lock kept an explicit sha. The declaration dropped it, so the
      // tag or branch is the pin again and has to move with upstream.
      if (locked.declared_ref && !spec.ref) return true;
      return specIdentity(comparable) !== lockedIdentity(locked);
    },
  });

  return finalize(project, dependencies, oldLock);
};

const matches = async (
  dir: string,
  integrity: string | undefined,
): Promise<boolean> => {
  if (!integrity || !await exists(dir)) return false;

  try {
    return await treeDigest(dir) === integrity;
  } catch {
    return false;
  }
};

const needsRequireLine = async (project: Project): Promise<boolean> => {
  try {
    const main = await Deno.readTextFile(
      join(project.mygame, "app", "main.rb"),
    );
    return !/require\s+['"]app\/drenv_bundle(\.rb)?['"]/.test(main);
  } catch {
    // No main.rb to inspect — surface the reminder so the user wires it up.
    return true;
  }
};
