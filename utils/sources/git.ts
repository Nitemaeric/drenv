import type { DependencySpec } from "../manifest.ts";
import { treeDigest } from "../integrity.ts";
import {
  readLibraryDependencies,
  stageIntoVendor,
  type VendorContext,
  vendorDir,
  type VendorResult,
} from "./resolve.ts";

const git = async (
  args: string[],
): Promise<{ ok: boolean; stdout: string }> => {
  let output: Deno.CommandOutput;

  try {
    output = await new Deno.Command("git", {
      args,
      stdout: "piped",
      stderr: "piped",
    }).output();
  } catch {
    throw new Error(
      "drenv: git is required for git dependencies but was not found on PATH",
    );
  }

  return {
    ok: output.success,
    stdout: new TextDecoder().decode(output.stdout).trim(),
  };
};

/**
 * The current upstream commit for a git dependency's tracked ref via
 * `git ls-remote`. Returns null for pinned commits (not listed as a ref) or
 * when the remote can't be reached.
 */
export const gitRef = async (
  spec: DependencySpec,
): Promise<string | null> => {
  // A declared ref is a sha, not a name. Otherwise tag wins over branch, so
  // `tag = "v1"` does not resolve a branch that happens to be named `v1`.
  const pin = spec.ref
    ? "ref"
    : spec.tag
    ? "tag"
    : spec.branch
    ? "branch"
    : "head";
  const named = spec.ref ?? spec.tag ?? spec.branch ?? "HEAD";
  // `ls-remote <name>` is a tail match, so an annotated tag returns only the
  // tag object. `<name>^{}` asks for the peeled commit; a lightweight tag,
  // branch, or unadvertised sha adds no line.
  const { ok, stdout } = await git([
    "ls-remote",
    spec.git!,
    named,
    `${named}^{}`,
  ]);
  if (!ok || !stdout) return null;

  const lines = stdout.split("\n").map((line) => {
    const tab = line.indexOf("\t");
    const sha = (tab === -1 ? line : line.slice(0, tab)).trim();
    const ref = tab === -1 ? "" : line.slice(tab + 1).trim();
    return { sha, ref };
  }).filter((line) => line.sha);

  // `ls-remote`'s pattern is a tail match: `v1` also lists `refs/tags/pre/v1`.
  // Only the exact branch, tag, or HEAD counts. Prefer the peeled commit of
  // that one kind of ref.
  const exact = (ref: string): boolean => {
    if (pin === "head") return ref === "HEAD";
    if (pin === "tag") {
      return ref === `refs/tags/${named}` || ref === `refs/tags/${named}^{}`;
    }
    if (pin === "branch") {
      return ref === `refs/heads/${named}` || ref === `refs/heads/${named}^{}`;
    }
    return ref === `refs/heads/${named}` ||
      ref === `refs/tags/${named}` ||
      ref === `refs/heads/${named}^{}` ||
      ref === `refs/tags/${named}^{}`;
  };
  const matches = lines.filter((line) => exact(line.ref));
  const peeled = matches.find((line) => line.ref.endsWith("^{}"));
  return (peeled ?? matches[0])?.sha || null;
};

export const vendorGit = async (
  spec: DependencySpec,
  ctx: VendorContext,
): Promise<VendorResult> => {
  const url = spec.git!;
  // `ref` wins over tag/branch, matching `gitRef` / `vendorGithub`. A sha is
  // not fetchable with `--depth 1`, so any declared ref clones in full.
  // `clone --branch` prefers a branch when a tag shares its name, so a tag
  // is fetched by its tag ref.

  const tmp = await Deno.makeTempDir({ prefix: "drenv-git-" });

  try {
    if (spec.ref) {
      const { ok } = await git(["clone", url, tmp]);
      if (!ok) {
        throw new Error(`drenv: failed to clone '${spec.name}' from ${url}`);
      }
      const { ok: checkedOut } = await git(["-C", tmp, "checkout", spec.ref]);
      if (!checkedOut) {
        throw new Error(
          `drenv: failed to checkout '${spec.ref}' for '${spec.name}'`,
        );
      }
    } else if (spec.tag) {
      const fail = () => {
        throw new Error(
          `drenv: failed to clone '${spec.name}' from ${url} (ref ${spec.tag})`,
        );
      };
      if (!await git(["init", tmp]).then((r) => r.ok)) fail();
      if (
        !await git(["-C", tmp, "remote", "add", "origin", url]).then((r) =>
          r.ok
        )
      ) fail();
      if (
        !await git([
          "-C",
          tmp,
          "fetch",
          "--depth",
          "1",
          "origin",
          `tag`,
          spec.tag,
        ]).then((r) => r.ok)
      ) fail();
      if (
        !await git(["-C", tmp, "checkout", "--detach", "FETCH_HEAD"]).then((
          r,
        ) => r.ok)
      ) {
        throw new Error(
          `drenv: failed to checkout '${spec.tag}' for '${spec.name}'`,
        );
      }
    } else if (spec.branch) {
      const { ok } = await git([
        "clone",
        "--depth",
        "1",
        "--branch",
        spec.branch,
        url,
        tmp,
      ]);
      if (!ok) {
        throw new Error(
          `drenv: failed to clone '${spec.name}' from ${url} (ref ${spec.branch})`,
        );
      }
    } else {
      const { ok } = await git(["clone", "--depth", "1", url, tmp]);
      if (!ok) {
        throw new Error(`drenv: failed to clone '${spec.name}' from ${url}`);
      }
    }

    const { stdout: sha } = await git(["-C", tmp, "rev-parse", "HEAD"]);

    const { require } = await stageIntoVendor(
      tmp,
      ctx,
      spec.name,
      spec.entrypoint,
    );

    ctx.log(`drenv: vendored ${spec.name} (git:${url})`);

    return {
      locked: {
        name: spec.name,
        source: `git:${url}`,
        ref: sha || undefined,
        ...(spec.ref ? { declared_ref: spec.ref } : {}),
        require: [require],
        integrity: await treeDigest(vendorDir(ctx, spec.name)),
        tag: spec.tag,
        branch: spec.branch,
        entrypoint: spec.entrypoint,
      },
      staged: true,
      dependencies: await readLibraryDependencies(tmp),
    };
  } finally {
    await Deno.remove(tmp, { recursive: true }).catch(() => {});
  }
};
