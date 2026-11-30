import { ensureDir, exists, walk } from "@std/fs";
import { basename, isAbsolute, join, normalize, relative } from "@std/path";
import { parse } from "@std/toml";

import {
  type DependencySpec,
  type PackageSpec,
  parseManifest,
} from "../manifest.ts";
import type { LockedDependency } from "../lockfile.ts";
import { copySkips, copyTree } from "../copy-tree.ts";
import { type FilesetPart, sha256Hex } from "../integrity.ts";

export type VendorContext = {
  /** Absolute path to the project's `mygame` directory. */
  mygame: string;
  /** Absolute directory the manifest lives in (resolves `path:` specs). */
  manifestDir: string;
  /** Progress logger. */
  log: (message: string) => void;
};

/** The outcome of vendoring one dependency. */
export type VendorResult = {
  locked: LockedDependency;
  /** False when an up-to-date vendor directory let us skip the copy. */
  staged: boolean;
  /** Dependencies the library itself declares in its root drenv.toml. */
  dependencies: DependencySpec[];
  /**
   * Where the library's source tree lives, when it persists past vendoring —
   * set for path deps only. Used to resolve their relative path children.
   */
  sourceDir?: string;
};

/**
 * The `[dependencies]` a library declares in its own root `drenv.toml`.
 * Missing or unparsable manifests yield none, matching `[package]` handling.
 */
export const readLibraryDependencies = async (
  dir: string,
): Promise<DependencySpec[]> => {
  try {
    const text = await Deno.readTextFile(join(dir, "drenv.toml"));
    return parseManifest(text).dependencies;
  } catch {
    return [];
  }
};

/** Absolute path of a dependency's vendor directory. */
export const vendorDir = (ctx: VendorContext, name: string): string => {
  // "." is vendor/ itself. A separator or ".." lands outside vendor/<name>.
  if (
    name === "" ||
    name === "." ||
    name.includes("..") ||
    name.includes("/") ||
    name.includes("\\")
  ) {
    throw new Error(`drenv: invalid dependency name '${name}'`);
  }
  return join(ctx.mygame, "vendor", name);
};

/** A require path (relative to `mygame`) into a dependency's vendor directory. */
export const vendorRequire = (name: string, entrypoint: string): string =>
  `vendor/${name}/${entrypoint}`;

/** Reads just the `[package]` table from a library's `drenv.toml`, if any. */
const readPackage = async (dir: string): Promise<PackageSpec | undefined> => {
  try {
    const data = parse(await Deno.readTextFile(join(dir, "drenv.toml"))) as {
      package?: PackageSpec;
    };
    return data.package;
  } catch {
    return undefined;
  }
};

/**
 * Determines which directory of a fetched library is the package root and which
 * file is its entrypoint:
 *
 *   1. an explicit override (consumer `-e` / manifest entrypoint), taken
 *      relative to the fetched root;
 *   2. the library's own `[package]` declaration (root + entrypoint);
 *   3. convention — `lib/<name>.rb` (vendoring just `lib/`), then `<name>.rb`.
 */
export const resolveEntrypoint = async (
  staging: string,
  name: string,
  override?: string,
): Promise<{ root: string; entrypoint: string; include: string[] }> => {
  // A library declares its asset paths in `[package].include`, regardless of how
  // the entrypoint itself resolves.
  const pkg = await readPackage(staging);
  const include = pkg?.include ?? [];

  if (override) return { root: ".", entrypoint: override, include };

  if (pkg?.entrypoint) {
    return { root: pkg.root ?? ".", entrypoint: pkg.entrypoint, include };
  }

  if (await exists(join(staging, "lib", `${name}.rb`))) {
    return { root: "lib", entrypoint: `${name}.rb`, include };
  }
  if (await exists(join(staging, `${name}.rb`))) {
    return { root: ".", entrypoint: `${name}.rb`, include };
  }

  throw new Error(
    `drenv: couldn't determine an entrypoint for '${name}' — the library declares no [package] entrypoint and neither lib/${name}.rb nor ${name}.rb exists; pass -e <file>`,
  );
};

export type StageOptions = {
  /**
   * Skip the remove+copy when the vendor directory already holds a byte-for-byte
   * copy of the staged fileset. Only meaningful for a mutable source (a path
   * dep), where the same tree is re-staged on every sync; remote sources land in
   * a fresh temp dir each fetch and short-circuit earlier via lockfile integrity.
   */
  cache?: boolean;
};

export type StageResult = {
  /** The require path (relative to `mygame`) for the vendored entrypoint. */
  require: string;
  /** False when an up-to-date vendor directory let us skip the copy. */
  staged: boolean;
};

// Same skips as copyTree: `.git` and `.DS_Store` are not copied, so they must
// not keep a path dep dirty.

const fileShape = async (path: string): Promise<string> => {
  const info = await Deno.stat(path);
  const mode = ((info.mode ?? 0) & 0o777).toString(8);
  const hash = await sha256Hex(await Deno.readFile(path));
  return `f ${mode} ${hash}`;
};

/** Link text, not the target's bytes. A retarget with the same contents is
 * still a different file, and a symlink to a directory is not a file to hash. */
const symlinkShape = async (path: string): Promise<string> =>
  `l ${await Deno.readLink(path)}`;

/**
 * Vendored layout of `parts`: empty directories, file bytes, and permission
 * bits. A missing part is recorded — a content digest ignores it, which let a
 * new include that does not exist look unchanged.
 */
const filesetShape = async (
  parts: FilesetPart[],
): Promise<Map<string, string>> => {
  const records = new Map<string, string>();

  for (const part of parts) {
    const info = await Deno.lstat(part.path).catch(() => null);
    if (!info) {
      records.set(part.prefix, "missing");
      continue;
    }

    if (info.isSymlink) {
      records.set(part.prefix, await symlinkShape(part.path));
      continue;
    }

    if (info.isFile) {
      records.set(part.prefix, await fileShape(part.path));
      continue;
    }

    if (part.prefix) records.set(part.prefix, "d");

    for await (
      const entry of walk(part.path, { followSymlinks: false })
    ) {
      const rel = relative(part.path, entry.path).replaceAll("\\", "/");
      if (!rel || rel === "." || copySkips(rel)) continue;
      const key = part.prefix ? `${part.prefix}/${rel}` : rel;
      if (entry.isSymlink) {
        records.set(key, await symlinkShape(entry.path));
        continue;
      }
      records.set(key, entry.isDirectory ? "d" : await fileShape(entry.path));
    }
  }

  // copyTree ensureDir's every parent of a nested include. The vendor walk
  // records those directories; the source parts do not. Fill missing ancestors
  // only — never overwrite a file, and never store directory mode (copyTree
  // turns 0700 into 0755, which would recopy forever).
  for (const key of [...records.keys()]) {
    const segments = key.split("/");
    segments.pop();
    while (segments.length > 0) {
      const ancestor = segments.join("/");
      if (ancestor && !records.has(ancestor)) records.set(ancestor, "d");
      segments.pop();
    }
  }

  return records;
};

const sameShape = (
  left: Map<string, string>,
  right: Map<string, string>,
): boolean => {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
};

/** True when `candidate` is outside `parent`. */
const pathEscapes = (parent: string, candidate: string): boolean => {
  const rel = relative(parent, candidate);
  if (isAbsolute(rel)) return true;
  return rel.split(/[\\/]/).includes("..");
};

/** True when `candidate` is a real directory or file reached by walking out of
 * `base` through an intermediate symlink. A candidate that is itself a symlink
 * is copied as a link, so its target is not read. */
const realpathEscapes = async (
  base: string,
  candidate: string,
): Promise<boolean> => {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(candidate);
  } catch {
    return false;
  }
  if (info.isSymlink) return false;
  try {
    return pathEscapes(
      await Deno.realPath(base),
      await Deno.realPath(candidate),
    );
  } catch {
    return false;
  }
};

/**
 * Whether the entrypoint will exist after the package root and includes are
 * copied. Checked before the vendor directory is removed.
 */
const entrypointStaged = async (
  staging: string,
  source: string,
  entrypoint: string,
  include: string[],
): Promise<boolean> => {
  // `sprites/../secret.rb` starts with the include prefix and `exists`
  // collapses `..`. The normalized path has to land inside the root or the
  // include, or the previous vendor copy is removed for a file we never copy.
  const normalized = normalize(entrypoint).replaceAll("\\", "/");
  if (isAbsolute(normalized) || normalized.split("/").includes("..")) {
    return false;
  }
  // `copyTree` drops `.git` and `.DS_Store`. `exists` still sees them, so a
  // require path of `.git/config` would remove the previous vendor copy and
  // then leave the file out.
  if (copySkips(normalized)) return false;
  // The package root itself is the skipped directory. Its children have
  // relative names (`config`) that do not mention `.git`, but copyTree is
  // still walking a tree we do not vendor.
  const rootName = basename(source);
  if (rootName === ".git" || rootName === ".DS_Store") return false;
  // copyTree copies a directory symlink as a link and does not walk it, so
  // an entrypoint that only exists through that link is not in the vendor tree.
  // The link may sit under an include, outside the package root. A symlink
  // inside the package root does not hide a real include of the same path:
  // that include is copied over the link.
  const segments = normalized.split("/").filter((part) => part && part !== ".");
  const crossesDirectoryLink = async (
    base: string,
    fromDepth = 0,
  ): Promise<boolean> => {
    let cursor = base;
    const intermediate = segments.slice(0, -1);
    for (let i = 0; i < intermediate.length; i++) {
      cursor = join(cursor, intermediate[i]);
      // Segments above an include root are how that include is opened.
      // The copy starts at the include, so only a link there or below it
      // keeps the entrypoint out of the vendor tree.
      if (i + 1 < fromDepth) continue;
      const info = await Deno.lstat(cursor).catch(() => null);
      if (info?.isSymlink) return true;
    }
    return false;
  };
  const inSource = join(source, normalized);
  if (
    !await crossesDirectoryLink(source) &&
    !pathEscapes(source, inSource) &&
    await exists(inSource)
  ) return true;
  for (const rel of include) {
    // `./sprites` and `sprites/` are the sprites directory. The entrypoint is
    // normalized without a trailing slash, so the include is too.
    const included = normalize(rel).replaceAll("\\", "/").replace(/\/+$/, "");
    if (
      included === "" ||
      isAbsolute(included) ||
      included.split("/").includes("..")
    ) continue;
    if (normalized !== included && !normalized.startsWith(`${included}/`)) {
      continue;
    }
    const rootDepth = included.split("/").filter((part) => part && part !== ".")
      .length;
    // This include would copy a directory symlink, not the file. A later
    // include can still be the real directory (`assets`, then `assets/sprites`).
    if (await crossesDirectoryLink(staging, rootDepth)) continue;
    const inStaging = join(staging, normalized);
    if (!pathEscapes(staging, inStaging) && await exists(inStaging)) {
      return true;
    }
  }
  return false;
};

/** Replaces a symlink below `dest` on the way to `rel` with a real directory.
 * The last component is left alone, so an include that is itself a symlink is
 * still copied as a link. Nothing above `dest` is removed. */
const detachInteriorSymlinks = async (
  dest: string,
  rel: string,
): Promise<void> => {
  const parts = rel.split(/[\\/]/).filter((part) => part && part !== ".");
  let cur = dest;
  for (const part of parts.slice(0, -1)) {
    cur = join(cur, part);
    let info: Deno.FileInfo;
    try {
      info = await Deno.lstat(cur);
    } catch {
      return;
    }
    if (!info.isSymlink) continue;
    await Deno.remove(cur);
    await ensureDir(cur);
  }
};

/** `./sprites/` and `sprites/` are the sprites directory. The vendored path
 * and the shape key both use this form. */
const includeDest = (rel: string): string =>
  normalize(rel).replaceAll("\\", "/").replace(/\/+$/, "");

/**
 * Mirrors a fetched library's package root into its vendor directory and
 * returns the require path. `staging` is the fetched tree — a temp checkout for
 * remote sources, or the source directory itself for path deps.
 */
export const stageIntoVendor = async (
  staging: string,
  ctx: VendorContext,
  name: string,
  override?: string,
  options: StageOptions = {},
): Promise<StageResult> => {
  const { root, entrypoint, include } = await resolveEntrypoint(
    staging,
    name,
    override,
  );

  const source = root === "." ? staging : join(staging, root);
  if (pathEscapes(staging, source)) {
    throw new Error(
      `drenv: package root '${root}' escapes the source of dependency '${name}'`,
    );
  }
  if (!await exists(source)) {
    throw new Error(
      `drenv: package root '${root}' not found in dependency '${name}'`,
    );
  }
  if (await realpathEscapes(staging, source)) {
    throw new Error(
      `drenv: package root '${root}' escapes the source of dependency '${name}'`,
    );
  }

  // Reject a bad name before remove. vendorDir is the path that gets deleted.
  const dest = vendorDir(ctx, name);
  const require = vendorRequire(name, entrypoint);
  // `exists` follows `../` out of the package. The require path is what would
  // be written, so reject it before the previous vendor directory is removed.
  if (pathEscapes(dest, join(ctx.mygame, require))) {
    throw new Error(
      `drenv: entrypoint '${entrypoint}' escapes the vendor directory for dependency '${name}'`,
    );
  }

  // Validate before remove so a bad include or a missing entrypoint leaves the
  // previous vendor copy in place.
  for (const rel of include) {
    if (rel.startsWith("/") || rel.split(/[\\/]/).includes("..")) {
      throw new Error(
        `drenv: invalid include path '${rel}' in dependency '${name}' (must be relative, no '..')`,
      );
    }
    if (!await exists(join(staging, rel))) {
      throw new Error(
        `drenv: include path '${rel}' not found in dependency '${name}'`,
      );
    }
    if (await realpathEscapes(staging, join(staging, rel))) {
      throw new Error(
        `drenv: include path '${rel}' escapes the source of dependency '${name}'`,
      );
    }
  }

  if (!await entrypointStaged(staging, source, entrypoint, include)) {
    throw new Error(
      `drenv: entrypoint '${entrypoint}' not found in dependency '${name}'`,
    );
  }

  // The exact fileset stageIntoVendor would copy: the package root at the vendor
  // root, plus each declared asset keyed by its repo-relative path — mirroring
  // the layout below so the source and its vendored copy hash identically.
  const parts: FilesetPart[] = [
    { path: source, prefix: "" },
    ...include.map((rel) => ({
      path: join(staging, rel),
      prefix: includeDest(rel),
    })),
  ];

  // Re-vendoring rewrites every file's mtime, which makes DragonRuby's hot
  // reloader reload the whole tree on boot. Skip only when the vendored
  // entrypoint exists and the tree matches, including empty directories and
  // permission bits.
  if (
    options.cache && await exists(dest) &&
    await exists(join(dest, entrypoint)) &&
    sameShape(
      await filesetShape([{ path: dest, prefix: "" }]),
      await filesetShape(parts),
    )
  ) {
    return { require, staged: false };
  }

  await Deno.remove(dest, { recursive: true }).catch(() => {});
  await copyTree(source, dest);

  // A package root that is itself a symlink is copied onto `dest`. Includes
  // written through that link change the directory outside vendor. Replace
  // the link, not its target. A root with no includes stays a symlink.
  if (include.length > 0) {
    try {
      if ((await Deno.lstat(dest)).isSymlink) {
        await Deno.remove(dest);
        await ensureDir(dest);
      }
    } catch {
      // copyTree did not leave a dest.
    }
  }

  // Vendor any declared asset paths (repo-root-relative) alongside the code, so
  // libraries can ship sprites/sounds/data that live outside `root`.
  for (const rel of include) {
    // The package root may have staged `hole` as a symlink. Writing the
    // include through that link would change the directory outside vendor.
    // Ancestors of `dest` stay as they are. `./sprites` lands at `sprites`,
    // which is also the shape key, so an unchanged tree is not copied again.
    const destRel = includeDest(rel);
    await detachInteriorSymlinks(dest, destRel);
    await copyTree(join(staging, rel), join(dest, destRel));
  }

  return { require, staged: true };
};
