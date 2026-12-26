// The `args.*` chain tree, derived from the engine's own docs and runtime
// source (replaces the spike's curated ARGS_CHAINS). Chain keys come from the
// parenthetical annotations on markdown headings — `# Inputs (`args.inputs`)`,
// `## Mouse (`args.inputs.mouse`)` — and the single-hop `args.` members are the
// union of those md roots and the `GTK::Args` accessors/aliases in args.rb.

import { join } from "@std/path";

import type { ApiEntry } from "../types.ts";
import { firstProse, leadingIdent, parseHeadings } from "./md.ts";

// Their contents are runtime/user-defined (P5): they appear as `args.` members
// but expose no static sub-members, so we never emit a chain entry for them.
// `args.state` has a few (`tick_count`), documented in runtime.md.
const NO_SUBMEMBERS = new Set([
  "args.cvars",
  "args.pixel_arrays",
]);

// Some docs describe a whole `args.*` namespace under a bare entity heading
// (`# Grid`, `# Layout`, `# Runtime (`DR`)`) with no `(`args.x`)` annotation, so
// their members never get keyed to a chain. Map the file to the chain its
// backticked method headings belong to. (`args.geometry` mirrors the Geometry
// module and is aliased in engine.ts instead, to keep its signatures.)
const FILE_CHAIN_ROOTS: Record<string, string> = {
  "grid.md": "args.grid",
  "layout.md": "args.layout",
  "runtime.md": "args.gtk",
};

// Sections of those files whose headings are not methods of the chain:
// `boot`, `tick`, `reset`, … are functions the game defines and the engine
// calls, and `attr_dr` is written in a class body. (In DragonRuby 7.25
// `DR.respond_to?(:boot)` is false.)
const NOT_MEMBERS = new Set(["Top Level Functions", "Class Macros"]);

// `# `Kernel``, below the state section of runtime.md: its members are called
// on the constant.
const KERNEL = /^`Kernel`$/;

const CHAIN_ANNOTATION = /\(`(args[^`]*)`\)/;

// A heading whose only backtick is the chain itself: `` `args.inputs.touch` ``.
const FULL_PATH = /^args(?:\.[\w?!]+)+$/;
const PART = /^[a-z_][\w?!]*$/;

const normalize = (token: string): string => token.trim().replace(/,+$/g, "");

// Every `(a|b)` group, cartesian product. Empty pieces and spaces do not
// invent names (`||`, `a | b`). A group that is not an alternation fails.
const expandGroups = (token: string): string[] | null => {
  const chunks: string[] = [];
  const groups: string[][] = [];
  let last = 0;
  for (const m of token.matchAll(/\(([^)]*)\)/g)) {
    if (!m[1].includes("|")) return null;
    const parts = m[1].split("|");
    if (parts.length < 2 || parts.some((p) => !PART.test(p))) return null;
    chunks.push(token.slice(last, m.index));
    groups.push(parts);
    last = m.index + m[0].length;
  }
  if (groups.length === 0) return null;
  chunks.push(token.slice(last));
  let acc = [""];
  for (let i = 0; i < groups.length; i++) {
    const next: string[] = [];
    for (const base of acc) {
      for (const part of groups[i]) next.push(`${base}${chunks[i]}${part}`);
    }
    acc = next;
  }
  return acc.map((s) => `${s}${chunks[chunks.length - 1]}`);
};

const pathTokens = (text: string): string[] => {
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`]+)`/g)) out.push(m[1]);
  for (const m of text.matchAll(/\*\*([^*]+)\*\*/g)) out.push(m[1]);
  return out;
};

const fullPaths = (text: string): string[] => {
  const keys: string[] = [];
  for (const raw of pathTokens(text)) {
    const token = normalize(raw);
    if (FULL_PATH.test(token)) {
      keys.push(token);
      continue;
    }
    if (!token.includes("args") || !token.includes("(")) continue;
    for (const key of expandChain(token)) {
      const cleaned = normalize(key);
      if (FULL_PATH.test(cleaned)) keys.push(cleaned);
    }
  }
  return keys;
};

// `(left|right)_analog` → left_analog, right_analog.
// `(left|right)_(x|y)` expands both groups. `||` and spaces invent nothing.
const alternationNames = (token: string): string[] | null => {
  const names = expandGroups(token);
  if (!names || names.some((n) => !PART.test(n))) return null;
  return names;
};

const membersOf = (headingText: string): string[] => {
  const names: string[] = [];
  for (const m of headingText.matchAll(/`([^`]+)`/g)) {
    const token = m[1].trim();
    if (FULL_PATH.test(normalize(token))) continue;
    const alt = alternationNames(token);
    if (alt) {
      names.push(...alt);
      continue;
    }
    // A failed alternation must not fall through to a prefix like `key_`.
    if (token.includes("|")) continue;
    const name = leadingIdent(token);
    // `key_STATE?(key)` stands for `key_down?`, `key_held?`, …
    if (name && name !== "args" && !/[A-Z]/.test(name)) names.push(name);
  }
  return names;
};

// A heading that tried to name an `args.*` chain and did not parse. Leaving
// the previous chain open would attach the following members to it.
const looksLikeChain = (text: string): boolean =>
  /`[^`]*\bargs\./.test(text) ||
  /\*\*[^*]*\bargs\./.test(text) ||
  /\(`\s*args\./.test(text);

type MemberDocs = Map<string, string>; // member name -> doc (may be empty)

const parentOf = (chain: string): string => {
  const dot = chain.lastIndexOf(".");
  return dot < 0 ? "args" : chain.slice(0, dot);
};

const leafOf = (chain: string): string =>
  chain.slice(chain.lastIndexOf(".") + 1);

/** Expand the variadic annotation forms shipped in the docs
 * (`controller_(one-four)`, `key_(down|up|held)`, `(left|right)_(x|y)`).
 * An unrecognized parenthetical keeps the literal token and logs — the
 * derivation degrades, never guesses. `||` and spaces are not split. */
export function expandChain(expr: string): string[] {
  const m = expr.match(/^(.*?)\(([^)]+)\)(.*)$/);
  if (!m) return [expr];
  const [, prefix, group, suffix] = m;
  if (group === "one-four") {
    return ["one", "two", "three", "four"].map((o) => `${prefix}${o}${suffix}`);
  }
  if (expr.includes("|")) {
    const names = expandGroups(expr);
    if (names) return names;
  }
  console.error(`drenv lsp: unrecognized args chain annotation \`${expr}\``);
  return [expr];
}

const readArgsAccessors = async (dir: string): Promise<string[]> => {
  let text: string;
  try {
    text = await Deno.readTextFile(
      join(dir, "docs", "oss", "dragon", "args.rb"),
    );
  } catch {
    return [];
  }
  const cls = text.split(/^\s*class Args\b/m)[1];
  if (!cls) return [];
  const body = cls.split(/^\s*(?:class|module)\b/m)[0];
  const names: string[] = [];
  for (const m of body.matchAll(/^\s*attr_accessor\s+:(\w+)/gm)) {
    names.push(m[1]);
  }
  for (const m of body.matchAll(/^\s*alias_method\s+:(\w+)\s*,/gm)) {
    names.push(m[1]);
  }
  return names;
};

/** All `args.*` chains keyed for `EngineIndex.api`. Every chain member is a
 * property (no signature/params); its doc is the first prose paragraph under
 * the member heading, else a generic fallback. */
export async function buildArgsChains(
  dir: string,
): Promise<Map<string, ApiEntry[]>> {
  const chains = new Map<string, MemberDocs>();
  const ensure = (key: string): MemberDocs => {
    let m = chains.get(key);
    if (!m) chains.set(key, m = new Map());
    return m;
  };
  const addMember = (chain: string, name: string, doc: string): void => {
    const m = ensure(chain);
    if (!m.has(name) || (doc && !m.get(name))) m.set(name, doc);
  };

  ensure("args");
  for (const name of await readArgsAccessors(dir)) addMember("args", name, "");

  let apiDir: string;
  try {
    apiDir = join(dir, "docs", "api");
    await Deno.stat(apiDir);
  } catch {
    return finalize(chains);
  }

  const files: string[] = [];
  for await (const e of Deno.readDir(apiDir)) {
    if (e.isFile && e.name.endsWith(".md")) files.push(e.name);
  }
  files.sort();

  for (const file of files) {
    const text = await Deno.readTextFile(join(apiDir, file));
    // A file mapped to a chain root opens that chain from the top; an explicit
    // `(`args.x`)` annotation still overrides it if one appears.
    const root = FILE_CHAIN_ROOTS[file];
    let current: string[] = root ? [root] : [];
    if (root) ensure(root);
    let skipped = 0; // level of the `NOT_MEMBERS` heading we are under
    for (const h of parseHeadings(text)) {
      if (KERNEL.test(h.text)) {
        current = ["Kernel"];
        continue;
      }
      if (skipped && h.level > skipped) continue;
      skipped = root && NOT_MEMBERS.has(h.text) ? h.level : 0;
      const ann = h.text.match(CHAIN_ANNOTATION);
      if (ann) {
        const keys = expandChain(normalize(ann[1]));
        const prose = firstProse(h.body);
        current = [];
        for (const key of keys) {
          addMember(parentOf(key), leafOf(key), prose);
          if (NO_SUBMEMBERS.has(key)) continue;
          ensure(key);
          current.push(key);
        }
        continue;
      }
      const paths = fullPaths(h.text);
      if (paths.length > 0) {
        const prose = firstProse(h.body);
        current = [];
        for (const raw of paths) {
          for (const key of expandChain(raw)) {
            addMember(parentOf(key), leafOf(key), prose);
            if (NO_SUBMEMBERS.has(key)) continue;
            ensure(key);
            current.push(key);
          }
        }
        continue;
      }
      if (looksLikeChain(h.text)) {
        current = [];
        continue;
      }
      if (current.length === 0) continue;
      const doc = firstProse(h.body);
      for (const name of membersOf(h.text)) {
        for (const key of current) addMember(key, name, doc);
      }
    }
  }

  return finalize(chains);
}

const finalize = (chains: Map<string, MemberDocs>): Map<string, ApiEntry[]> => {
  const out = new Map<string, ApiEntry[]>();
  for (const [chain, members] of chains) {
    if (members.size === 0) continue;
    out.set(
      chain,
      [...members].map(([label, doc]) => ({
        label,
        doc: doc || `DragonRuby \`${chain}.${label}\``,
      })),
    );
  }
  return out;
};
