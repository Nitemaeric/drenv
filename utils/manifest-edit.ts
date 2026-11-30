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
      // `@std/toml` takes four characters after `\u` and six after `\U`,
      // then `parseInt` stops at the first non-hex. `\U00041G` is U+0041
      // and the `G` is consumed. A window that is not a code point is not a key.
      const len = n === "u" ? 4 : 6;
      const hex = line.slice(i + 1, i + 1 + len);
      if (hex.length < len) return null;
      const code = Number.parseInt(`0x${hex}`, 16);
      if (!Number.isInteger(code) || code > 0x10ffff) return null;
      value += String.fromCodePoint(code);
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

/** Dotted parts of a table header starting at `from`, or null.
 * `end` is the column after the closing bracket. A key or another header may
 * follow on the same line. `[[bin]]` ends the current block and is not
 * `[dependencies]`. */
const tableHeaderParts = (
  line: string,
  from = 0,
): { parts: string[]; end: number } | null => {
  let i = from;
  while (isSpace(line[i])) i++;
  if (line[i] !== "[") return null;
  i++;
  const array = line[i] === "[";
  if (array) i++;

  const parts: string[] = [];
  while (i < line.length) {
    while (isSpace(line[i])) i++;
    if (line[i] === "]") {
      i++;
      if (array) {
        if (line[i] !== "]") return null;
        i++;
      }
      while (isSpace(line[i])) i++;
      if (i < line.length && line[i] !== "#") {
        // `[dependencies.bar] path = "../bar"` is still that header.
        const rest = line.slice(i);
        if (!readAssignment(rest) && !tableHeaderParts(rest)) return null;
      }
      return parts.length > 0 ? { parts, end: i } : null;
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

type Assign = { parts: string[]; eq: number };

/** Dotted key of a `name = ...` assignment, or null. `"foo.bar"` is one part.
 * `from` selects a later assignment on the same line. */
const readAssignment = (line: string, from = 0): Assign | null => {
  let i = from;
  while (isSpace(line[i])) i++;
  if (line[i] === undefined || line[i] === "#") return null;

  const parts: string[] = [];
  while (true) {
    const key = readKey(line, i);
    if (!key) return null;
    parts.push(key.value);
    i = key.end;
    while (isSpace(line[i])) i++;
    if (line[i] === ".") {
      i++;
      while (isSpace(line[i])) i++;
      continue;
    }
    break;
  }
  if (line[i] !== "=") return null;
  return { parts, eq: i };
};

type Ml = '"' | "'";

/** Index of the closing delimiter, or -1.
 * One unescaped quote immediately before `"""` is content (`""""` closes on
 * the last three). `@std/toml` rejects two. A basic closer still needs an
 * even run of backslashes; `\"""` escapes the first quote. A literal `'''`
 * has no escapes. */
const mlCloserAt = (line: string, from: number, ml: Ml): number => {
  const quote = ml;
  let i = from;
  while (i < line.length) {
    if (line[i] !== quote) {
      i++;
      continue;
    }
    if (ml === '"') {
      let slashes = 0;
      for (let k = i - 1; k >= 0 && line[k] === "\\"; k--) slashes++;
      if (slashes % 2 === 1) {
        i++;
        continue;
      }
    }
    let run = 0;
    while (i + run < line.length && line[i + run] === quote) run++;
    if (run >= 3) return i + Math.min(run - 3, 1);
    i += run;
  }
  return -1;
};

/** Tracks a `"""` or `'''` that opens or closes on this line. A triple quote
 * inside a basic string or a comment is not a multiline string. */
const advanceMl = (line: string, open: Ml | null): Ml | null => {
  let i = 0;
  let state = open;
  while (i < line.length) {
    if (state) {
      const idx = mlCloserAt(line, i, state);
      if (idx < 0) return state;
      i = idx + 3;
      state = null;
      continue;
    }
    const c = line[i];
    if (c === "#") return state;
    if (c === '"' || c === "'") {
      const delim = c === '"' ? '"""' : "'''";
      if (line.startsWith(delim, i)) {
        const close = mlCloserAt(line, i + 3, c);
        if (close < 0) return c;
        i = close + 3;
        continue;
      }
      i++;
      if (c === "'") {
        while (i < line.length && line[i] !== "'") i++;
        if (i < line.length) i++;
      } else {
        while (i < line.length) {
          if (line[i] === "\\") {
            i += 2;
            continue;
          }
          if (line[i] === '"') {
            i++;
            break;
          }
          i++;
        }
      }
      continue;
    }
    i++;
  }
  return state;
};

/** Column where the next key or header starts, or -1 when the rest is
 * whitespace or a comment. A second dependency may share the line. */
const statementAt = (line: string, from: number): number => {
  let i = from;
  while (isSpace(line[i])) i++;
  if (i >= line.length || line[i] === "#") return -1;
  const rest = line.slice(i);
  if (readAssignment(rest) || tableHeaderParts(rest)) return i;
  return -1;
};

/** A later key or table header, not the continuation of a value.
 * `bar . path =` is an assignment. Spaces around the dot do not make it
 * part of the previous value. */
const nextStatement = (line: string): boolean => statementAt(line, 0) >= 0;

type Pos = { line: number; col: number };

/** End of a finished value. A key that follows on this line stays put. */
const finishValue = (line: string, lineNo: number, i: number): Pos => {
  const at = statementAt(line, i);
  if (at >= 0) return { line: lineNo, col: at };
  return { line: lineNo + 1, col: 0 };
};

/** Position just after the value that starts after `eq` on `start`.
 * `col === 0` means the value consumed through the line before `line`. */
const valueEnd = (lines: string[], start: number, eq: number): Pos => {
  let ml: Ml | null = null;
  let depth = 0;
  // `foo =\n  { ... }` has no value token on the `=` line. Keep scanning.
  let started = false;
  for (let lineNo = start; lineNo < lines.length; lineNo++) {
    const line = lines[lineNo];
    if (
      lineNo > start && !started && !ml && depth === 0 && nextStatement(line)
    ) {
      return { line: lineNo, col: 0 };
    }
    let i = lineNo === start ? eq + 1 : 0;
    while (i < line.length) {
      if (ml) {
        const idx = mlCloserAt(line, i, ml);
        if (idx < 0) break;
        i = idx + 3;
        ml = null;
        if (depth === 0) return finishValue(line, lineNo, i);
        continue;
      }
      const c = line[i];
      if (c === " " || c === "\t" || c === "\r") {
        i++;
        continue;
      }
      // A `#` comment hides the rest of the line at any brace depth. A `}`
      // written in that comment is not the end of an inline table.
      if (c === "#") break;
      started = true;
      if (line.startsWith('"""', i) || line.startsWith("'''", i)) {
        ml = line.startsWith('"""', i) ? '"' : "'";
        i += 3;
        continue;
      }
      if (c === '"' || c === "'") {
        i++;
        if (c === "'") {
          while (i < line.length && line[i] !== "'") i++;
          if (i < line.length) i++;
        } else {
          while (i < line.length) {
            if (line[i] === "\\") {
              i += 2;
              continue;
            }
            if (line[i] === '"') {
              i++;
              break;
            }
            i++;
          }
        }
        if (depth === 0) return finishValue(line, lineNo, i);
        continue;
      }
      if (c === "{" || c === "[") {
        depth++;
        i++;
        continue;
      }
      if (c === "}" || c === "]") {
        if (depth > 0) depth--;
        i++;
        if (depth === 0) return finishValue(line, lineNo, i);
        continue;
      }
      i++;
      if (depth === 0) {
        // A bare value ends at whitespace, a comment, or the next key or
        // header. `1[dependencies.bar]` is `1` and then that header.
        // `1979-05-27 07:32:00` keeps the time, which is not a statement.
        while (
          i < line.length &&
          !isSpace(line[i]) &&
          line[i] !== "#" &&
          line[i] !== "[" &&
          line[i] !== '"' &&
          line[i] !== "'"
        ) i++;
        const at = statementAt(line, i);
        if (at >= 0) return { line: lineNo, col: at };
        continue;
      }
    }
    if (!ml && depth === 0) {
      if (started) return { line: lineNo + 1, col: 0 };
      continue;
    }
  }
  return { line: lines.length, col: 0 };
};

/**
 * Every range that declares `name`: a `[dependencies.name]` header and its
 * subtables, plus dotted keys and inline tables under a bare `[dependencies]`.
 * A quoted key `"foo.bar"` matches only that exact name.
 */
type Range = {
  startLine: number;
  startCol: number;
  endLine: number;
  endCol: number;
};

const dependencyRanges = (lines: string[], name: string): Range[] => {
  const ranges: Range[] = [];
  let ml: Ml | null = null;
  let inTable = false;
  let inDependencies = false;
  let blockStart: { line: number; col: number } | null = null;

  const closeBlock = (endLine: number, endCol: number) => {
    if (blockStart === null) return;
    ranges.push({
      startLine: blockStart.line,
      startCol: blockStart.col,
      endLine,
      endCol,
    });
    blockStart = null;
  };

  const matchesAssignment = (parts: string[]): boolean => {
    if (inDependencies && parts[0] === name) return true;
    // `dependencies.foo.path = ".."` is a root key. @std/toml accepts it,
    // and it is not under a `[dependencies]` header.
    return !inTable && parts[0] === "dependencies" && parts[1] === name;
  };

  let i = 0;
  let resumeCol = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (ml) {
      ml = advanceMl(line, ml);
      i++;
      resumeCol = 0;
      continue;
    }

    let col = resumeCol;
    resumeCol = 0;
    let jumped = false;
    while (col < line.length) {
      while (isSpace(line[col])) col++;
      if (col >= line.length || line[col] === "#") break;

      // A value can contain a line that looks like a header. `["sprites"]`
      // and `["dependencies"]` inside `include = [` are array elements.
      // Those lines are skipped by `valueEnd`, so a `[` here is a header.
      if (line[col] === "[") {
        const header = tableHeaderParts(line, col);
        if (!header) break;
        closeBlock(i, col);
        inTable = true;
        inDependencies = header.parts.length === 1 &&
          header.parts[0] === "dependencies";
        if (
          header.parts[0] === "dependencies" && header.parts[1] === name
        ) {
          blockStart = { line: i, col };
        }
        col = header.end;
        continue;
      }

      const assign = readAssignment(line, col);
      if (!assign) break;
      const end = valueEnd(lines, i, assign.eq);
      if (matchesAssignment(assign.parts)) {
        ranges.push({
          startLine: i,
          startCol: col,
          endLine: end.line,
          endCol: end.col,
        });
      }
      if (end.line === i) {
        if (end.col <= col) break;
        col = end.col;
        continue;
      }
      // The value runs onto a later line. A header may share the closing
      // line (`""" [dependencies.bar]`), so resume there instead of at
      // column 0.
      if (end.col > 0) resumeCol = end.col;
      i = end.line;
      jumped = true;
      break;
    }

    if (jumped) continue;
    ml = advanceMl(line, ml);
    i++;
  }

  closeBlock(lines.length, 0);
  return ranges;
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

/** Deletes one recorded span. A key that shares a line keeps the other key. */
const applyRange = (lines: string[], range: Range): void => {
  const { startLine, startCol, endLine, endCol } = range;
  if (startLine === endLine) {
    const line = lines[startLine] ?? "";
    const kept = line.slice(0, startCol) + line.slice(endCol);
    if (kept.trim() === "") {
      lines.splice(startLine, 1);
      collapseRemovalGap(lines, startLine);
    } else {
      lines[startLine] = kept;
    }
    return;
  }

  if (endCol > 0) lines[endLine] = lines[endLine].slice(endCol);
  if (startCol > 0) {
    lines[startLine] = lines[startLine].slice(0, startCol).trimEnd();
  }
  const dropFrom = startCol > 0 ? startLine + 1 : startLine;
  if (endLine > dropFrom) lines.splice(dropFrom, endLine - dropFrom);
  if (startCol > 0 && (lines[startLine] ?? "").trim() === "") {
    lines.splice(startLine, 1);
    collapseRemovalGap(lines, startLine);
  } else if (startCol === 0) {
    collapseRemovalGap(lines, startLine);
  }
};

/** Removes a dependency's block from the manifest text. */
export const removeDependencyFromManifest = async (
  path: string,
  name: string,
): Promise<void> => {
  const lines = (await Deno.readTextFile(path)).split("\n");
  const ranges = dependencyRanges(lines, name);
  if (ranges.length === 0) {
    throw new InvalidManifest(`dependency '${name}' is not in the manifest`);
  }

  for (let i = ranges.length - 1; i >= 0; i--) {
    applyRange(lines, ranges[i]!);
  }

  await Deno.writeTextFile(path, `${lines.join("\n").trimEnd()}\n`);
};
