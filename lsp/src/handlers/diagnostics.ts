import type { Node } from "../ruby.ts";
import type { Param } from "../types.ts";
import { nodeRange } from "../analyze.ts";
import { enclosingMethod, unwrapParens } from "../resolve.ts";
import {
  arrayPrimitivesRule,
  bulkConcatRule,
  mutationDuringIteration,
  recursionRule,
  type SeverityAt,
  tickReachability,
  unusedMapRule,
} from "../perf.ts";
import type { Ctx } from "./ctx.ts";

// Label keys (`anchor_x:`) surface without a colon; hash-rocket symbol keys
// (`:anchor_x =>`) carry a leading one. Quoted keys (`"anchor_x":`) keep their
// quotes on the string node. Strip all three so lookups match param names.
const normKey = (text: string) => {
  let s = text.replace(/^:/, "").replace(/:$/, "");
  const quoted = /^"(.*)"$/.exec(s) ?? /^'(.*)'$/.exec(s);
  if (quoted) s = quoted[1];
  // The source text keeps the backslash of `\"`. The name does not.
  return s.replace(/\\(["'\\])/g, "$1");
};

const hasRocket = (pair: Node): boolean => {
  for (let i = 0; i < pair.childCount; i++) {
    if (pair.child(i)!.text === "=>") return true;
  }
  return false;
};

/** `%s[anchor_x]` and `:"o\\"clock"` are symbol keywords. A quoted label
 * (`"anchor_x":`) is too. A string rocket (`"anchor_x" =>`) is not. */
const delimitedSymbolName = (text: string): string | null => {
  if (text.startsWith(":")) return normKey(text);
  const match = /^%s([^A-Za-z0-9\s])([\s\S]*)$/.exec(text);
  if (!match) return null;
  const open = match[1]!;
  const rest = match[2]!;
  const close = open === "("
    ? ")"
    : open === "["
    ? "]"
    : open === "{"
    ? "}"
    : open === "<"
    ? ">"
    : open;
  if (!rest.endsWith(close) || rest.length <= close.length) return null;
  return rest.slice(0, -close.length);
};

const keywordName = (pair: Node): string | undefined => {
  const key = pair.childForFieldName("key");
  if (!key) return undefined;
  // Keep the quotes so `"anchor_y" =>` does not satisfy `anchor_y:`.
  if (key.type === "string" && hasRocket(pair)) return key.text;
  if (key.type === "delimited_symbol") {
    const named = delimitedSymbolName(key.text);
    if (named !== null) return named;
  }
  return normKey(key.text);
};

/** Symbol and label keys count toward a shape. A string rocket does not. */
const shapeKey = (pair: Node): string | null => {
  const key = pair.childForFieldName("key");
  if (!key || (key.type === "string" && hasRocket(pair))) return null;
  if (key.type === "delimited_symbol") {
    const named = delimitedSymbolName(key.text);
    if (named !== null) return named;
  }
  return normKey(key.text);
};

/** `::Geometry` is the engine module. `Foo::Geometry` is not. */
const engineReceiverName = (receiver: Node | null): string | null => {
  if (!receiver) return null;
  const bare = unwrapParens(receiver) ?? receiver;
  if (bare.type === "constant") return bare.text;
  if (bare.type === "scope_resolution" && bare.text.startsWith("::")) {
    const name = bare.text.replace(/^::+/, "");
    if (/^[A-Z]\w*$/.test(name)) return name;
  }
  return null;
};

/** A literal `**{ ... }` has known keys. An identifier `**opts` does not. */
const literalSplatHash = (node: Node): Node | null => {
  const inner = unwrapParens(node.namedChild(0));
  if (inner?.type !== "hash") return null;
  for (let i = 0; i < inner.namedChildCount; i++) {
    if (inner.namedChild(i)!.type !== "pair") return null;
  }
  return inner;
};

export const diagnostics = (ctx: Ctx, uri: string): unknown[] => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return [];
  const out: unknown[] = [];
  const severityAt: SeverityAt = tickReachability(ctx.ws);

  const visit = (node: Node) => {
    if (node.type === "ERROR" || node.isMissing) {
      out.push({
        range: nodeRange(node),
        severity: 1,
        source: "drenv",
        message: node.isMissing
          ? `syntax error: missing ${node.type}`
          : "syntax error",
      });
    }

    // Method validity — only asserted for receivers whose complete surface
    // we own (engine modules). `Array` etc. have core class methods beyond
    // the documented variants, so they get completions but never warnings.
    if (node.type === "call") {
      const receiver = node.childForFieldName("receiver");
      const method = node.childForFieldName("method");
      const engineName = engineReceiverName(receiver);
      const known = engineName !== null &&
        ctx.engine.validityReceivers.has(engineName) &&
        ctx.engine.api.get(engineName);
      if (known && method && !known.some((e) => e.label === method.text)) {
        out.push({
          range: nodeRange(method),
          severity: 2,
          source: "drenv",
          message:
            `\`${method.text}\` is not a method on ${engineName} (DragonRuby ${ctx.engine.label})`,
        });
      } else if (known && method) {
        const matches = known.filter((e) => e.label === method.text);
        // Same name can be an instance wrapper and a later eigenclass def.
        // `Geometry.angle_to(...)` runs the class method.
        const entry = matches.find((e) => e.singleton) ?? matches[0];
        const argsNode = node.childForFieldName("arguments");
        // Paren-less `Geometry.dot` and `Geometry.dot { }` have no argument
        // list. A block is not a positional. `*xs` is not one positional
        // either; `**opts` stays a keyword forwarder and is not counted.
        if (entry?.params) {
          const all: Node[] = [];
          let hashSplat = false;
          for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
            const child = argsNode!.namedChild(i)!;
            if (child.type === "block_argument") continue;
            if (child.type === "splat_argument") continue;
            // `**opts` forwards unknown keywords: it is neither positional nor
            // a checkable kwarg, so it suppresses both counts below.
            if (child.type === "hash_splat_argument") {
              const hash = literalSplatHash(child);
              if (hash) {
                for (let j = 0; j < hash.namedChildCount; j++) {
                  all.push(hash.namedChild(j)!);
                }
              } else hashSplat = true;
              continue;
            }
            all.push(child);
          }
          const anchor = argsNode ?? method;

          const keywords = entry.params.filter((p) =>
            p.kind === "keyword" || p.kind === "keyword_optional"
          );
          const positionalParams = entry.params.filter((p) =>
            p.kind === "required" || p.kind === "optional" || p.kind === "rest"
          );

          // A hash-literal must carry the geometric attrs the engine's own
          // body reads off the parameter. An identifier argument is resolved
          // through ONE hop to its same-method literal hash (unreassigned,
          // unmutated — resolver-gated) and checked exactly as if inline; any
          // other receiver-typing source stays out of diagnostics (principle 2).
          const callerMethod = enclosingMethod(node);
          const shapeCheck = (arg: Node, param: Param, where: string) => {
            if (!param.shape) return;
            let hash = arg;
            if (arg.type === "identifier") {
              const lit = callerMethod
                ? ctx.resolver.sameMethodLiteral(callerMethod, arg.text)
                : null;
              if (!lit) return;
              hash = lit;
            }
            // `({ y: 1 })` is the same hash the unparenthesized call checks.
            while (hash.type === "parenthesized_statements") {
              const inner = hash.namedChild(0);
              if (!inner) break;
              hash = inner;
            }
            if (hash.type !== "hash") return;
            const keys = new Set<string>();
            let splat = false;
            for (let j = 0; j < hash.namedChildCount; j++) {
              const pair = hash.namedChild(j)!;
              if (pair.type !== "pair") {
                splat = true;
                break;
              }
              const name = shapeKey(pair);
              if (name) keys.add(name);
            }
            if (splat) return;
            const missing = param.shape.filter((attr) => !keys.has(attr));
            if (missing.length > 0) {
              out.push({
                range: nodeRange(arg),
                severity: 2,
                source: "drenv",
                message: `${where} (\`${param.name}\`) is missing ` +
                  missing.map((m) => `\`.${m}\``).join(", ") +
                  ` — ${engineName}.${method.text} reads ` +
                  param.shape.map((s) => `${param.name}.${s}`).join(", "),
              });
            }
          };

          const arityError = (count: number) => {
            const required = positionalParams.filter((p) =>
              p.kind === "required"
            ).length;
            const hasRest = positionalParams.some((p) => p.kind === "rest");
            const max = hasRest ? Infinity : positionalParams.length;
            if (count >= required && count <= max) return;
            const expected = hasRest
              ? `at least ${required}`
              : required === positionalParams.length
              ? `${required}`
              : `${required}..${positionalParams.length}`;
            out.push({
              range: nodeRange(anchor),
              severity: 2,
              source: "drenv",
              message: `${engineName}.${method.text} expects ${expected} ` +
                `positional argument(s) — \`${entry.signature}\` — got ${count}`,
            });
          };

          if (keywords.length > 0) {
            // Bare pairs are kwargs: validate names, required presence, and
            // hash-literal values against the parameter's derived shape.
            const pairs = all.filter((c) => c.type === "pair");
            const positionalArgs = all.filter((c) => c.type !== "pair");
            const given = new Set<string>();

            for (const pair of pairs) {
              const key = keywordName(pair);
              if (!key) continue;
              given.add(key);
              const param = keywords.find((k) => k.name === key);
              if (!param) {
                out.push({
                  range: nodeRange(pair),
                  severity: 2,
                  source: "drenv",
                  message: `\`${key}:\` is not a keyword of ` +
                    `${engineName}.${method.text} — accepted: ` +
                    keywords.map((k) => `${k.name}:`).join(", "),
                });
              } else {
                const value = pair.childForFieldName("value");
                if (value) shapeCheck(value, param, `keyword \`${key}:\``);
              }
            }

            const missingRequired = hashSplat
              ? []
              : keywords.filter((k) =>
                k.kind === "keyword" && !given.has(k.name)
              );
            if (missingRequired.length > 0) {
              out.push({
                range: nodeRange(anchor),
                severity: 2,
                source: "drenv",
                message: `${engineName}.${method.text} is missing ` +
                  `required keyword(s) ` +
                  missingRequired.map((k) => `\`${k.name}:\``).join(", ") +
                  ` — \`${entry.signature}\``,
              });
            }

            arityError(positionalArgs.length);
            // Keywords do not turn a positional hash into something else.
            // The body still reads `rect.x` off argument 1.
            const nonRest = positionalParams.filter((p) => p.kind !== "rest");
            for (
              let i = 0;
              i < positionalArgs.length && i < nonRest.length;
              i++
            ) {
              shapeCheck(positionalArgs[i], nonRest[i], `argument ${i + 1}`);
            }
          } else {
            // Contiguous trailing pairs collapse into one options hash.
            const children = [...all];
            while (
              children.length > 1 &&
              children[children.length - 1].type === "pair" &&
              children[children.length - 2].type === "pair"
            ) {
              children.pop();
            }
            const nonRest = positionalParams.filter((p) => p.kind !== "rest");
            for (let i = 0; i < children.length && i < nonRest.length; i++) {
              shapeCheck(children[i], nonRest[i], `argument ${i + 1}`);
            }
            arityError(children.length);
          }
        }
      }
    }

    mutationDuringIteration(node, out);
    arrayPrimitivesRule(node, out, severityAt);
    bulkConcatRule(node, out, severityAt);
    recursionRule(node, out, severityAt);
    unusedMapRule(node, out, severityAt);

    for (let i = 0; i < node.namedChildCount; i++) visit(node.namedChild(i)!);
  };
  visit(tree.rootNode);
  return out;
};
