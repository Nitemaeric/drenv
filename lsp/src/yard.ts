import type { ConstResolver, Def, YardSig, YardTags } from "./types.ts";

const CONST_PATH = /^[A-Z]\w*(::[A-Z]\w*)*$/;

const constLink = (path: string, hit: Def): string =>
  `[\`${path}\`](${hit.uri}#L${hit.range.start.line + 1})`;

export class YardRenderer {
  #resolver: ConstResolver;
  #cache = new Map<string, string>();

  constructor(resolver: ConstResolver) {
    this.#resolver = resolver;
  }

  /** RDoc inline code markup (`+foo+`) → markdown backticks. */
  inlineMd(s: string): string {
    return s.replace(/\+([^\s+][^+]*?)\+/g, "`$1`");
  }

  /** Renders a YARD type list (`[Animation, nil]`), linking each alternative
   * that resolves to a workspace class or module. */
  renderType(type: string, container: string): string {
    return type.split(",").map((part) => {
      const t = part.trim();
      const hit = CONST_PATH.test(t)
        ? this.#resolver.resolveConst(t, container)
        : null;
      return hit ? constLink(t, hit) : `\`${t}\``;
    }).join(", ");
  }

  /** Resolves a `@see Some::Const` reference to a markdown link when the
   * constant exists in the workspace index. */
  #seeLink(rest: string, container: string): string {
    const target = rest.trim().split(/\s+/)[0] ?? "";
    const hit = CONST_PATH.test(target)
      ? this.#resolver.resolveConst(target, container)
      : null;
    if (!hit) return `_See:_ ${this.inlineMd(rest)}`;
    const trailing = rest.trim().slice(target.length);
    return `_See:_ ${constLink(target, hit)}${this.inlineMd(trailing)}`;
  }

  /** Renders a raw comment block (plain or YARD-tagged) as markdown. Constant
   * references resolve relative to `container`, the doc's enclosing namespace. */
  render(raw: string, container = ""): string {
    const cacheKey = `${container}\u0000${raw}`;
    const cached = this.#cache.get(cacheKey);
    if (cached) return cached;

    const intro: string[] = [];
    const params: string[] = [];
    const yields: string[] = [];
    const raises: string[] = [];
    const extras: string[] = [];
    const examples: string[][] = [];
    let returns = "";
    let example: string[] | null = null;
    let continuation: { arr: string[]; quote: boolean } | null = null;

    const typed = (rest: string): string => {
      const r = rest.match(/^(?:\[([^\]]*)\])?\s*(.*)$/);
      return r
        ? `${r[1] ? `(${this.renderType(r[1], container)}) ` : ""}${
          this.inlineMd(r[2] ?? "")
        }`
        : this.inlineMd(rest);
    };

    for (const line of raw.split("\n")) {
      if (example) {
        if (line.startsWith("  ") || line.trim() === "") {
          example.push(line.replace(/^  /, ""));
          continue;
        }
        example = null;
      }

      const tag = line.match(/^@(\w+)\s*(.*)$/);
      if (!tag) {
        if (continuation && line.startsWith("  ")) {
          const text = this.inlineMd(line.trim());
          continuation.arr[continuation.arr.length - 1] += continuation.quote
            ? `\n> ${text}`
            : ` ${text}`;
          continue;
        }
        continuation = null;
        intro.push(this.inlineMd(line));
        continue;
      }

      const [, name, rest] = tag;
      continuation = null;
      switch (name) {
        case "example":
          example = [];
          examples.push(example);
          break;
        case "param": {
          const p = splitParam(rest);
          if (p) {
            params.push(
              `- \`${p.name}\`${
                p.type ? ` (${this.renderType(p.type, container)})` : ""
              }${p.text ? ` — ${this.inlineMd(p.text)}` : ""}`,
            );
            continuation = { arr: params, quote: false };
          }
          break;
        }
        case "return":
          returns = typed(rest);
          break;
        case "yield":
          yields.push(`**Yields** ${typed(rest)}`);
          continuation = { arr: yields, quote: false };
          break;
        case "yieldparam": {
          const p = rest.match(/^(\S+)\s*(?:\[([^\]]*)\])?\s*(.*)$/);
          if (p) {
            yields.push(
              `- \`${p[1]}\`${
                p[2] ? ` (${this.renderType(p[2], container)})` : ""
              }${p[3] ? ` — ${this.inlineMd(p[3])}` : ""}`,
            );
            continuation = { arr: yields, quote: false };
          }
          break;
        }
        case "yieldreturn":
          yields.push(`**Yield returns** ${typed(rest)}`);
          break;
        case "raise":
          raises.push(typed(rest));
          break;
        case "note":
          extras.push(`> **Note:** ${this.inlineMd(rest)}`);
          continuation = { arr: extras, quote: true };
          break;
        case "deprecated":
          extras.push(`> **Deprecated.** ${this.inlineMd(rest)}`);
          continuation = { arr: extras, quote: true };
          break;
        case "see":
          extras.push(this.#seeLink(rest, container));
          break;
        default:
          extras.push(`_@${name}_ ${this.inlineMd(rest)}`);
      }
    }

    const sections = [intro.join("\n").trim()];
    if (params.length) sections.push(`**Parameters**\n${params.join("\n")}`);
    if (returns) sections.push(`**Returns** ${returns}`);
    if (yields.length) sections.push(yields.join("\n"));
    if (raises.length) {
      sections.push(raises.map((r) => `**Raises** ${r}`).join("\n\n"));
    }
    if (extras.length) sections.push(extras.join("\n\n"));
    for (const code of examples) {
      const body = code.join("\n").trim();
      if (body) sections.push("```ruby\n" + body + "\n```");
    }
    const out = sections.filter((s) => s.length > 0).join("\n\n");
    this.#cache.set(cacheKey, out);
    return out;
  }

  clear(): void {
    this.#cache.clear();
  }
}

const NON_TYPE = new Set([
  "nil",
  "void",
  "untyped",
  "Boolean",
  "true",
  "false",
  "self",
]);

/** Text inside the brackets that open `s`, or null when `s` does not start
 * with `[`. Commas inside `<>` `{}` `()` stay inside. */
const readBracket = (s: string): string | null => {
  if (!s.startsWith("[")) return null;
  let depth = 0;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "[") depth++;
    else if (ch === "]") {
      depth--;
      if (depth === 0) return s.slice(1, i);
    }
  }
  return null;
};

/** Top-level comma split. `Array<Hud, Sidebar>` is one arm. */
export const typeArms = (type: string): string[] => {
  const arms: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of type) {
    if (ch === "<" || ch === "{" || ch === "(") depth++;
    else if (ch === ">" || ch === "}" || ch === ")") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      arms.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) arms.push(cur.trim());
  return arms;
};

/** Outer constant paths of a type list. Ducks and non-completing arms drop. */
export const armPaths = (type: string): string[] => {
  const out: string[] = [];
  for (const arm of typeArms(type)) {
    if (arm.startsWith("#") || NON_TYPE.has(arm)) continue;
    const path = arm.match(/^[A-Z]\w*(?:::[A-Z]\w*)*/)?.[0];
    if (path) out.push(path);
  }
  return out;
};

/** `@type [Animation]` or `@type [Animation] hero` from a stripped comment. */
export const parseTypeTag = (
  doc: string,
): { name?: string; type: string } | null => {
  for (const line of doc.split("\n")) {
    if (!line.startsWith("@type")) continue;
    const type = readBracket(line.replace(/^@type\s+/, ""));
    if (type === null) continue;
    const after = line.replace(/^@type\s+/, "").slice(type.length + 2).trim();
    const name = after.match(/^(\S+)/)?.[1];
    return name ? { type, name } : { type };
  }
  return null;
};

const splitParam = (
  rest: string,
): { name: string; type?: string; text: string } | null => {
  if (rest.startsWith("[")) {
    const type = readBracket(rest);
    if (type === null) return null;
    const after = rest.slice(type.length + 2).trim();
    const name = after.match(/^(\S+)/)?.[1];
    if (!name) return null;
    return { name, type, text: after.slice(name.length).trim() };
  }
  const name = rest.match(/^(\S+)/)?.[1];
  if (!name) return null;
  const after = rest.slice(name.length).trim();
  if (!after.startsWith("[")) return { name, text: after };
  const type = readBracket(after);
  if (type === null) return { name, text: after };
  return { name, type, text: after.slice(type.length + 2).trim() };
};

const splitArgs = (inner: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (const ch of inner) {
    if (ch === "(" || ch === "[" || ch === "{" || ch === "<") depth++;
    else if (ch === ")" || ch === "]" || ch === "}" || ch === ">") {
      depth = Math.max(0, depth - 1);
    } else if (ch === "," && depth === 0) {
      parts.push(cur.trim());
      cur = "";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());
  return parts;
};

const sigParams = (inner: string): YardSig["params"] =>
  splitArgs(inner).map((label) => {
    if (label.startsWith("*")) {
      return {
        name: label.replace(/^\*+/, ""),
        label,
        optional: false,
        rest: true,
      };
    }
    const name = label.split(/[\s=:]/)[0] ?? label;
    return { name, label, optional: label.includes("="), rest: false };
  });

/** `draw(x, y = nil)` → name and parameters. Parens are required. */
export const parseSignature = (
  header: string,
): { name: string; params: YardSig["params"] } | null => {
  const m = header.match(/^([A-Za-z_]\w*[?!]?)\s*\((.*)\)\s*$/);
  if (!m) return null;
  return { name: m[1], params: sigParams(m[2]) };
};

const bracketType = (rest: string): string | undefined => {
  const type = readBracket(rest.trim());
  return type === null ? undefined : type;
};

/** Params, return, and overloads from a stripped comment. Indented tags
 * belong to the overload above them. */
export const parseYard = (raw: string): YardTags => {
  const params: YardTags["params"] = [];
  let returns: string | undefined;
  const overloads: YardSig[] = [];
  let current: YardSig | null = null;

  for (const line of raw.split("\n")) {
    if (current && (line.startsWith(" ") || line.trim() === "")) {
      const tag = line.trim().match(/^@(param|return)\b\s*(.*)$/);
      if (!tag) continue;
      if (tag[1] === "return") current.returns = bracketType(tag[2]);
      else {
        const p = splitParam(tag[2]);
        const slot = p && current.params.find((x) => x.name === p.name);
        if (slot && p?.type) slot.type = p.type;
      }
      continue;
    }
    const ov = line.match(/^@overload\s+(\S.*)$/);
    if (ov) {
      const sig = parseSignature(ov[1].trim());
      current = { params: sig?.params ?? [], returns: undefined };
      overloads.push(current);
      continue;
    }
    current = null;
    const tag = line.match(/^@(param|return)\b\s*(.*)$/);
    if (!tag) continue;
    if (tag[1] === "return") returns = bracketType(tag[2]);
    else {
      const p = splitParam(tag[2]);
      if (p) params.push({ name: p.name, ...(p.type ? { type: p.type } : {}) });
    }
  }
  return {
    params,
    ...(returns ? { returns } : {}),
    overloads,
  };
};

/** Tags worth storing. Empty comments stay off the def. */
export const tagsOf = (doc: string | undefined): YardTags | undefined => {
  if (!doc) return undefined;
  const tags = parseYard(doc);
  if (!tags.params.length && !tags.returns && !tags.overloads.length) {
    return undefined;
  }
  return tags;
};
