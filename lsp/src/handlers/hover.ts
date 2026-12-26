import { fromFileUrl } from "@std/path";

import type { Resolver } from "../resolve.ts";
import {
  constantPath,
  CORE_CLASSES,
  coreOwners,
  selfKind,
} from "../resolve.ts";
import {
  BODY_METHODS,
  CORE_BASELINE,
  KERNEL_FUNCTIONS,
  MATH_FUNCTIONS,
  OBJECT_METHODS,
} from "../engine/core.ts";
import { splitParam } from "../yard.ts";
import type { Node } from "../ruby.ts";
import type { Def, Pos } from "../types.ts";
import { constructors } from "./constructor.ts";
import type { Ctx } from "./ctx.ts";
import {
  definedInWorkspace,
  engineChain,
  engineConstant,
} from "./engine-receiver.ts";
import { uniquePlaces } from "./navigation.ts";
import { knownMissing } from "./reach.ts";

/** The last two path segments of a document URI, for "defined in". Any
 * scheme: an `untitled:` or `git:` buffer has no file path to convert. */
const rel = (uri: string): string => {
  let path = uri;
  try {
    path = uri.startsWith("file:") ? fromFileUrl(uri) : new URL(uri).pathname;
  } catch {
    // Not a URL at all: show it as written.
  }
  try {
    path = uri.startsWith("file:") ? path : decodeURIComponent(path);
  } catch {
    // Malformed escapes stay encoded.
  }
  // `fromFileUrl` returns backslashes on Windows.
  return path.split(/[\\/]/).filter(Boolean).slice(-2).join("/") || uri;
};

/** The indexed method was synthesized from `attr`, `attr_reader`, or similar. */
const isAttrLine = (ws: Ctx["ws"], def: Def): boolean => {
  const line = ws.fileText(def.uri)?.split("\n")[def.range.start.line] ?? "";
  return /^\s*attr(_reader|_writer|_accessor)?\b/.test(line);
};

// The def's own comment wins. Otherwise a comment on another copy in the same
// class (a reopen), then the nearest ancestor. An `attr_*` comment does not
// survive a later `def` of the same name. Tags stay on the ancestor.
const commentFor = (
  ws: Ctx["ws"],
  resolver: Resolver,
  def: Def,
): { text: string; container: string } | undefined => {
  if (def.doc) return { text: def.doc, container: def.container ?? "" };
  if (def.kind !== "method" || !def.name || !def.container) return undefined;
  for (
    const other of resolver.methodsOf(def.container, {
      singleton: !!def.singleton,
    })
  ) {
    if (other === def || other.name !== def.name || !other.doc) continue;
    if (
      (other.container ?? "") === (def.container ?? "") &&
      isAttrLine(ws, other) && !isAttrLine(ws, def)
    ) {
      continue;
    }
    return { text: other.doc, container: other.container ?? "" };
  }
  return undefined;
};

const TEXT = new Set([
  "comment",
  "string",
  "string_array",
  "symbol_array",
  "heredoc_body",
  "heredoc_beginning",
  "regex",
  "subshell",
  "character",
  "uninterpreted",
]);

const SYMBOL = new Set([
  "simple_symbol",
  "delimited_symbol",
  "hash_key_symbol",
]);

/** Methods whose symbol argument is the name of a method. */
const TAKES_METHOD_NAME = new Set(
  ("send public_send __send__ method respond_to? instance_method " +
    "method_defined? define_method alias_method remove_method undef_method " +
    "module_function private public protected").split(" "),
);

/** What the word at `node` is, when it is not code: `text` (a comment, string
 * or regex; `#{…}` in one is code), a `label` (`x:`, `:x`), a symbol that
 * names a `method` (`send(:x)`, `&:x`), or a class in the brackets of a YARD
 * tag (`type`). */
const notCode = (
  node: Node | null | undefined,
  word: string,
  before: string,
): "text" | "label" | "method" | "type" | null => {
  for (let n = node ?? null; n; n = n.parent) {
    if (n.type === "interpolation") return null;
    if (SYMBOL.has(n.type)) {
      const parent = n.parent;
      if (parent?.type === "block_argument") return "method";
      const call = parent?.type === "argument_list" ? parent.parent : null;
      return TAKES_METHOD_NAME.has(
          call?.childForFieldName("method")?.text ?? "",
        )
        ? "method"
        : "label";
    }
    if (TEXT.has(n.type)) {
      return n.type === "comment" && /^[A-Z]/.test(word) &&
          /@!?\w+[^[\]]*\[[^\]]*$/.test(before)
        ? "type"
        : "text";
    }
  }
  return null;
};

/** The project's defs of `word` on a core class: reopened (`class Hash`), on
 * a module it mixes in, or on every object. */
const onCoreClass = (ctx: Ctx, cls: string, word: string): Def[] => {
  for (const owner of [...coreOwners(cls), "Object", "Kernel"]) {
    const own = ctx.resolver.nearestMethods(owner, word);
    if (own.length > 0) return own;
  }
  return (ctx.ws.defs.get(word) ?? []).filter((d) =>
    d.kind === "method" && !d.singleton && !d.container
  );
};

/** The type line of a variable, where its class is certain: the value it has
 * at `node`, or is given there. Else "". */
const typeLine = (ctx: Ctx, uri: string, node: Node): string => {
  const { ws } = ctx;
  let value: Node | null = node;
  // An ivar has one class everywhere. A local being written has the new one.
  if (node.type === "identifier" && node.parent) {
    const { parent } = node;
    const isLeft = parent.childForFieldName("left")?.id === node.id;
    if (isLeft && parent.type === "assignment") {
      if (ws.typeTag(uri, parent.startPosition.row)) return "";
      value = parent.childForFieldName("right");
    } else if (isLeft && parent.type === "operator_assignment") return "";
  }
  if (!value) return "";
  const chain = engineChain(ctx, uri, value);
  if (chain) return chain === node.text ? "" : `\n\nType: \`${chain}\``;
  const type = typeOf(ctx, uri, value);
  return type && `\n\nType: ${type}`;
};

/** The class of `value`, as markdown, or "" where it is not certain. */
const typeOf = (ctx: Ctx, uri: string, value: Node): string => {
  const guess = ctx.resolver.receiverType(uri, value);
  const classes = guess?.classes ?? (guess?.class ? [guess.class] : []);
  // `nil` alone is where a variable starts.
  if (classes.length === 0 || classes.every((c) => c === "NilClass")) return "";
  const element = guess?.element?.class;
  const type = classes.map((cls) =>
    cls === "Array" && element ? `Array<${element}>` : WRITTEN[cls] ?? cls
  ).join(", ");
  return ctx.yard.renderType(type, "");
};

/** As a YARD type names them. */
const WRITTEN: Record<string, string> = {
  NilClass: "nil",
  TrueClass: "true",
  FalseClass: "false",
};

/** A method Ruby itself has, on `cls` (a core class), on any object, or called
 * bare: whose it is, and what this call returns. What it does is in neither
 * the engine's docs nor its source. Null when `word` is not one there. */
const builtin = (
  ctx: Ctx,
  uri: string,
  node: Node | null | undefined,
  word: string,
  cls?: string,
): string | null => {
  const call = node?.parent?.type === "call" &&
      node.parent.childForFieldName("method")?.id === node.id
    ? node.parent
    : null;
  const recv = call?.childForFieldName("receiver");
  let name: string | undefined;
  let from = "mruby";
  if (recv) {
    if (cls && ctx.engine.coreMethods(cls)?.includes(word)) {
      name = `${cls}#${word}`;
      if (!CORE_BASELINE[cls]?.includes(word)) {
        from = `DragonRuby ${ctx.engine.label}`;
      }
    } else if (engineConstant(recv) === "Math") {
      if (MATH_FUNCTIONS.includes(word)) name = `Math.${word}`;
    } else if (OBJECT_METHODS.includes(word)) name = `Kernel#${word}`;
  } else if (node?.type === "identifier" || node?.type === "constant") {
    const inBody = selfKind(node) === "singleton";
    const macro = inBody && ctx.engine.methodDocs("Module")?.get(word);
    if (macro) {
      return `**${word}** — DragonRuby ${ctx.engine.label}\n\n${macro}`;
    }
    if (inBody && BODY_METHODS.includes(word)) name = `Module#${word}`;
    else if (KERNEL_FUNCTIONS.includes(word)) {
      // `String` alone is the class; `String(1)` is the function.
      if (call || node.type === "identifier") name = `Kernel#${word}`;
    }
  }
  if (!name) return null;
  const type = call ? typeOf(ctx, uri, call) : "";
  return `**${name}** — ${from}` + (type && `\n\nReturns ${type}`);
};

export const hover = (ctx: Ctx, uri: string, at: Pos): unknown => {
  const { ws, resolver, yard, engine } = ctx;
  const line = (ws.fileText(uri) ?? "").split("\n")[at.line] ?? "";
  // Just past a word is still on it: the `x` of `{ x: 1 }`, not the `:`.
  const last = { line: at.line, character: at.character - 1 };
  const pos = at.character > 0 && !/^[\w?!]/.test(line.slice(at.character)) &&
      /[\w?!]/.test(line[last.character] ?? "") &&
      resolver.wordAt(uri, at) === resolver.wordAt(uri, last)
    ? last
    : at;
  // Set when the project redefines the engine method under the cursor: the
  // project's def is shown, with this line under its title.
  let overrides = "";
  const md = (value: string) => ({
    contents: {
      kind: "markdown",
      value: overrides ? value.replace(/\n|$/, `\n\n${overrides}\n`) : value,
    },
  });

  // Instance/class variables resolve by enclosing class, not by name.
  const nodeAt = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  if (
    nodeAt &&
    (nodeAt.type === "instance_variable" || nodeAt.type === "class_variable")
  ) {
    const ns = resolver.enclosingNamespace(nodeAt);
    const kindLabel = nodeAt.type === "instance_variable"
      ? "instance variable"
      : "class variable";
    // A documented same-named attr_* in the same class is this variable's doc.
    const attr = (ws.defs.get(nodeAt.text.replace(/^@+/, "")) ?? []).find((f) =>
      f.container === ns && f.kind === "method" && f.doc
    );
    return md(
      `**${nodeAt.text}** — ${kindLabel}${ns ? ` of \`${ns}\`` : ""}` +
        typeLine(ctx, uri, nodeAt) +
        (attr?.doc ? `\n\n---\n\n${yard.render(attr.doc, ns)}` : ""),
    );
  }

  const word = resolver.wordAt(uri, pos);
  if (!word) return null;
  const role = notCode(nodeAt, word, line.slice(0, pos.character));
  if (role === "text") return null;

  // Engine API doc? Only when the word under the cursor is the method of a
  // call whose receiver is an engine chain (`args.outputs`, `Geometry`), not
  // when the line merely contains `chain.word` somewhere else.
  const chain = nodeAt?.parent?.type === "call" &&
      nodeAt.parent.childForFieldName("method")?.id === nodeAt.id
    ? engineChain(ctx, uri, nodeAt.parent.childForFieldName("receiver"))
    : null;
  const entry = chain
    ? engine.api.get(chain)?.find((e) => e.label === word)
    : undefined;
  // `module Geometry; def self.distance` in the project replaces the
  // engine's: hover follows definition and diagnostics to the project's def.
  if (chain && entry && definedInWorkspace(ctx, chain, word)) {
    overrides = `Overrides DragonRuby's \`${chain}.${word}\`.`;
  } else if (chain && entry) {
    return md(
      `**${chain}.${word}** — DragonRuby ${engine.label}\n\n${entry.doc}`,
    );
  }

  // Parameter or local variable of the enclosing method?
  const local = resolver.resolveLocal(uri, pos, word);
  if (local) {
    // A parameter's doc is its @param entry in the method's comment block.
    let paramDoc = "";
    if (local.role === "parameter") {
      const lines = (ws.fileText(uri) ?? "").split("\n");
      const raw: string[] = [];
      for (let r = local.method.startPosition.row - 1; r >= 0; r--) {
        const trimmed = lines[r].trim();
        if (!trimmed.startsWith("#")) break;
        raw.unshift(trimmed.replace(/^#[ ]?/, ""));
      }
      for (let i = 0; i < raw.length; i++) {
        if (!raw[i].startsWith("@param")) continue;
        const parsed = splitParam(raw[i].replace(/^@param\s+/, ""));
        const paramName = parsed?.name.replace(/^[&*]+/, "");
        if (!parsed || paramName !== word) continue;
        const parts = [parsed.text];
        for (
          let j = i + 1;
          j < raw.length && raw[j].startsWith(" ") && !raw[j].startsWith("@");
          j++
        ) {
          parts.push(raw[j].trim());
        }
        const ns = resolver.enclosingNamespace(local.method);
        paramDoc = `\n\n---\n\n${
          parsed.type ? `(${yard.renderType(parsed.type, ns)}) ` : ""
        }${yard.inlineMd(parts.join(" ").trim())}`;
        break;
      }
    }
    // A `@param` line has the type as it was written.
    const type = paramDoc || nodeAt?.type !== "identifier"
      ? ""
      : typeLine(ctx, uri, nodeAt);
    return md(
      `**${word}** — ${local.role} of \`${local.methodLabel}\`${type}${paramDoc}`,
    );
  }

  // Receiver-typed method: when `word` is the method of a call `recv.word`,
  // type `recv` one hop and resolve `word` against that class — a literal/core
  // receiver borrows the engine's method docs; a workspace class pins the def.
  const call = nodeAt?.parent?.type === "call" &&
      nodeAt.parent.childForFieldName("method")?.id === nodeAt.id
    ? nodeAt.parent
    : null;
  const recv = call?.childForFieldName("receiver") ?? null;
  /** The method these copies are, when they are one, with its comment. */
  const one = (defs: Def[]) => {
    const names = [
      ...new Set(defs.map((f) => qualifiedName(f, f.name ?? word))),
    ];
    if (names.length !== 1) return null;
    const files = [...new Set(defs.map((f) => rel(f.uri)))];
    const doc = commentFor(ws, resolver, defs.at(-1)!);
    return md(
      `**${names[0]}** — defined in ${files.slice(0, 3).join(", ")}` +
        (doc ? `\n\n---\n\n${yard.render(doc.text, doc.container)}` : ""),
    );
  };
  // `Player.new` runs `Player#initialize`.
  const made = call && one(constructors(ctx, uri, call) ?? []);
  if (made) return made;
  if (recv) {
    // A constant is the class; anything typed is an instance.
    const cls = resolver.receiverClass(uri, recv)?.cls;
    // The class is certain enough to rule every other class out. A `nil` is
    // where a variable starts, and a union has other arms.
    const only = cls && CORE_CLASSES.has(cls) && cls !== "NilClass" &&
      (resolver.receiverType(uri, recv)?.classes?.length ?? 1) < 2;
    if (cls) {
      const doc = engine.methodDocs(cls)?.get(word);
      if (doc && CORE_CLASSES.has(cls)) {
        return md(`**${cls}#${word}** — DragonRuby ${engine.label}\n\n${doc}`);
      }
      if (only || !CORE_CLASSES.has(cls)) {
        // The same dispatch as definition: Ruby's method resolution order,
        // `extend` included for a constant receiver.
        const nearest = only
          ? onCoreClass(ctx, cls, word)
          : resolver.callTargets(uri, recv, word);
        const ruby = nearest.length === 0 &&
          (only || knownMissing(ctx, uri, recv, word)) &&
          builtin(ctx, uri, nodeAt, word, cls);
        if (ruby) return md(ruby);
        // The receiver's whole chain is visible and none of it has `word`:
        // no same-named method elsewhere stands in.
        if (
          nearest.length === 0 &&
          (only || knownMissing(ctx, uri, recv, word))
        ) {
          return null;
        }
        const shown = one(nearest);
        if (shown) return shown;
      }
    }
  }

  // Workspace definition? Not one the call cannot reach (`Kid.helper` is not
  // the `def self.helper` of a module `Kid` extends).
  const found = uniquePlaces(
    (ws.defs.get(word) ?? []).filter((f) =>
      !resolver.outOfReach(uri, nodeAt, f) &&
      (role !== "type" || f.kind !== "method")
    ),
  );
  if (found.length) {
    const qualified = (f: Def) => qualifiedName(f, word);

    // Hovering the def itself pins down exactly which one it is.
    const here = found.find((f) =>
      f.uri === uri && f.range.start.line === pos.line &&
      pos.character >= f.range.start.character &&
      pos.character <= f.range.end.character
    );
    if (here) {
      const doc = commentFor(ws, resolver, here);
      return md(
        `**${qualified(here)}** — defined in ${rel(here.uri)}` +
          (doc ? `\n\n---\n\n${yard.render(doc.text, doc.container)}` : ""),
      );
    }

    // `x:` and `:x` are only names, unless `attr_reader :x` defines it.
    if (role === "label") return null;

    // `Game::Host` and the `Bar` of `class Foo::Bar` are the whole path.
    // A call in the path (`Game::(Host)::Player`) is not that constant.
    // The left-hand scope keeps the homonym lookup below.
    if (nodeAt?.type === "constant") {
      const parent = nodeAt.parent;
      if (
        parent?.type === "scope_resolution" &&
        parent.childForFieldName("name")?.id === nodeAt.id
      ) {
        const path = constantPath(parent);
        if (!path) return null;
        const def = resolver.resolveConst(
          path,
          resolver.lexicalScopes(nodeAt),
        );
        if (!def) return null;
        const key = def.container ? `${def.container}::${word}` : word;
        return md(
          `**${key}** — defined in ${rel(def.uri)}` +
            (def.doc
              ? `\n\n---\n\n${yard.render(def.doc, def.container ?? "")}`
              : ""),
        );
      }
    }

    // A bare constant resolves by Ruby's lexical lookup (enclosing namespaces,
    // then top-level) — never an unrelated namespace that merely shares the
    // name. `Layout` inside `Main` sees `Main::Layout` / `::Layout`, not
    // `Conjuration::UI::Layout`.
    if (
      nodeAt?.type === "constant" && nodeAt.parent?.type !== "scope_resolution"
    ) {
      const def = resolver.resolveConst(
        word,
        resolver.lexicalScopes(nodeAt),
      );
      if (!def) return null;
      const key = def.container ? `${def.container}::${word}` : word;
      return md(
        `**${key}** — defined in ${rel(def.uri)}` +
          (def.doc
            ? `\n\n---\n\n${yard.render(def.doc, def.container ?? "")}`
            : ""),
      );
    }

    // A bare call inside a class resolves like Ruby would: own class first,
    // then up the superclass chain, then same-file.
    let candidates = found;
    if (new Set(found.map(qualified)).size > 1) {
      candidates = resolver.contextCandidates(uri, pos, found) ?? found;
    }

    // One qualified name (possibly reopened across files): collapse.
    const names = [...new Set(candidates.map(qualified))];
    if (names.length === 1) {
      const files = [...new Set(candidates.map((f) => rel(f.uri)))];
      const where = files.slice(0, 3).join(", ") +
        (files.length > 3 ? ` (+${files.length - 3} more)` : "");
      // A later `def` replaces an earlier `attr_*` in the same class. A
      // reopen's own comment still counts.
      const usable = candidates.filter((cand) => {
        if (!isAttrLine(ws, cand)) return true;
        return !candidates.some((other) =>
          other !== cand &&
          (other.container ?? "") === (cand.container ?? "") &&
          other.name === cand.name && !isAttrLine(ws, other)
        );
      });
      const documented = usable.find((f) => f.doc);
      const docs = [...new Set(usable.map((f) => f.doc).filter(Boolean))];
      const inherited = docs.length === 0 && candidates.length
        ? commentFor(ws, resolver, candidates[candidates.length - 1])
        : undefined;
      return md(
        `**${names[0]}** — defined in ${where}` +
          (docs.length === 1
            ? `\n\n---\n\n${yard.render(docs[0]!, documented?.container ?? "")}`
            : inherited
            ? `\n\n---\n\n${yard.render(inherited.text, inherited.container)}`
            : ""),
      );
    }

    // Ambiguous call site: list candidates instead of guessing a doc.
    const listed = candidates.slice(0, 5).map((f) =>
      `- \`${qualified(f)}\` — ${rel(f.uri)}`
    );
    const more = candidates.length > 5
      ? `\n- …and ${candidates.length - 5} more`
      : "";
    return md(
      `**${word}** — ${candidates.length} definitions\n\n${
        listed.join("\n")
      }${more}`,
    );
  }
  const ruby = role ? null : builtin(ctx, uri, nodeAt, word);
  return ruby && md(ruby);
};

// `Class#method` for instance methods, `Class.method` for singletons (P3),
// `Namespace::Const` for classes/modules.
const qualifiedName = (f: Def, word: string): string => {
  if (!f.container) return word;
  if (f.kind === "method") {
    return `${f.container}${f.singleton ? "." : "#"}${word}`;
  }
  return `${f.container}::${word}`;
};
