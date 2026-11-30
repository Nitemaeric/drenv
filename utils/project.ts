import { basename, dirname, join, resolve } from "@std/path";

export type Project = {
  /** Project root — holds the `dragonruby` binary and the `mygame` directory. */
  root: string;
  mygame: string;
  manifestPath: string;
  lockPath: string;
};

export class ProjectNotFound extends Error {
  constructor() {
    super(
      "drenv: no DragonRuby project (mygame/) found in this directory or any parent",
    );
    this.name = "ProjectNotFound";
  }
}

const project = (root: string): Project => {
  const mygame = join(root, "mygame");

  return {
    root,
    mygame,
    manifestPath: join(mygame, "drenv.toml"),
    lockPath: join(mygame, "drenv.lock"),
  };
};

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await Deno.stat(path)).isDirectory;
  } catch {
    return false;
  }
};

/** True when a parent directory is itself named `mygame`. */
const ancestorNamedMygame = (dir: string): boolean => {
  let parent = dirname(dir);
  while (parent !== dir) {
    if (basename(parent) === "mygame") return true;
    const next = dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  return false;
};

/**
 * Walks up from `start` to find a DragonRuby project — a directory containing a
 * `mygame/` directory. A directory named `mygame` is the game folder, not the
 * project root, even when it contains a nested `mygame` directory. The
 * `drenv.toml` manifest is optional; commands that need it check for it
 * themselves.
 */
export const findProject = async (
  start: string = Deno.cwd(),
): Promise<Project> => {
  const origin = resolve(start);
  let dir = origin;

  while (true) {
    // Name before contents: `mygame/mygame` must not win over the real root.
    // Starting inside the game folder returns that project. A nested `mygame`
    // reached by walking up is skipped when an outer game already exists.
    // A file named `mygame` is not the game folder. Only a directory is.
    if (basename(dir) === "mygame" && await isDirectory(dir)) {
      // `ancestorNamedMygame` already starts at the parent. Passing `dir`
      // sees an outer `mygame` (`game/mygame/mygame/app` → `game`).
      if (dir === origin || !ancestorNamedMygame(dir)) {
        return project(dirname(dir));
      }
    }
    // A nested `mygame` inside a game (`game/mygame/extra/mygame`) is not a
    // second project. Keep walking so the ancestor named `mygame` wins.
    if (
      await isDirectory(join(dir, "mygame")) &&
      !ancestorNamedMygame(dir)
    ) {
      return project(dir);
    }

    const parent = dirname(dir);
    if (parent === dir) {
      throw new ProjectNotFound();
    }
    dir = parent;
  }
};
