import type { ConstResolver, Def, YardSig, YardTags } from "./types.ts";

const CONST_PATH = /^(?:::)?[A-Z]\w*(::[A-Z]\w*)*$/;

const constLink = (path: string, hit: Def): string =>
  `[\`${path}\`](${hit.uri}#L${hit.range.start.line + 1})`;

export class YardRenderer {
  #resolver: ConstResolver;
  #cache = new Map<string, string>();
  /** namespaceIndex map → epoch. A new map means Workspace.generation moved. */
  #epochs = new WeakMap<object, number>();
  #nextEpoch = 1;

  constructor(resolver: ConstResolver) {
    this.#resolver = resolver;
  }

  /** Cache generation. A resolver that exposes `generation` wins. The real
   * resolver rebuilds `namespaceIndex` whenever `Workspace.generation` moves,
   * so that map's identity is the generation. */
  #indexGeneration(): number {
    const resolver = this.#resolver as ConstResolver & {
      generation?: number;
      namespaceIndex?: () => object;
    };
    if (typeof resolver.generation === "number") return resolver.generation;
    if (typeof resolver.namespaceIndex !== "function") return 0;
    const map = resolver.namespaceIndex();
    let epoch = this.#epochs.get(map);
    if (epoch === undefined) {
      epoch = this.#nextEpoch++;
      this.#epochs.set(map, epoch);
    }
    return epoch;
  }

  /** RDoc inline markup → markdown: `+foo+` and `<tt>` to backticks, `<b>`
   * and `<i>` to emphasis. Any other `<` that would start an HTML tag is
   * escaped, or a client drops `<String>` from `Array<String>`. Code spans and
   * indented code stay as written. */
  inlineMd(s: string): string {
    const code = s.replace(/\+([^\s+][^+]*?)\+/g, "`$1`")
      .replace(/<(tt|code)>([^`]*?)<\/\1>/g, "`$2`");
    if (/^(?: {4}|\t)/.test(code)) return code;
    // Odd pieces are the code spans.
    return code.split(/(`[^`]*`)/).map((piece, i) =>
      i % 2 ? piece : piece
        .replace(/<(b|strong)>([^<]*)<\/\1>/g, "**$2**")
        .replace(/<(i|em)>([^<]*)<\/\1>/g, "*$2*")
        .replace(/<(?=[A-Za-z/!])(?!https?:|mailto:)/g, "\\<")
    ).join("");
  }

  /** Renders a YARD type list (`[Animation, nil]`), linking each alternative
   * that resolves to a workspace class or module. */
  renderType(type: string, container: string): string {
    return splitTop(type).map((part) => {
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
    const cacheKey = `${this.#indexGeneration()}\u0000${container}\u0000${raw}`;
    const cached = this.#cache.get(cacheKey);
    if (cached) return cached;
    raw = joinTypeLines(raw);

    const intro: string[] = [];
    const params: string[] = [];
    const yields: string[] = [];
    const options: string[] = [];
    let fenced = false;
    const raises: string[] = [];
    const extras: string[] = [];
    const examples: string[][] = [];
    const overloads: { signature: string; body: string[] }[] = [];
    let overload: string[] | null = null;
    let returns = "";
    let example: string[] | null = null;
    let continuation: { arr: string[]; quote: boolean } | null = null;

    const typed = (rest: string): string => {
      // `[^\]]*` stops at the first `]`, so `Array<[String, Integer]>` loses
      // the rest of the type. Walk nested brackets instead.
      const trimmed = rest.trim();
      const inner = readBracket(trimmed);
      if (inner === null) return this.inlineMd(rest);
      const type = normType(inner);
      const after = trimmed.slice(inner.length + 2);
      return `${type ? `(${this.renderType(type, container)}) ` : ""}${
        this.inlineMd(after.trim())
      }`;
    };

    for (const line of raw.split("\n")) {
      if (example) {
        if (line.startsWith("  ") || line.trim() === "") {
          example.push(line.replace(/^  /, ""));
          continue;
        }
        example = null;
      }
      // Same extent as `parseYard`: indented lines belong to the overload.
      if (overload) {
        if (line.startsWith(" ") || line.trim() === "") {
          overload.push(line);
          continue;
        }
        overload = null;
      }

      // A code fence in the comment is shown as written.
      const fence = /^\s*```/.test(line);
      if (fence || fenced) {
        if (fence) fenced = !fenced;
        continuation = null;
        intro.push(line);
        continue;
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
          const p = splitParam(rest);
          if (p) {
            yields.push(
              `- \`${p.name}\`${
                p.type ? ` (${this.renderType(p.type, container)})` : ""
              }${p.text ? ` — ${this.inlineMd(p.text)}` : ""}`,
            );
            continuation = { arr: yields, quote: false };
          }
          break;
        }
        case "yieldreturn":
          // Its own paragraph, or it runs into a `@yieldparam` item above.
          yields.push(`\n**Yield returns** ${typed(rest)}`);
          break;
        case "option": {
          // `@option opts [String] :name (default) text`
          const [, hash, after = ""] = rest.match(/^(\S+)\s*(.*)$/) ?? [];
          const type = readBracket(after);
          const tail = type === null ? after : after.slice(type.length + 2);
          const [, key, text = ""] = tail.trim().match(/^(\S+)\s*(.*)$/) ?? [];
          if (!key) {
            extras.push(`_@option_ ${this.inlineMd(rest)}`);
            break;
          }
          options.push(
            `- \`${hash}[${key}]\`${
              type === null
                ? ""
                : ` (${this.renderType(normType(type), container)})`
            }${text ? ` — ${this.inlineMd(text)}` : ""}`,
          );
          continuation = { arr: options, quote: false };
          break;
        }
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
        case "overload":
          overload = [];
          overloads.push({ signature: rest.trim(), body: overload });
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
    if (options.length) sections.push(`**Options**\n${options.join("\n")}`);
    if (returns) sections.push(`**Returns** ${returns}`);
    for (const { signature, body } of overloads) {
      const title = signature ? ` \`${signature}\`` : "";
      const own = this.render(dedent(body), container);
      sections.push(`**Overload**${title}${own ? `\n\n${own}` : ""}`);
    }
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

const normType = (type: string): string =>
  type
    .replace(/\s+/g, " ")
    .trim()
    .replace(/([<{\[(]) /g, "$1")
    .replace(/ ([>}\])])/g, "$1");

/** Strips the indent every non-blank line shares. */
const dedent = (lines: string[]): string => {
  const indents = lines.filter((l) => l.trim() !== "")
    .map((l) => l.length - l.trimStart().length);
  const cut = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(cut)).join("\n");
};

const bareParam = (name: string): string => name.replace(/^[&*]+/, "") || name;

const bracketDepth = (s: string): number => {
  let depth = 0;
  for (const ch of s) {
    if (ch === "[") depth++;
    else if (ch === "]") depth--;
  }
  return depth;
};

/** A newline inside `[...]` stays part of the type. A blank line does not. */
const joinTypeLines = (raw: string): string => {
  const lines = raw.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i];
    if (/^@(?:param|return|type)\b/.test(line.trim())) {
      while (bracketDepth(line) > 0 && i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next.trim() === "" || next.trim().startsWith("@")) break;
        i++;
        line += ` ${next.trim()}`;
      }
    }
    out.push(line);
  }
  return out.join("\n");
};

const bracketType = (rest: string): string | undefined => {
  const type = readBracket(rest.trim());
  if (type === null) return undefined;
  return normType(type) || undefined;
};

/** Commas inside `<>` `{}` `()` `[]` stay in the piece. `=>` is not a closer. */
const splitTop = (s: string): string[] => {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if ("<{([".includes(ch)) depth++;
    else if (")}]".includes(ch) || (ch === ">" && s[i - 1] !== "=")) {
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

export const typeArms = (type: string): string[] => splitTop(type);

/** Outer constant paths of a type list. Ducks and non-completing arms drop. */
export const armPaths = (type: string): string[] => {
  const out: string[] = [];
  for (const arm of typeArms(type)) {
    if (arm.startsWith("#") || NON_TYPE.has(arm)) continue;
    // A leading `::` is absolute. `::Widget` must not be read as `Game::Widget`.
    const path = arm.match(/^(?:::)?[A-Z]\w*(?:::[A-Z]\w*)*/)?.[0];
    if (path) out.push(path);
  }
  return out;
};

export const parseTypeTag = (
  doc: string,
): { name?: string; type: string } | null => {
  for (const line of joinTypeLines(doc).split("\n")) {
    const rest = line.replace(/^@type\s+/, "");
    if (rest === line) continue;
    const type = readBracket(rest);
    if (type === null) continue;
    const norm = normType(type);
    if (!norm) continue;
    const name = rest.slice(type.length + 2).trim().match(/^(\S+)/)?.[1];
    return name ? { type: norm, name } : { type: norm };
  }
  return null;
};

export const splitParam = (
  rest: string,
): { name: string; type?: string; text: string } | null => {
  if (rest.startsWith("[")) {
    const type = readBracket(rest);
    if (type === null) return null;
    const after = rest.slice(type.length + 2).trim();
    const name = after.match(/^(\S+)/)?.[1];
    if (!name) return null;
    return {
      name,
      type: normType(type),
      text: after.slice(name.length).trim(),
    };
  }
  const name = rest.match(/^(\S+)/)?.[1];
  if (!name) return null;
  const after = rest.slice(name.length).trim();
  if (!after.startsWith("[")) return { name, text: after };
  const type = readBracket(after);
  if (type === null) return { name, text: after };
  return {
    name,
    type: normType(type),
    text: after.slice(type.length + 2).trim(),
  };
};

const sigParams = (inner: string): YardSig["params"] =>
  splitTop(inner).map((label) => {
    if (label.startsWith("*")) {
      return {
        name: label.replace(/^\*+/, ""),
        label,
        optional: false,
        rest: true,
      };
    }
    const name = label.split(/[\s=:]/)[0] ?? label;
    // `color: "red"` is a keyword with a default. `color:` is still required.
    // `y = nil` already has `=`. `&block` is not rest and not optional.
    const colon = label.indexOf(":");
    const keywordDefault = colon >= 0 && label.slice(colon + 1).trim() !== "";
    return {
      name,
      label,
      optional: label.includes("=") || keywordDefault,
      rest: false,
    };
  });

export const parseSignature = (
  header: string,
): { name: string; params: YardSig["params"] } | null => {
  const m = header.match(/^([A-Za-z_]\w*[?!]?)\s*\((.*)\)\s*$/);
  if (!m) return null;
  return { name: m[1], params: sigParams(m[2]) };
};

// An indented tag belongs to the overload above it, not the method.
const parseYard = (raw: string): YardTags => {
  const params: YardTags["params"] = [];
  let returns: string | undefined;
  const overloads: YardSig[] = [];
  let current: YardSig | null = null;

  for (const line of joinTypeLines(raw).split("\n")) {
    if (current && (line.startsWith(" ") || line.trim() === "")) {
      const tag = line.trim().match(/^@(param|return)\b\s*(.*)$/);
      if (!tag) continue;
      if (tag[1] === "return") {
        current.returns = bracketType(tag[2]);
      } else {
        const p = splitParam(tag[2]);
        const slot = p &&
          current.params.find((x) => bareParam(x.name) === bareParam(p.name));
        if (slot && p?.type) slot.type = p.type;
      }
      continue;
    }
    const ov = line.match(/^@overload\s+(\S.*)$/);
    if (ov) {
      const sig = parseSignature(ov[1].trim());
      current = { params: sig?.params ?? [] };
      overloads.push(current);
      continue;
    }
    current = null;
    const tag = line.match(/^@(param|return)\b\s*(.*)$/);
    if (!tag) continue;
    if (tag[1] === "return") returns = bracketType(tag[2]);
    else {
      const p = splitParam(tag[2]);
      if (p) {
        params.push({
          name: bareParam(p.name),
          ...(p.type ? { type: p.type } : {}),
        });
      }
    }
  }
  return {
    params,
    ...(returns ? { returns } : {}),
    overloads,
  };
};

export const tagsOf = (doc: string | undefined): YardTags | undefined => {
  if (!doc) return undefined;
  const tags = parseYard(doc);
  if (!tags.params.length && !tags.returns && !tags.overloads.length) {
    return undefined;
  }
  return tags;
};
