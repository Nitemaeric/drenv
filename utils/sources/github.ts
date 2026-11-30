import { ensureDir } from "@std/fs";
import { dirname, isAbsolute, join, relative } from "@std/path";
import { configure, ZipReaderStream } from "@zip-js/zip-js";

import type { DependencySpec } from "../manifest.ts";
import { treeDigest } from "../integrity.ts";
import {
  readLibraryDependencies,
  stageIntoVendor,
  type VendorContext,
  vendorDir,
  type VendorResult,
} from "./resolve.ts";

configure({ useWebWorkers: false });

/** True when a zip path, after the archive's top folder is stripped, escapes. */
const zipEntryEscapes = (staging: string, inner: string): boolean => {
  if (isAbsolute(inner) || inner.split(/[\\/]/).includes("..")) return true;
  const rel = relative(staging, join(staging, inner));
  return isAbsolute(rel) || rel.split(/[\\/]/).includes("..");
};

const resolveSha = async (
  owner: string,
  repo: string,
  ref: string,
): Promise<string | undefined> => {
  try {
    const response = await fetch(
      `https://api.github.com/repos/${owner}/${repo}/commits/${ref}`,
      { headers: { "Accept": "application/vnd.github.sha" } },
    );
    if (!response.ok) return undefined;
    return (await response.text()).trim();
  } catch {
    return undefined;
  }
};

/** The current upstream commit for a github dependency's requested ref. */
export const githubRef = async (
  spec: DependencySpec,
): Promise<string | null> => {
  const [owner, repo] = spec.github!.split("/");
  if (!owner || !repo) return null;

  const requested = spec.ref ?? spec.tag ?? spec.branch ?? "HEAD";
  return (await resolveSha(owner, repo, requested)) ?? null;
};

export const vendorGithub = async (
  spec: DependencySpec,
  ctx: VendorContext,
): Promise<VendorResult> => {
  const [owner, repo] = spec.github!.split("/");

  if (!owner || !repo) {
    throw new Error(
      `drenv: invalid github source '${spec.github}' for '${spec.name}' (expected owner/repo)`,
    );
  }

  const requested = spec.ref ?? spec.tag ?? spec.branch ?? "HEAD";
  const sha = await resolveSha(owner, repo, requested);
  const downloadRef = sha ?? requested;

  const url = `https://codeload.github.com/${owner}/${repo}/zip/${downloadRef}`;
  const response = await fetch(url);
  if (!response.ok || !response.body) {
    throw new Error(
      `drenv: failed to download '${spec.name}' from ${url} (status ${response.status})`,
    );
  }

  const staging = await Deno.makeTempDir({ prefix: "drenv-gh-" });

  try {
    for await (
      const entry of response.body.pipeThrough(new ZipReaderStream())
    ) {
      if (entry.directory) continue;

      // GitHub archives nest everything under a `<repo>-<ref>/` directory.
      const inner = entry.filename.split("/").slice(1).join("/");
      if (!inner) continue;

      if (zipEntryEscapes(staging, inner)) {
        // ZipReaderStream starts getData without awaiting it. Drain so that
        // promise settles, but do not write the entry into staging.
        await entry.readable?.pipeTo(new WritableStream()).catch(() => {});
        throw new Error(
          `drenv: zip entry '${entry.filename}' escapes the staging directory for '${spec.name}'`,
        );
      }

      if (inner.endsWith(".DS_Store")) continue;

      const target = join(staging, inner);
      await ensureDir(dirname(target));
      await entry.readable?.pipeTo((await Deno.create(target)).writable);
    }

    const { require } = await stageIntoVendor(
      staging,
      ctx,
      spec.name,
      spec.entrypoint,
    );

    ctx.log(
      `drenv: vendored ${spec.name} (github:${spec.github}@${downloadRef})`,
    );

    return {
      locked: {
        name: spec.name,
        source: `github:${spec.github}`,
        ref: sha ?? downloadRef,
        ...(spec.ref ? { declared_ref: spec.ref } : {}),
        require: [require],
        integrity: await treeDigest(vendorDir(ctx, spec.name)),
        tag: spec.tag,
        branch: spec.branch,
        entrypoint: spec.entrypoint,
      },
      staged: true,
      dependencies: await readLibraryDependencies(staging),
    };
  } finally {
    await Deno.remove(staging, { recursive: true }).catch(() => {});
  }
};
