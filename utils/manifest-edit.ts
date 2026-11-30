import { ensureDir } from "@std/fs";
import { basename, dirname } from "@std/path";

import {
  type DependencySpec,
  InvalidManifest,
  SOURCE_KINDS,
  type SourceKind,
  sourceKind,
} from "./manifest.ts";

export type ParsedSource = {
  kind: SourceKind;
  value: string;
  /** Tag parsed from a `github:owner/repo@tag` shorthand, if present. */
  tag?: string;
};

/** Infers a source kind from an unprefixed spec. */
const inferKind = (spec: string): SourceKind | undefined => {
  if (/^[./]/.test(spec)) return "path";
  if (/^https?:\/\//.test(spec)) return spec.endsWith(".git") ? "git" : "url";
  if (/^git@/.test(spec) || spec.endsWith(".git")) return "git";
  if (/^[\w.-]+\/[\w.-]+(@[\w.-]+)?$/.test(spec)) return "github";
  return undefined;
};

const withTag = (
  kind: SourceKind,
  value: string,
  spec: string,
): ParsedSource => {
  let tag: string | undefined;

  // `owner/repo@tag` shorthand — github only, since git/url/path values can
  // legitimately contain `@`.
  if (kind === "github") {
    const at = value.lastIndexOf("@");
    if (at > 0) {
      tag = value.slice(at + 1);
      value = value.slice(0, at);
    }
  }

  if (!value) {
    throw new InvalidManifest(`source '${spec}' is missing a value`);
  }

  return { kind, value, tag };
};

/**
 * Parses a source spec into a kind and value. An explicit `kind:value` prefix
 * wins; otherwise the kind is inferred — `../lib` and `/abs` are paths,
 * `owner/repo[@tag]` is github, and `http(s)://…`/`git@…`/`*.git` are url/git.
 */
export const parseSource = (spec: string): ParsedSource => {
  const separator = spec.indexOf(":");

  if (separator !== -1) {
    const prefix = spec.slice(0, separator);
    if (SOURCE_KINDS.includes(prefix as SourceKind)) {
      return withTag(prefix as SourceKind, spec.slice(separator + 1), spec);
    }
  }

  const kind = inferKind(spec);
  if (!kind) {
    throw new InvalidManifest(
      `invalid source '${spec}' (use a path like ../lib, owner/repo, a URL, or an explicit github:/git:/url:/path: prefix)`,
    );
  }

  return withTag(kind, spec, spec);
};

/** Derives a default dependency name from a parsed source. */
export const deriveName = (source: ParsedSource): string => {
  switch (source.kind) {
    case "github":
      return source.value.split("/").pop() ?? source.value;
    case "git":
      return basename(source.value).replace(/\.git$/, "");
    case "url":
      return basename(new URL(source.value).pathname).replace(/\.[^.]+$/, "");
    case "path":
      return basename(source.value.replace(/\/+$/, ""));
  }
};

const BARE_KEY = /^[A-Za-z0-9_-]+$/;

/** TOML basic string, including the surrounding quotes. */
const tomlBasic = (value: string): string => {
  let out = "";
  for (const ch of value) {
    switch (ch) {
      case "\\":
        out += "\\\\";
        break;
      case '"':
        out += '\\"';
        break;
      case "\b":
        out += "\\b";
        break;
      case "\t":
        out += "\\t";
        break;
      case "\n":
        out += "\\n";
        break;
      case "\f":
        out += "\\f";
        break;
      case "\r":
        out += "\\r";
        break;
      default: {
        const cp = ch.codePointAt(0) ?? 0;
        if (cp < 0x20 || cp === 0x7f) {
          out += `\\u${cp.toString(16).padStart(4, "0")}`;
        } else {
          out += ch;
        }
      }
    }
  }
  return `"${out}"`;
};

/** Bare key when legal; otherwise a quoted basic-string key. */
const tomlKey = (name: string): string =>
  BARE_KEY.test(name) ? name : tomlBasic(name);

/** Renders a single `[dependencies.<name>]` TOML block. */
export const dependencyBlock = (dep: DependencySpec): string => {
  const kind = sourceKind(dep);
  const lines = [
    `[dependencies.${tomlKey(dep.name)}]`,
    `${kind} = ${tomlBasic(dep[kind] ?? "")}`,
  ];

  if (dep.tag) lines.push(`tag = ${tomlBasic(dep.tag)}`);
  if (dep.branch) lines.push(`branch = ${tomlBasic(dep.branch)}`);
  if (dep.ref) lines.push(`ref = ${tomlBasic(dep.ref)}`);
  if (dep.entrypoint) lines.push(`entrypoint = ${tomlBasic(dep.entrypoint)}`);

  return lines.join("\n") + "\n";
};

/** Appends a dependency block to the manifest, creating the file if needed. */
export const addDependencyToManifest = async (
  path: string,
  dep: DependencySpec,
): Promise<void> => {
  let existing = "";
  try {
    existing = await Deno.readTextFile(path);
  } catch {
    // Manifest doesn't exist yet — it will be created below.
  }

  const prefix = existing.trim() ? `${existing.trimEnd()}\n\n` : "";

  await ensureDir(dirname(path));
  await Deno.writeTextFile(path, prefix + dependencyBlock(dep));
};

const isSpace = (c: string | undefined): boolean =>
  c === " " || c === "\t" || c === "\r";

const readQuoted = (
  line: string,
  start: number,
): { value: string; end: number } | null => {
  const quote = line[start];
  if (quote !== '"' && quote !== "'") return null;

  let i = start + 1;
  let value = "";
  if (quote === "'") {
    while (i < line.length && line[i] !== "'") value += line[i++];
    if (line[i] !== "'") return null;
    return { value, end: i + 1 };
  }

  while (i < line.length) {
    const c = line[i];
    if (c === '"') return { value, end: i + 1 };
    if (c !== "\\") {
      value += c;
      i++;
      continue;
    }

    const n = line[++i];
    const simple: Record<string, string> = {
      b: "\b",
      t: "\t",
      n: "\n",
      f: "\f",
      r: "\r",
      '"': '"',
      "\\": "\\",
    };
    if (n === undefined) return null;
    if (n in simple) {
      value += simple[n];
      i++;
      continue;
    }
    if (n === "u" || n === "U") {
      const len = n === "u" ? 4 : 8;
      const hex = line.slice(i + 1, i + 1 + len);
      if (!new RegExp(`^[0-9A-Fa-f]{${len}}$`).test(hex)) return null;
      value += String.fromCodePoint(Number.parseInt(hex, 16));
      i += 1 + len;
      continue;
    }
    return null;
  }
  return null;
};

const readKey = (
  line: string,
  start: number,
): { value: string; end: number } | null => {
  const q = line[start];
  if (q === '"' || q === "'") return readQuoted(line, start);
  let i = start;
  while (i < line.length && /[A-Za-z0-9_-]/.test(line[i])) i++;
  if (i === start) return null;
  return { value: line.slice(start, i), end: i };
};

/** Dotted parts of a table header, or null when the line is not one. */
const tableHeaderParts = (line: string): string[] | null => {
  let i = 0;
  while (isSpace(line[i])) i++;
  if (line[i] !== "[") return null;
  i++;
  if (line[i] === "[") return null;

  const parts: string[] = [];
  while (i < line.length) {
    while (isSpace(line[i])) i++;
    if (line[i] === "]") {
      i++;
      while (isSpace(line[i])) i++;
      if (i < line.length && line[i] !== "#") return null;
      return parts.length > 0 ? parts : null;
    }

    const part = readKey(line, i);
    if (!part) return null;
    parts.push(part.value);
    i = part.end;
    while (isSpace(line[i])) i++;
    if (line[i] === ".") {
      i++;
      continue;
    }
    if (line[i] === "]") continue;
    return null;
  }
  return null;
};

/** Key of a `name = ...` assignment, or null. */
const assignmentKey = (line: string): string | null => {
  let i = 0;
  while (isSpace(line[i])) i++;
  if (line[i] === undefined || line[i] === "#") return null;
  const key = readKey(line, i);
  if (!key) return null;
  i = key.end;
  while (isSpace(line[i])) i++;
  if (line[i] !== "=") return null;
  return key.value;
};

/**
 * Locates a `[dependencies.name]` block or one inline `name = ...` entry under
 * a bare `[dependencies]` table. The name must match exactly.
 */
const findDependencyRange = (
  lines: string[],
  name: string,
): { start: number; end: number } | null => {
  let inDependencies = false;

  for (let i = 0; i < lines.length; i++) {
    const header = tableHeaderParts(lines[i]);
    if (header) {
      inDependencies = header.length === 1 && header[0] === "dependencies";
      if (
        header.length === 2 && header[0] === "dependencies" &&
        header[1] === name
      ) {
        let end = i + 1;
        while (end < lines.length && !lines[end].trim().startsWith("[")) {
          end++;
        }
        return { start: i, end };
      }
      continue;
    }

    if (inDependencies && assignmentKey(lines[i]) === name) {
      return { start: i, end: i + 1 };
    }
  }

  return null;
};

/** Collapses blank lines at the removal point only, not elsewhere in the file. */
const collapseRemovalGap = (lines: string[], index: number): void => {
  let start = index;
  while (start > 0 && lines[start - 1] === "") start--;
  let end = index;
  while (end < lines.length && lines[end] === "") end++;

  const blanks = end - start;
  if (blanks === 0) return;
  if (start === 0) {
    lines.splice(0, blanks);
    return;
  }
  if (end === lines.length) return;
  if (blanks > 1) lines.splice(start + 1, blanks - 1);
};

/** Removes a dependency's block from the manifest text. */
export const removeDependencyFromManifest = async (
  path: string,
  name: string,
): Promise<void> => {
  const lines = (await Deno.readTextFile(path)).split("\n");
  const range = findDependencyRange(lines, name);
  if (!range) {
    throw new InvalidManifest(`dependency '${name}' is not in the manifest`);
  }

  lines.splice(range.start, range.end - range.start);
  collapseRemovalGap(lines, range.start);

  await Deno.writeTextFile(path, `${lines.join("\n").trimEnd()}\n`);
};
