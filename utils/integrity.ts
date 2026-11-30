import { walk } from "@std/fs";
import { relative } from "@std/path";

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

// Match either path separator so the skips also work on Windows, where
// `walk()` yields backslash-separated paths.
const SKIP = [/(^|[\\/])\.DS_Store$/, /(^|[\\/])\.git([\\/]|$)/];

/**
 * A file or directory contributing to a {@link filesetDigest}. `prefix` is the
 * path each contributed file is keyed under — mirroring where it lands relative
 * to the vendor directory root, so a source tree and a vendored copy of it hash
 * identically.
 */
export type FilesetPart = { path: string; prefix: string };

const linkDigest = async (path: string): Promise<string> =>
  sha256Hex(new TextEncoder().encode(await Deno.readLink(path)));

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
    if (!followed?.isFile) {
      into.set(part.prefix, await linkDigest(part.path));
      return;
    }
  }

  if (listed.isFile || listed.isSymlink) {
    into.set(part.prefix, await sha256Hex(await Deno.readFile(part.path)));
    return;
  }

  for await (
    const entry of walk(part.path, {
      includeDirs: false,
      skip: SKIP,
      followSymlinks: false,
    })
  ) {
    const rel = relative(part.path, entry.path).replaceAll("\\", "/");
    const key = part.prefix ? `${part.prefix}/${rel}` : rel;
    // A directory symlink is not a file. Hash the link text, matching
    // copyTree, which copies the link and does not walk the target.
    if (entry.isSymlink) {
      const followed = await Deno.stat(entry.path).catch(() => null);
      if (!followed?.isFile) {
        into.set(key, await linkDigest(entry.path));
        continue;
      }
    }
    into.set(key, await sha256Hex(await Deno.readFile(entry.path)));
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
