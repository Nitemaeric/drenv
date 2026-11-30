import { ensureDir, walk } from "@std/fs";
import { dirname, join, relative } from "@std/path";

// Match either path separator so the skips also work on Windows, where
// `walk()` yields backslash-separated paths.
const SKIP = [/(^|[\\/])\.DS_Store$/, /(^|[\\/])\.git([\\/]|$)/];

/** True when `copyTree` will not copy this relative path. */
export const copySkips = (rel: string): boolean => {
  const slashed = rel.replaceAll("\\", "/");
  if (SKIP.some((pattern) => pattern.test(slashed))) return true;
  // `.DS_Store` is end-anchored, so `foo/.DS_Store/config` would otherwise
  // pass. copyTree never visits a child of either directory.
  const parts = slashed.split("/");
  return parts.slice(0, -1).some((part) =>
    part === ".git" || part === ".DS_Store"
  );
};

/** Removes whatever is already at `dest`, without following a symlink. A real
 * directory is removed so a symlink can replace it. The outside target of a
 * symlink stays. */
const removeDest = async (dest: string): Promise<void> => {
  let info: Deno.FileInfo;
  try {
    info = await Deno.lstat(dest);
  } catch {
    return;
  }
  if (info.isDirectory && !info.isSymlink) {
    await Deno.remove(dest, { recursive: true });
    return;
  }
  await Deno.remove(dest);
};

/** Unlinks `dest` only when it is a symlink. A real file or directory stays. */
const unlinkDestSymlink = async (dest: string): Promise<void> => {
  try {
    const info = await Deno.lstat(dest);
    if (info.isSymlink) await Deno.remove(dest);
  } catch {
    // Nothing there yet.
  }
};

const copySymlink = async (src: string, dest: string): Promise<void> => {
  const link = await Deno.readLink(src);
  await ensureDir(dirname(dest));
  // `Deno.symlink` does not replace an existing file.
  await removeDest(dest);
  await Deno.symlink(link, dest);
};

/**
 * Copies the contents of `src` into `dest`, skipping `.DS_Store` and `.git`.
 *
 * If `src` is a file it is copied to `dest` directly. If `src` is a directory,
 * its children are mirrored under `dest` so that `dest` becomes a copy of `src`
 * — empty directories included (DragonRuby trees carry empty sounds/, fonts/,
 * sprites/ that games expect to exist).
 *
 * Symlinks are copied as symlinks. The link text is preserved and a symlinked
 * directory is not walked, so `src/leak -> ../outside.txt` does not become a
 * regular file of the outside bytes.
 *
 * Files copy one at a time. @std/fs `copy` fans the whole tree out in parallel
 * with no bound, which exhausts the process fd limit on DragonRuby version
 * trees (thousands of files under samples/ — "Too many open files").
 */
export const copyTree = async (src: string, dest: string): Promise<void> => {
  const info = await Deno.lstat(src);

  if (info.isSymlink) {
    await copySymlink(src, dest);
    return;
  }

  if (info.isFile) {
    // `copyFile` follows a symlink already at `dest` and would overwrite the
    // file outside this tree. Replace the link, then copy.
    await unlinkDestSymlink(dest);
    await ensureDir(dirname(dest));
    await Deno.copyFile(src, dest);
    return;
  }

  // Preorder walk: a directory is yielded before its contents, so ensureDir
  // has always run for a file's parent by the time the file copies.
  // followSymlinks stays off so a symlinked directory is not entered.
  // Skip by the path relative to `src`. An ancestor named `.git` (a
  // submodule checkout lives under `.git/modules`) is not part of the tree.
  for await (const entry of walk(src, { followSymlinks: false })) {
    const rel = relative(src, entry.path);
    if (rel && rel !== "." && copySkips(rel)) continue;
    const target = join(dest, rel);
    if (entry.isSymlink) {
      await copySymlink(entry.path, target);
      continue;
    }
    // A symlink already at `target` must not be followed. Writing through it
    // would change the file outside this tree. A real directory stays so its
    // children can be filled.
    await unlinkDestSymlink(target);
    if (entry.isDirectory) await ensureDir(target);
    else await Deno.copyFile(entry.path, target);
  }
};
