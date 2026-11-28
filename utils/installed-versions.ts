import { versionsPath } from "../constants.ts";
import {
  splitVersionInput,
  type Tier,
  TIER_PRECEDENCE,
  tierRank,
  versionDirName,
} from "./tier.ts";

type ComparableVersion = {
  major: number;
  minor: number;
  patch: number;
  /** Prerelease token (`beta`, `beta.2`); null is a release and ranks higher. */
  pre: string | null;
  tier: Tier;
};

const parseComparable = (input: string): ComparableVersion => {
  let rest = input;
  let tier: Tier = "standard";
  const tierMatch = rest.match(/-(standard|indie|pro)$/i);
  if (tierMatch) {
    tier = tierMatch[1].toLowerCase() as Tier;
    rest = rest.slice(0, -tierMatch[0].length);
  }

  const num = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(rest);
  if (!num) {
    return { major: 0, minor: 0, patch: 0, pre: rest || null, tier };
  }

  const tail = rest.slice(num[0].length);
  const pre = tail.startsWith("-") ? tail.slice(1) : tail;
  return {
    major: Number(num[1]),
    minor: num[2] !== undefined ? Number(num[2]) : 0,
    patch: num[3] !== undefined ? Number(num[3]) : 0,
    pre: pre || null,
    tier,
  };
};

/** Numeric runs compare as numbers so `beta2` < `beta10`. */
const compareIdents = (first: string, second: string): number => {
  const a = first.match(/\d+|[A-Za-z]+/g) ?? [];
  const b = second.match(/\d+|[A-Za-z]+/g) ?? [];
  const count = Math.max(a.length, b.length);
  for (let i = 0; i < count; i++) {
    const left = a[i];
    const right = b[i];
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    const leftNum = /^\d+$/.test(left) ? Number(left) : null;
    const rightNum = /^\d+$/.test(right) ? Number(right) : null;
    if (leftNum !== null && rightNum !== null && leftNum !== rightNum) {
      return leftNum - rightNum;
    }
    if (leftNum !== null && rightNum === null) return -1;
    if (leftNum === null && rightNum !== null) return 1;
    if (left !== right) return left < right ? -1 : 1;
  }
  return 0;
};

const comparePre = (first: string | null, second: string | null): number => {
  if (first === second) return 0;
  // A release outranks a prerelease of the same numbers (`7.11` > `7.11-beta`).
  if (first === null) return 1;
  if (second === null) return -1;
  return compareIdents(first, second);
};

/**
 * Total order over the strings the version helpers accept. Numbers first
 * (`7.12-beta` > `7.11-pro`), then a trailing prerelease token, then tier
 * (`7.11-pro` > `7.11`). `-standard` is the bare version. Never NaN.
 */
export const compareVersions = (first: string, second: string): number => {
  const a = parseComparable(first);
  const b = parseComparable(second);
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  const pre = comparePre(a.pre, b.pre);
  if (pre !== 0) return pre;
  return tierRank(a.tier) - tierRank(b.tier);
};

/** Installed version directory names (may carry a tier suffix), newest first. */
export const installedVersions = async (): Promise<string[]> => {
  let entries: Deno.DirEntry[] = [];

  try {
    entries = await Array.fromAsync(Deno.readDir(versionsPath));
  } catch {
    // No versions installed yet.
  }

  return entries
    .filter((entry) => entry.isDirectory)
    .map((entry) => entry.name)
    .toSorted((first, second) => compareVersions(second, first));
};

/** The newest installed version directory, or undefined when none exist. */
export const latestInstalledVersion = async (): Promise<
  string | undefined
> => {
  return (await installedVersions())[0];
};

/**
 * Resolves user input to an installed directory name against a known set.
 * Bare input (`7.11`) resolves to the highest installed tier (pro, then indie,
 * then standard); an explicit suffix (`7.11-pro`) pins the tier.
 */
export const resolveAgainst = (
  input: string,
  installed: Iterable<string>,
): string | undefined => {
  const set = installed instanceof Set ? installed : new Set(installed);
  const { version, tier } = splitVersionInput(input);

  if (tier) {
    const dir = versionDirName(version, tier);
    return set.has(dir) ? dir : undefined;
  }

  for (const candidate of TIER_PRECEDENCE) {
    const dir = versionDirName(version, candidate);
    if (set.has(dir)) return dir;
  }
  return undefined;
};

/** Resolves user input to an installed directory name, or undefined. */
export const resolveVersionDir = async (
  input: string,
): Promise<string | undefined> => {
  return resolveAgainst(input, await installedVersions());
};
