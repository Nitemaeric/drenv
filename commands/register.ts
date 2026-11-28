import { ensureDir, ensureFile, move } from "@std/fs";
import {
  basename,
  dirname,
  extname,
  isAbsolute,
  relative,
  resolve,
} from "@std/path";
import { configure, ZipReaderStream } from "@zip-js/zip-js";

import { versionsPath } from "../constants.ts";
import { makeDrenvTempDir } from "../utils/temp.ts";
import { dragonrubyBinary, versionCommand } from "../utils/version.ts";
import { validateTier, versionDirName } from "../utils/tier.ts";

configure({ useWebWorkers: false });

export default async function register(
  path: string,
  options: { tier?: string } = {},
) {
  const tier = validateTier(options.tier ?? "standard");
  const zipOrDirectory = await Deno.open(path);

  // Zips are extracted into a throwaway temp directory (not the cwd) and cleaned
  // up afterward. A directory register moves the given path in place.
  let extractDir: string | undefined;
  try {
    if (extname(path) === ".zip") {
      extractDir = await makeDrenvTempDir("drenv-register-");
      path = await extractZip(zipOrDirectory, extractDir);
    }

    const directory = await Deno.open(path);
    let directoryInfo: Deno.FileInfo;
    try {
      directoryInfo = await directory.stat();
    } finally {
      directory.close();
    }

    if (!directoryInfo.isDirectory) {
      throw new Error(
        "drenv: <path> must be a directory with the dragonruby executable or a zip file",
      );
    }

    const version = await versionCommand(path);
    const dirName = versionDirName(version, tier);

    await ensureDir(versionsPath);

    // Overwrite an existing install of the same version and tier. Different
    // tiers of the same version get distinct directory names (`7.11`,
    // `7.11-pro`), so they coexist rather than clobbering each other.
    await move(path, `${versionsPath}/${dirName}`, { overwrite: true });

    return `drenv: Installed ${dirName}`;
  } finally {
    try {
      zipOrDirectory.close();
    } catch {
      // Reading the zip may already have closed the handle.
    }
    if (extractDir) {
      await Deno.remove(extractDir, { recursive: true }).catch(() => {});
    }
  }
}

/** Resolved path of a zip entry, or a `drenv:` error if it leaves `baseDir`. */
const zipEntryDestination = (baseDir: string, filename: string): string => {
  const name = filename.replaceAll("\\", "/");
  if (
    isAbsolute(filename) || name.startsWith("/") || /^[A-Za-z]:\//.test(name)
  ) {
    throw new Error(`drenv: refusing absolute zip entry '${filename}'`);
  }

  const root = resolve(baseDir);
  const fullPath = resolve(root, name);
  const rel = relative(root, fullPath);
  if (rel === "" || isAbsolute(rel) || rel.split(/[/\\]/).includes("..")) {
    throw new Error(`drenv: zip entry '${filename}' escapes the destination`);
  }
  return fullPath;
};

const extractZip = async (zip: Deno.FsFile, baseDir: string) => {
  let firstDirectory: string | undefined;
  const binaryName = basename(dragonrubyBinary(baseDir));
  // Parent directories of engine binaries. A valid archive has exactly one,
  // and it is the first directory entry — that directory is what gets moved.
  const engineRoots = new Set<string>();

  for await (
    const entry of zip.readable.pipeThrough(new ZipReaderStream())
  ) {
    let fullPath: string;
    try {
      fullPath = zipEntryDestination(baseDir, entry.filename);
    } catch (error) {
      // Drain the entry so the zip stream can settle, but never write it.
      await entry.readable?.pipeTo(new WritableStream()).catch(() => {});
      throw error;
    }

    if (entry.directory) {
      firstDirectory ??= fullPath;
      await ensureDir(fullPath);
      continue;
    }

    await ensureFile(fullPath);
    await entry.readable?.pipeTo((await Deno.create(fullPath)).writable);

    if (basename(fullPath) === binaryName) {
      engineRoots.add(resolve(dirname(fullPath)));
    }

    if (entry.executable && Deno.build.os !== "windows") {
      await Deno.chmod(fullPath, 0o755);
    }
  }

  if (!firstDirectory) {
    throw new Error("drenv: zip has no directory");
  }

  if (engineRoots.size !== 1 || !engineRoots.has(firstDirectory)) {
    throw new Error("drenv: zip's first directory is not the engine root");
  }

  return firstDirectory;
};
