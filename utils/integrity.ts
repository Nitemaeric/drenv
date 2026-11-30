import { walk } from "@std/fs";
import { dirname, isAbsolute, join, relative } from "@std/path";

import { copySkips } from "./copy-tree.ts";

/** Lowercase hex SHA-256 of the given bytes. */
export const sha256Hex = async (bytes: Uint8Array): Promise<string> => {
  // Cast around the lib's `ArrayBufferLike` vs `ArrayBuffer` generic mismatch.
  const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);

  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
};

/** `sha256-<hex>` digest of a single file's contents. */
export const fileDigest = async (path: string): Promise<string> => {
  return `sha256-${await sha256Hex(await Deno.readFile(path))}`;
};

/**
 * A file or directory contributing to a {@link filesetDigest}. `prefix` is the
 * path each contributed file is keyed under — mirroring where it lands relative
 * to the vendor directory root, so a source tree and a vendored copy of it hash
 * identically.
 */
export type FilesetPart = { path: string; prefix: string };

const linkDigest = async (path: string): Promise<string> =>
  sha256Hex(new TextEncoder().encode(await Deno.readLink(path)));

/** A file symlink whose target path enters a directory symlink. Hashing the
 * file bytes would follow that directory link. A chain of file symlinks is
 * walked, so `outer -> inner -> dirlink/secret.txt` counts too. */
const crossesDirectoryLink = async (
  linkPath: string,
  seen: Set<string> = new Set(),
): Promise<boolean> => {
  if (seen.has(linkPath)) return true;
  seen.add(linkPath);
  const target = await Deno.readLink(linkPath);
  let cur = dirname(linkPath);
  if (isAbsolute(target)) {
    cur = /^[A-Za-z]:/.test(target) ? target.slice(0, 2) : "/";
  }
  for (const part of target.split(/[\\/]/)) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      cur = dirname(cur);
      continue;
    }
    cur = join(cur, part);
    const info = await Deno.lstat(cur).catch(() => null);
    if (!info?.isSymlink) continue;
    const followed = await Deno.stat(cur).catch(() => null);
    if (!followed?.isFile) return true;
    if (await crossesDirectoryLink(cur, seen)) return true;
  }
  return false;
};

const hashListedFile = async (
  path: string,
  symlink: boolean,
): Promise<string> => {
  if (symlink && await crossesDirectoryLink(path)) return linkDigest(path);
  return sha256Hex(await Deno.readFile(path));
};

const collect = async (
  part: FilesetPart,
  into: Map<string, string>,
): Promise<void> => {
  // `stat` follows. A package root that is a directory symlink would then
  // hash the target tree, while `filesetShape` records only the link text.
  const listed = await Deno.lstat(part.path).catch(() => null);
  if (!listed) return;

  if (listed.isSymlink) {
    const followed = await Deno.stat(part.path).catch(() => null);
    // A file symlink still hashes the target bytes. A directory symlink, or
    // a broken link, hashes the link text.
    if (!followed?.isFile || await crossesDirectoryLink(part.path)) {
      into.set(part.prefix, await linkDigest(part.path));
      return;
    }
  }

  if (listed.isFile || listed.isSymlink) {
    into.set(
      part.prefix,
      await hashListedFile(part.path, listed.isSymlink),
    );
    return;
  }

  for await (
    const entry of walk(part.path, {
      includeDirs: false,
      followSymlinks: false,
    })
  ) {
    const rel = relative(part.path, entry.path).replaceAll("\\", "/");
    // An ancestor of `part.path` named `.git` is outside this tree.
    if (!rel || rel === "." || copySkips(rel)) continue;
    const key = part.prefix ? `${part.prefix}/${rel}` : rel;
    // A directory symlink is not a file. Hash the link text, matching
    // copyTree, which copies the link and does not walk the target.
    // A file symlink that reaches its target through a directory symlink
    // hashes the link text too, so that directory link is not followed.
    if (entry.isSymlink) {
      const followed = await Deno.stat(entry.path).catch(() => null);
      if (!followed?.isFile || await crossesDirectoryLink(entry.path)) {
        into.set(key, await linkDigest(entry.path));
        continue;
      }
    }
    into.set(key, await hashListedFile(entry.path, false));
  }
};

/**
 * Stable `sha256-<hex>` digest over a set of files/dirs, keyed by their vendored
 * path. Order-independent and ignores `.DS_Store` and `.git`, so it stays
 * consistent across machines and re-downloads. Keying by vendored path (rather
 * than absolute path) means the live source of a path dep and its vendored copy
 * produce the same digest when their contents match; overlapping parts collapse
 * on key in the last-writer-wins order `copyTree` stages them.
 */
export const filesetDigest = async (parts: FilesetPart[]): Promise<string> => {
  const files = new Map<string, string>();
  for (const part of parts) await collect(part, files);

  const entries = [...files].map(([path, hash]) => `${path} ${hash}`);
  entries.sort();

  const joined = new TextEncoder().encode(entries.join("\n"));
  return `sha256-${await sha256Hex(joined)}`;
};

/** Stable `sha256-<hex>` digest of every file under a directory. */
export const treeDigest = (dir: string): Promise<string> =>
  filesetDigest([{ path: dir, prefix: "" }]);
