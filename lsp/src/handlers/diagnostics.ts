import type { Node, Tree } from "../ruby.ts";
import type { Param, Pos } from "../types.ts";
import { nodeRange } from "../analyze.ts";
import { walk } from "../walk.ts";
import { MODULE_ANSWERS, NATIVE_MODULE_METHODS } from "../engine/core.ts";
import { enclosingMethod } from "../resolve.ts";
import {
  arrayPrimitivesRule,
  bulkConcatRule,
  enclosingDefName,
  mutationDuringIteration,
  recursionRule,
  type SeverityAt,
  tickGraph,
  unusedMapRule,
} from "../perf.ts";
import type { Ctx } from "./ctx.ts";
import {
  definedInWorkspace,
  dotEndsLine,
  engineConstant,
} from "./engine-receiver.ts";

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

const hasInterpolation = (node: Node): boolean => {
  for (let i = 0; i < node.namedChildCount; i++) {
    const child = node.namedChild(i)!;
    if (child.type === "interpolation" || hasInterpolation(child)) return true;
  }
  return false;
};

/** A static keyword name, a key whose text is computed, or a rocket that is
 * not a symbol (`anchor_x =>`, `"anchor_x" =>`). */
type KeywordRead =
  | { kind: "name"; name: string }
  | { kind: "dynamic" }
  | { kind: "reject"; name: string };

const keywordRead = (pair: Node): KeywordRead | null => {
  const key = pair.childForFieldName("key");
  if (!key) return null;
  // `:"anch#{n}"` might be `anchor_x`. The source text is not the name, and
  // the call is not missing the keyword just because we cannot see it.
  if (hasInterpolation(key)) return { kind: "dynamic" };
  // Keep the quotes so `"anchor_y" =>` does not satisfy `anchor_y:`.
  if (key.type === "string" && hasRocket(pair)) {
    return { kind: "reject", name: key.text };
  }
  if (key.type === "delimited_symbol") {
    const named = delimitedSymbolName(key.text);
    if (named !== null) return { kind: "name", name: named };
  }
  // `:anchor_x =>` is a symbol. `anchor_x =>` is a variable.
  if (
    hasRocket(pair) && key.type !== "simple_symbol" &&
    key.type !== "delimited_symbol"
  ) {
    return { kind: "reject", name: key.text };
  }
  return { kind: "name", name: normKey(key.text) };
};

/** Symbol and label keys count toward a shape. A string rocket, a variable
 * rocket, and an interpolated key do not. */
const shapeKey = (pair: Node): string | null => {
  const key = pair.childForFieldName("key");
  if (!key || hasInterpolation(key)) return null;
  if (key.type === "string" && hasRocket(pair)) return null;
  if (key.type === "delimited_symbol") {
    const named = delimitedSymbolName(key.text);
    if (named !== null) return named;
  }
  if (
    hasRocket(pair) && key.type !== "simple_symbol" &&
    key.type !== "delimited_symbol"
  ) {
    return null;
  }
  return normKey(key.text);
};

/** Value of a splatted expression. `((1; nil))` is nil. Empty `()` is nil
 * and comes back as null. A chain of parentheses keeps the last statement. */
const splatValue = (node: Node | null | undefined): Node | null => {
  let cur = node ?? null;
  while (cur?.type === "parenthesized_statements") {
    let last: Node | null = null;
    for (let i = cur.namedChildCount - 1; i >= 0; i--) {
      const child = cur.namedChild(i);
      if (child && child.type !== "comment") {
        last = child;
        break;
      }
    }
    // `()` and `(# comment)` have no statement. Their value is nil.
    if (!last) return null;
    cur = last;
  }
  // `(;)` is an empty statement. Its value is nil.
  if (cur?.type === "empty_statement") return null;
  return cur;
};

/** A literal `**{ ... }` has known keys. An identifier `**opts` does not. */
const literalSplatHash = (node: Node): Node | null => {
  const inner = splatValue(node.namedChild(0));
  if (inner?.type !== "hash") return null;
  for (let i = 0; i < inner.namedChildCount; i++) {
    if (inner.namedChild(i)!.type !== "pair") return null;
  }
  return inner;
};

/** `*xs` and `...`: any number of arguments. */
const isSplat = (node: Node): boolean =>
  node.type === "splat_argument" || node.type === "forward_argument";

/** The opening brackets each closer ends. `%w(` and `#{` end with theirs. */
const OPENERS = new Map([[")", "("], ["]", "["], ["}", "{"]]);

/** The bracket never closed, for each closer the parser had to assume among
 * `node`'s own tokens. The tokens are anonymous: the walk below, over named
 * children, does not reach them. */
const unclosedBrackets = (node: Node, out: unknown[]) => {
  if (!node.hasError) return;
  for (let i = 0; i < node.childCount; i++) {
    const closer = node.child(i)!;
    if (closer.isNamed || !closer.isMissing) continue;
    const opener = OPENERS.get(closer.type);
    if (!opener) continue;
    let open = closer;
    for (let j = i - 1; j >= 0; j--) {
      const child = node.child(j)!;
      if (!child.isNamed && child.type.endsWith(opener)) {
        open = child;
        break;
      }
    }
    out.push({
      range: nodeRange(open),
      severity: 1,
      source: "drenv",
      message: `syntax error: missing \`${closer.type}\``,
    });
  }
};

/** What one tree says by itself. The rest of the workspace, and where the
 * cursor is, decide later whether and how it is said. */
type Found = {
  diagnostic: Record<string, unknown>;
  /** Said only while the receiver is the engine's module and the project does
   * not define this method on it. */
  engineMethod?: { module: string; name: string; scope: string | null };
  /** Held back while the name ending here is still being typed. */
  typedName?: Pos;
  /** What is said about a call's arguments, held back while they are still
   * being written. */
  call?: { start: Pos; named: Pos; end: Pos; closed: boolean };
  /** A perf hint: its severity depends on whether this method runs. */
  runsIn?: { method: string | undefined };
};

const before = (a: Pos, b: Pos): boolean =>
  a.line < b.line || (a.line === b.line && a.character < b.character);

/** The cursor is writing this call's arguments: it is past the name and not
 * past the closing paren, or, with none, still on the call's last line. */
const writing = (
  { named, end, closed }: NonNullable<Found["call"]>,
  cursor: Pos,
): boolean =>
  !before(cursor, named) &&
  (closed ? before(cursor, end) : cursor.line <= end.line);

const ENGINE_MODULES = new Set(["Geometry", "Easing"]);

const moduleName = (node: Node | null): string | null => {
  const name = node?.text.replace(/^::/, "");
  return name && ENGINE_MODULES.has(name) ? name : null;
};

const addedByTree = new WeakMap<Tree, Set<string>>();

/** `Module.name` for what a file adds to an engine module in the forms the def
 * index does not hold: `def Geometry.x`, `class << Geometry` and aliases. */
const addedTo = (tree: Tree): Set<string> => {
  const cached = addedByTree.get(tree);
  if (cached) return cached;
  const added = new Set<string>();
  // `opened` is the engine module whose body this is. `nested` is set inside a
  // namespace, where `module Geometry` is another module.
  const stack = [{
    node: tree.rootNode,
    opened: null as string | null,
    nested: false,
  }];
  while (stack.length > 0) {
    let { node, opened, nested } = stack.pop()!;
    const add = (module: string | null, name: Node | null | undefined) => {
      if (module && name) added.add(`${module}.${name.text.replace(/^:/, "")}`);
    };
    if (node.type === "module" || node.type === "class") {
      const name = node.childForFieldName("name");
      opened = !nested || name?.text.startsWith("::") ? moduleName(name) : null;
      nested = true;
    } else if (node.type === "singleton_class") {
      const value = node.childForFieldName("value");
      if (value?.type !== "self") opened = moduleName(value);
    } else if (node.type === "singleton_method") {
      const object = node.childForFieldName("object");
      add(moduleName(object), node.childForFieldName("name"));
      continue;
    } else if (node.type === "method") {
      add(opened, node.childForFieldName("name"));
      continue;
    } else if (node.type === "alias") {
      add(opened, node.childForFieldName("name"));
    } else if (
      node.type === "call" &&
      node.childForFieldName("method")?.text === "alias_method"
    ) {
      const receiver = node.childForFieldName("receiver");
      const module = !receiver || receiver.type === "self"
        ? opened
        : moduleName(
          receiver.childForFieldName("method")?.text === "singleton_class"
            ? receiver.childForFieldName("receiver")
            : receiver,
        );
      add(module, node.childForFieldName("arguments")?.namedChild(0));
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      stack.push({ node: node.namedChild(i)!, opened, nested });
    }
  }
  addedByTree.set(tree, added);
  return added;
};

/** The call is the project's business: its own `Game::Geometry` is what the
 * name means there, or it defines the method on the engine's module. `scope` is
 * the namespace the call is written in, null for `::Geometry`. */
const projects = (
  ctx: Ctx,
  { module, name, scope }: NonNullable<Found["engineMethod"]>,
): boolean => {
  const path = scope ? scope.split("::") : [];
  const own = (ctx.ws.defs.get(module) ?? []).some((d) =>
    (d.kind === "module" || d.kind === "class") && d.container &&
    path.slice(0, d.container.split("::").length).join("::") === d.container
  );
  if (own || definedInWorkspace(ctx, module, name)) return true;
  for (const uri of ctx.ws.fileUris()) {
    // Most files never name the module, so most are not walked.
    if (!ctx.ws.fileText(uri)?.includes(module)) continue;
    const tree = ctx.ws.fileTree(uri);
    if (tree && addedTo(tree).has(`${module}.${name}`)) return true;
  }
  return false;
};

// A file's own findings change only when it is parsed again.
const foundByTree = new WeakMap<Tree, { ctx: Ctx; found: Found[] }>();

/** `hints: false` leaves the perf findings out: their severity takes a walk of
 * the whole workspace, which the other findings need not wait for. */
export const diagnostics = (
  ctx: Ctx,
  uri: string,
  { hints = true } = {},
): unknown[] => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return [];
  if (ctx.ws.parseError(uri) !== undefined) {
    // The tree is blank (see Workspace.indexFile); nothing else to check.
    return [{
      // The first line: an empty range is not drawn.
      range: {
        start: { line: 0, character: 0 },
        end: { line: 1, character: 0 },
      },
      severity: 1,
      source: "drenv",
      message:
        "the Ruby parser cannot read this file (an over-long heredoc name, or " +
        "an error it takes too long to recover from?); " +
        "it has no definitions, hover or completion until it parses",
    }];
  }
  const out: unknown[] = [];

  // Half-typed code is blanked or closed in the tree so the rest of the file
  // still parses. The error is that text, not everything it swallowed.
  for (const repair of ctx.ws.fileRepairs(uri)) {
    out.push({
      range: { start: repair.start, end: repair.end },
      severity: 1,
      source: "drenv",
      message: repair.kind === "insert"
        ? `syntax error: missing ${
          [...new Set(repair.token.split(" "))].map((t) => `\`${t}\``)
            .join(" and ")
        }`
        : /^(?:\.|&\.|::)$/.test(repair.token)
        ? `syntax error: expected a name after \`${repair.token}\``
        : "syntax error",
    });
  }

  let cached = foundByTree.get(tree);
  if (cached?.ctx !== ctx) {
    cached = { ctx, found: findIn(ctx, tree) };
    foundByTree.set(tree, cached);
  }

  // `Geometry.d` on the way to `distance` is not an unknown method yet. The
  // next edit elsewhere, or a save, ends the name.
  const typing = ctx.ws.typing?.uri === uri ? ctx.ws.typing.pos : null;
  const severity = hints ? tickGraph(ctx.ws) : null;
  const repairs = ctx.ws.fileRepairs(uri);
  for (const found of cached.found) {
    const { diagnostic, engineMethod, typedName, call, runsIn } = found;
    // A call the repair closed or cut is reported as a syntax error.
    if (
      call &&
      ((typing && writing(call, typing)) ||
        repairs.some((r) =>
          !before(call.end, r.start) && !before(r.end, call.start)
        ))
    ) continue;
    if (engineMethod && projects(ctx, engineMethod)) continue;
    if (
      typedName && typedName.line === typing?.line &&
      typedName.character === typing.character
    ) continue;
    if (!runsIn) out.push(diagnostic);
    else if (severity) {
      out.push({ ...diagnostic, severity: severity(runsIn.method) });
    }
  }
  return out;
};

const findIn = (ctx: Ctx, tree: Tree): Found[] => {
  const out: Record<string, unknown>[] = [];
  const conditions = new Map<unknown, Omit<Found, "diagnostic">>();
  /** Puts a condition on everything pushed since `from`. */
  const onlyIf = (from: number, condition: Omit<Found, "diagnostic">) => {
    for (const diagnostic of out.slice(from)) {
      conditions.set(diagnostic, {
        ...conditions.get(diagnostic),
        ...condition,
      });
    }
  };
  // The perf rules ask for a severity as they fire. Note whose it is.
  let asked: { method: string | undefined } | undefined;
  const severityAt: SeverityAt = (node) => {
    asked = { method: enclosingDefName(node) };
    return 3;
  };
  const perf = (rule: typeof recursionRule, node: Node) => {
    const from = out.length;
    asked = undefined;
    rule(node, out, severityAt);
    if (asked) onlyIf(from, { runsIn: asked });
  };

  const check = (node: Node) => {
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
    unclosedBrackets(node, out);
    const before = out.length;

    // Method validity — only asserted for receivers whose complete surface
    // we own (engine modules). `Array` etc. have core class methods beyond
    // the documented variants, so they get completions but never warnings.
    if (node.type === "call") {
      const receiver = node.childForFieldName("receiver");
      const method = node.childForFieldName("method");
      const engineName = engineConstant(receiver);
      // A method the project defines on the engine module is the project's:
      // not unknown, and not checked against the engine's signature. A name
      // on the line after a line-ending dot is likely the next statement
      // (`Geometry.` typed above `Geometry.x`), not this receiver's method.
      const known = engineName !== null &&
        ctx.engine.validityReceivers.has(engineName) &&
        !dotEndsLine(node) &&
        ctx.engine.api.get(engineName);
      const from = out.length;
      if (known && method && !known.some((e) => e.label === method.text)) {
        // `Geometry.constants`, `Geometry.respond_to?(:x)`: mruby's own.
        if (
          !MODULE_ANSWERS.has(method.text) &&
          !NATIVE_MODULE_METHODS.get(engineName)?.has(method.text)
        ) {
          out.push({
            range: nodeRange(method),
            severity: 2,
            source: "drenv",
            message:
              `\`${method.text}\` is not a method on ${engineName} (DragonRuby ${ctx.engine.label})`,
          });
          onlyIf(from, { typedName: nodeRange(method).end });
        }
      } else if (known && method) {
        const matches = known.filter((e) => e.label === method.text);
        // Same name can be an instance wrapper and a later eigenclass def.
        // `Geometry.angle_to(...)` runs the class method.
        const entry = matches.find((e) => e.singleton) ?? matches[0];
        const argsNode = node.childForFieldName("arguments");
        // Paren-less `Geometry.dot` and `Geometry.dot { }` have no argument
        // list. A block is not a positional. `*xs` and `...` are any number
        // of positionals; `**opts` is one where no keyword takes it.
        if (entry?.params && !argsNode?.hasError) {
          const all: Node[] = [];
          let hashSplat = false;
          // The call passes at least the arguments counted, perhaps more.
          let open = false;
          for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
            const child = argsNode!.namedChild(i)!;
            if (child.type === "block_argument") continue;
            // Keep the splat in the list so a hash after `*xs` is not treated
            // as argument 1.
            if (isSplat(child)) {
              open = true;
              all.push(child);
              continue;
            }
            // `**opts` forwards unknown keywords: it is neither positional nor
            // a checkable kwarg, so it suppresses both counts below.
            if (child.type === "hash_splat_argument") {
              // `**nil` supplies no keywords, same as `**{}`. An identifier
              // `**opts` still forwards unknown keywords.
              const splatted = splatValue(child.namedChild(0));
              // `**nil`, `**(())`, and `**((1; nil))` supply no keywords.
              if (!splatted || splatted.type === "nil") continue;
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
          // `**rest` takes any keyword and no positional.
          const anyKeyword = entry.params.some((p) => p.label.startsWith("**"));
          const positionalParams = entry.params.filter((p) =>
            p.kind === "required" || p.kind === "optional" ||
            (p.kind === "rest" && !p.label.startsWith("**"))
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

          // Leading parameters bind from the left. A required parameter after
          // an optional, or after `*rest`, binds from the right.
          // `shifted(a, b = nil, c)` with two hashes binds the second to `c`.
          // A splat argument makes every later positional slot unknown.
          const checkPositionals = (nodes: Node[]) => {
            const seq = nodes.filter((n) => n.type !== "pair");
            const restAt = positionalParams.findIndex((p) => p.kind === "rest");
            let postAt = positionalParams.length;
            if (restAt >= 0) postAt = restAt + 1;
            else {
              let seenOptional = false;
              for (let i = 0; i < positionalParams.length; i++) {
                const kind = positionalParams[i]!.kind;
                if (kind === "optional") seenOptional = true;
                if (seenOptional && kind === "required") {
                  postAt = i;
                  break;
                }
              }
            }
            const take = (list: Param[]) =>
              list.filter((p) =>
                p.kind === "required" || p.kind === "optional"
              );
            const leading = take(
              positionalParams.slice(0, restAt >= 0 ? restAt : postAt),
            );
            const trailing = take(positionalParams.slice(postAt));
            const splatAt = seq.findIndex(isSplat);
            if (splatAt >= 0) {
              const head = seq.slice(0, splatAt);
              for (let i = 0; i < head.length && i < leading.length; i++) {
                shapeCheck(head[i]!, leading[i]!, `argument ${i + 1}`);
              }
              return;
            }
            const concrete = seq;
            if (trailing.length === 0) {
              for (let i = 0; i < concrete.length && i < leading.length; i++) {
                shapeCheck(concrete[i]!, leading[i]!, `argument ${i + 1}`);
              }
              return;
            }
            // An optional before `*rest` is filled only after the required
            // leading parameters and every trailing parameter have arguments.
            // `placed(a, b = nil, *rest, c)` with two hashes binds the second
            // hash to `c`.
            const requiredLead = leading.filter((p) =>
              p.kind === "required"
            ).length;
            const tail = Math.min(
              concrete.length,
              Math.max(requiredLead, concrete.length - trailing.length),
            );
            for (let i = 0; i < leading.length && i < tail; i++) {
              shapeCheck(concrete[i]!, leading[i]!, `argument ${i + 1}`);
            }
            for (let i = 0; i < trailing.length; i++) {
              const argIndex = tail + i;
              if (argIndex < requiredLead || argIndex >= concrete.length) {
                continue;
              }
              shapeCheck(
                concrete[argIndex]!,
                trailing[i]!,
                `argument ${argIndex + 1}`,
              );
            }
          };

          const arityError = (count: number) => {
            const required = positionalParams.filter((p) =>
              p.kind === "required"
            ).length;
            const hasRest = positionalParams.some((p) => p.kind === "rest");
            const max = hasRest ? Infinity : positionalParams.length;
            if ((open || count >= required) && count <= max) return;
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
                `positional argument(s) — \`${entry.signature}\` — got ${
                  open ? "at least " : ""
                }${count}`,
            });
          };

          if (keywords.length > 0 || anyKeyword) {
            // Bare pairs are kwargs: validate names, required presence, and
            // hash-literal values against the parameter's derived shape.
            const pairs = all.filter((c) => c.type === "pair");
            const positionalArgs = all.filter((c) =>
              c.type !== "pair" && !isSplat(c)
            );
            const given = new Set<string>();
            let dynamicKw = false;

            for (const pair of pairs) {
              const read = keywordRead(pair);
              if (!read) continue;
              if (read.kind === "dynamic") {
                dynamicKw = true;
                continue;
              }
              if (read.kind === "name") given.add(read.name);
              const param = read.kind === "name"
                ? keywords.find((k) => k.name === read.name)
                : undefined;
              if (!param) {
                if (anyKeyword) continue;
                out.push({
                  range: nodeRange(pair),
                  severity: 2,
                  source: "drenv",
                  message: `\`${read.name}:\` is not a keyword of ` +
                    `${engineName}.${method.text} — accepted: ` +
                    keywords.map((k) => `${k.name}:`).join(", "),
                });
              } else {
                const value = pair.childForFieldName("value");
                if (value) {
                  shapeCheck(value, param, `keyword \`${read.name}:\``);
                }
              }
            }

            const missingRequired = hashSplat || dynamicKw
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
            // The body still reads `rect.x` off argument 1. A parameter after
            // `*rest` is the last hash, not the argument in the left-hand slot.
            checkPositionals(all);
          } else {
            // Contiguous trailing pairs collapse into one options hash.
            // A splat is not one positional for the count.
            const children = all.filter((c) => !isSplat(c));
            while (
              children.length > 1 &&
              children[children.length - 1].type === "pair" &&
              children[children.length - 2].type === "pair"
            ) {
              children.pop();
            }
            checkPositionals(all);
            // `rect(**opts)`: with no keyword to take it, it is the last hash.
            if (hashSplat) open = true;
            arityError(children.length);
          }
        }
      }
    }

    // Only an unknown method is about the name. The rest is about arguments.
    const named = node.type === "call"
      ? node.childForFieldName("method")
      : null;
    if (named) {
      const args = node.childForFieldName("arguments");
      const end = nodeRange(args ?? named).end;
      const closed = args?.child(args.childCount - 1)?.type === ")";
      for (const diagnostic of out.slice(before)) {
        if (conditions.get(diagnostic)?.typedName) continue;
        conditions.set(diagnostic, {
          call: {
            start: nodeRange(node).start,
            named: nodeRange(named).end,
            end,
            closed,
          },
        });
      }
    }

    // A method the project defines on the module silences all of the above.
    const receiver = node.type === "call"
      ? node.childForFieldName("receiver")
      : null;
    const engineCall = engineConstant(receiver);
    const name = node.childForFieldName("method")?.text;
    if (engineCall && name && out.length > before) {
      const scope = receiver!.text.startsWith("::")
        ? null
        : ctx.resolver.enclosingNamespace(node);
      onlyIf(before, { engineMethod: { module: engineCall, name, scope } });
    }

    mutationDuringIteration(node, out);
    perf(arrayPrimitivesRule, node);
    perf(bulkConcatRule, node);
    perf(recursionRule, node);
    perf(unusedMapRule, node);
  };
  let failed = false;
  walk(tree.rootNode, (node) => {
    try {
      check(node);
    } catch (error) {
      // What the other nodes report is still published.
      if (!failed) console.error("drenv-lsp: could not check a file:", error);
      failed = true;
    }
  });
  return out.map((diagnostic) => ({
    diagnostic,
    ...conditions.get(diagnostic),
  }));
};
