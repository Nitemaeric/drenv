import {
  constantPath,
  CORE_CLASSES,
  enclosingMethod,
  HASH_METHODS,
  hashLiteralKeys,
  isBlockNode,
  literalCoreClass,
  madeIn,
  selfKind,
  unwrapParens,
} from "../resolve.ts";
import { attrGtkMethods, attrGtkOf, GLOBALS } from "../chain.ts";
import type { Node, Tree } from "../ruby.ts";
import type { ApiEntry, Def, Pos } from "../types.ts";
import { isTopLevel } from "./additions.ts";
import type { Ctx } from "./ctx.ts";
import {
  engineChain,
  engineConstant,
  ownStatement,
} from "./engine-receiver.ts";
import { reachable } from "./reach.ts";
import { formatType, settled } from "./signature.ts";
import {
  BODY_METHODS,
  CLASS_MACROS,
  CLASS_METHODS,
  CORE_BASELINE,
  CORE_CONSTANTS,
  ENGINE_VALUE_CLASS,
  INTEGER_ONLY,
  KERNEL_FUNCTIONS,
  KEYWORDS,
  MATH_FUNCTIONS,
  MODULE_METHODS,
  MODULE_ONLY_METHODS,
  NOT_ANSWERED,
  NUMERIC_CONSTANTS,
  OBJECT_METHODS,
  VISIBILITY,
} from "../engine/core.ts";

export const completion = (ctx: Ctx, uri: string, pos: Pos): unknown[] => {
  const { ws, resolver, engine } = ctx;
  const line = (ws.fileText(uri) ?? "").split("\n")[pos.line] ?? "";
  const prefix = line.slice(0, pos.character);
  const here = ws.fileTree(uri)?.rootNode.descendantForPosition({
    row: pos.line,
    column: pos.character,
  });
  // Comments and string bodies are not code. `#{enemies.}` is.
  if (here && inLiteralOrComment(here)) return [];
  // A comment ends where its line does, so a cursor still typing it is just
  // past the node.
  if (
    pos.character > 0 &&
    ws.fileTree(uri)?.rootNode.descendantForPosition({
        row: pos.line,
        column: pos.character - 1,
      })?.type === "comment"
  ) return [];

  /** What the project adds to a core class, then what the class has. */
  const coreGroups = (cls: string, float = false): Group[] => {
    const added = instanceCompletions(ctx, uri, cls);
    const own = new Set((added as { label: string }[]).map((i) => i.label));
    return [
      { origin: "user", items: added },
      {
        origin: "provided",
        items: (completeCore(cls, float) as { label: string }[])
          .filter((i) => !own.has(i.label)),
      },
    ];
  };

  const completeCore = (cls: string, float = false): unknown[] => {
    const docs = engine.methodDocs(cls);
    const labels = new Set(engine.coreMethods(cls) ?? []);
    for (const name of docs?.keys() ?? []) labels.add(name);
    return [...labels].filter((label) =>
      !NOT_ANSWERED.get(cls)?.has(label) &&
      !(float && INTEGER_ONLY.has(label))
    )
      .map((label) => ({
        label,
        kind: 2, // Method
        documentation: {
          kind: "markdown",
          value: docs?.get(label) ??
            `${
              CORE_BASELINE[cls]?.includes(label) ? "mruby" : "DragonRuby"
            } \`${cls}#${label}\``,
        },
      }));
  };

  // `@`/`@@` sigil: instance or class variables of the enclosing class chain.
  // The edit range spans the sigil so clients whose word pattern stops at `@`
  // still filter and replace the whole name.
  // `$@` is a global. The `@` is not an ivar sigil.
  const sigil = prefix.match(/(?<![\w@$])(@@?)\w*$/);
  if (sigil) {
    const start = pos.character - sigil[0].length;
    const kind = sigil[1] === "@@" ? "class_variable" : "instance_variable";
    return resolver.variablesInScope(uri, pos, kind).map((name) => ({
      label: name,
      kind: 6, // Variable
      filterText: name,
      textEdit: {
        range: { start: { line: pos.line, character: start }, end: pos },
        newText: name,
      },
    }));
  }

  // `$gt`: the globals. The edit takes the `$` along, as for `@`.
  const global = prefix.match(/\$\w*$/);
  if (global) {
    const start = pos.character - global[0].length;
    const names = new Set([
      ...resolver.globalsInProject(uri, pos),
      ...(engine.api.size > 0 ? Object.keys(GLOBALS) : []),
    ]);
    return [...names].map((name) => ({
      label: name,
      kind: 6, // Variable
      ...(GLOBALS[name] && engine.api.size > 0
        ? { detail: GLOBALS[name] }
        : {}),
      filterText: name,
      textEdit: {
        range: { start: { line: pos.line, character: start }, end: pos },
        newText: name,
      },
    }));
  }

  // The name typed so far, after the dot or bare. It ranks the list.
  const typed = prefix.match(/[\p{L}\p{N}_?!]*$/u)![0];

  // `Game::`: what is inside the namespace, never the bare list. `::Player`
  // has nothing before it and stays a bare constant.
  if (/\S::[\p{L}\p{N}_?!]*$/u.test(prefix)) {
    const left = receiverNode(ctx, uri, pos, prefix, AFTER_SCOPE);
    const scope = left && expressionOf(left);
    if (scope?.isNamed) return scopeCompletions(ctx, uri, scope, typed);
  }

  // `h[:`: the hash's symbol keys. `[:a` and `puts [:a` are lists.
  const key = prefix.match(AFTER_KEY);
  if (key) {
    const left = receiverNode(ctx, uri, pos, prefix, AFTER_KEY);
    return left
      ? ranked([{
        origin: "user",
        items: keyCompletions(ctx, uri, pos, expressionOf(left), key[1]!),
      }], typed)
      : [];
  }

  // Engine receiver (`args.outputs.`, `$args.`, `@args.inputs.`, `Geometry.`,
  // `attr_gtk`'s `outputs.`): the same test hover uses, on the receiver node.
  const rawRecv = receiverNode(ctx, uri, pos, prefix);
  const recv = rawRecv && ownStatement(expressionOf(rawRecv));
  const chain = recv ? engineChain(ctx, uri, recv) : null;
  // `args.state.`: the fields the project assigns there.
  const state = recv && resolver.fieldPath(uri, recv);
  const fields = state
    ? resolver.fieldsOf(state, { uri, pos }).map((label) => ({
      label,
      kind: 5, // Field
      detail: state,
    }))
    : [];
  const entries = chain ? entriesOf(ctx, chain) : undefined;
  if (chain && entries) {
    const items: unknown[] = entries.map((e) => ({
      label: e.label,
      kind: 2, // Method
      detail: e.signature,
      documentation: { kind: "markdown", value: e.doc },
    }));
    // The project can reopen an engine module (`module Geometry; def
    // self.my_helper`). Those methods are on the same receiver.
    const reopened: unknown[] = [];
    // Geometry, Easing, … are modules in DragonRuby (`Geometry.class`).
    const isModule = /^[A-Z]\w*$/.test(chain);
    if (isModule) {
      const seen = new Set(entries.map((e) => e.label));
      for (const item of methodCompletions(ctx, uri, chain, true)) {
        if (!seen.has((item as { label: string }).label)) reopened.push(item);
      }
    }
    const own = new Set(fields.map((f) => f.label));
    // `args.outputs.debug` is an Array with a few more methods.
    const core = ENGINE_VALUE_CLASS.get(chain);
    const listed = new Set(entries.map((e) => e.label));
    return ranked([
      { origin: "user", items: fields },
      {
        origin: "provided",
        items: items.filter((i) => !own.has((i as { label: string }).label)),
      },
      {
        origin: "provided",
        items: (core ? completeCore(core) as { label: string }[] : [])
          .filter((i) => !listed.has(i.label)),
      },
      { origin: "user", items: reopened },
      ...(chain === "Kernel"
        ? [{
          origin: "mruby" as const,
          items: mrubyItems(KERNEL_FUNCTIONS, "Kernel", 2),
        }]
        : []),
      // `Array` is here for its documented class methods. It is a class.
      ...(isModule
        ? [
          constantGroup(ctx, chain) ??
            moduleGroup(ENGINE_CLASSES.has(chain) ? "no-new" : "module"),
        ]
        : []),
      objectGroup(),
    ], typed);
  }

  // The `}` of `map { … }.` and `->(x) { … }.` ends a block, not a hash.
  const cls = recv?.type === "call" || recv?.type === "lambda"
    ? null
    : engine.literalClass(prefix);
  if (cls) {
    return ranked([
      ...coreGroups(cls, /\.\d[\d_]*\.\s*\w*[?!]?$/.test(prefix)),
      objectGroup(),
    ], typed);
  }

  // One-hop typed receiver: `enemies = []` → `enemies.` completes Array;
  // `@anim = Klass.new` → `@anim.` completes the class's methods (inherited too);
  // `h = { f: 1 }` → `h.` completes the hash's keys (DragonRuby dot-access) too.
  if (recv) {
    const lit = literalCoreClass(recv);
    const guess = lit
      ? { class: lit, keys: recv.type === "hash" ? hashLiteralKeys(recv) : [] }
      : resolver.receiverType(uri, recv);
    if (guess?.class) {
      const keyItems = [
        // A class of the project's answers with its own methods.
        ...(CORE_CLASSES.has(guess.class) ? fields : []),
        ...(guess.keys ?? []).filter((key) =>
          !fields.some((f) => f.label === key)
        ).map((key) => ({
          label: key,
          kind: 5, // Field
          detail: "hash key",
        })),
      ].filter(({ label }) =>
        guess.class !== "Hash" || !HASH_METHODS.has(label)
      );
      // A comma union completes every arm. One label per name. Core arms
      // (`Array<T>`, `Hash{K => V}`) use the core table, not the parameter.
      if ("classes" in guess && guess.classes && guess.classes.length > 1) {
        const seen = new Set<string>();
        const user: unknown[] = [...keyItems];
        const provided: unknown[] = [];
        for (const cls of guess.classes) {
          const core = CORE_CLASSES.has(cls);
          const part = core
            ? completeCore(cls)
            : instanceCompletions(ctx, uri, cls);
          for (const item of part as { label: string }[]) {
            if (seen.has(item.label)) continue;
            seen.add(item.label);
            (core ? provided : user).push(item);
          }
        }
        return ranked([
          { origin: "user", items: user },
          { origin: "provided", items: provided },
          objectGroup(),
        ], typed);
      }
      if (CORE_CLASSES.has(guess.class)) {
        return ranked([
          { origin: "user", items: keyItems },
          ...coreGroups(
            guess.class,
            recv.type === "float" || ("float" in guess && guess.float),
          ),
          objectGroup(),
        ], typed);
      }
      const own = instanceCompletions(ctx, uri, guess.class);
      // A workspace class with no methods (`class Foo; end`) is still an
      // object: `Foo.new.` answers every object's methods.
      if (
        keyItems.length > 0 || own.length > 0 ||
        namespaceKind(ctx, guess.class)
      ) {
        return ranked([
          { origin: "user", items: [...keyItems, ...own] },
          {
            origin: "provided",
            // `game.args = args` is how such an object is handed them.
            items: readerItems(
              ctx,
              attrGtkOf(ctx, guess.class).filter(([name]) =>
                !own.some((i) => (i as { label: string }).label === name)
              ),
            ),
          },
          ...(resolver.isException(guess.class)
            ? [{
              origin: "provided" as const,
              items: completeCore("Exception"),
            }]
            : []),
          objectGroup(),
        ], typed);
      }
    }
    // It can be a hash: its keys, and no class.
    const keys = guess ? [] : resolver.possibleKeys(uri, recv);
    fields.push(
      ...keys.filter((key) => !HASH_METHODS.has(key)).map((label) => ({
        label,
        kind: 5, // Field
        detail: "hash key",
      })),
    );
    if (fields.length > 0) {
      return ranked([{ origin: "user", items: fields }, objectGroup()], typed);
    }
    // `self` in an instance method is the instance. In a class method,
    // `class << self` method, or the class body it is the class.
    if (recv.type === "self") {
      const kind = selfKind(recv);
      const ns = kind === "skip" ? null : resolver.enclosingNamespace(recv);
      // The top-level object, or an object this file does not name.
      if (!ns) return ranked([objectGroup()], typed);
      const own = methodCompletions(ctx, uri, ns, kind === "singleton");
      return ranked([
        { origin: "user", items: own },
        ...(kind === "singleton"
          ? [constantGroup(ctx, ns) ?? moduleGroup("class")]
          : []),
        objectGroup(),
      ], typed);
    }
    // `Factory.` / `Game::Player.` / `(Klass).` — singleton methods.
    // The same def bit as `factory.`; there is not a second list.
    if (recv.type === "constant" || recv.type === "scope_resolution") {
      const target = resolver.constantTarget(recv);
      // `LIMIT = compute`: a value of unknown type, not a class.
      if (!target || "writes" in target) return ranked([objectGroup()], typed);
      const q = target.name;
      if (!target.defined) {
        // mruby's own `String`, `Object`, `Kernel`, or a constant nothing
        // here defines, which is at least an object.
        const core = constantGroup(ctx, q);
        return ranked([...(core ? [core] : []), objectGroup()], typed);
      }
      // Its own singleton methods, then what every class (or module) and
      // every object answers.
      return ranked([
        { origin: "user", items: methodCompletions(ctx, uri, q, true) },
        constantGroup(ctx, q) ??
          moduleGroup(target.module ? "module" : "class"),
        objectGroup(),
      ], typed);
    }
    // `self.class.`, `player.class.`
    const made = resolver.receiverClass(uri, recv);
    if (made?.singleton) {
      return ranked([
        { origin: "user", items: methodCompletions(ctx, uri, made.cls, true) },
        constantGroup(ctx, made.cls) ?? moduleGroup("class"),
        objectGroup(),
      ], typed);
    }
    // A receiver we can't type is still an object, and answers what every
    // object does. Never the bare-identifier list below (every class/method
    // name), which is meaningless after a dot.
    return ranked([objectGroup()], typed);
  }

  // After a dot with nothing before it (a blank line ends the statement).
  if (AFTER_DOT.test(prefix)) return [];

  const place = namePlace(prefix, here ?? null);
  if (place === "new") {
    return /\bdef\s+\w*$/.test(prefix) ? keywordsAt(prefix, typed) : [];
  }

  // Bare identifier (no receiver): only what Ruby could actually reach here —
  // locals in scope, methods on `self` (the enclosing class chain) or defined
  // at top level, and constants. NOT every method name in the workspace: a
  // bare call can't reach an unrelated class's method.
  const node = here && bodyNode(here, pos);
  // Class methods, the eigenclass, and the class body call singleton methods.
  // Instance methods keep the instance list. `class << other` reaches neither.
  const kind = node ? selfKind(node) : "instance";
  // Each method of `self`, with its place in Ruby's lookup order.
  const ownOrder = new Map<Def, number>(
    (node && kind === "instance"
      ? resolver.methodsOf(resolver.enclosingNamespace(node))
      : []).map((def, i) => [def, i]),
  );

  const items: { label: string; [k: string]: unknown }[] = resolver
    .localsInScope(uri, pos).map((
      name,
    ) => ({
      label: name,
      kind: 6, // Variable
    }));

  for (const [name, locs] of ws.defs) {
    // Classes/modules are referenceable by name; methods only when reachable
    // on self or from the top level (container-less), and never singletons
    // (those are called as `Class.x`).
    const isConst = locs.some((l) => l.kind === "class" || l.kind === "module");
    const isValue = locs.some((l) => l.kind === "constant");
    const reachableMethod = kind === "instance" &&
      locs.some((l) => isTopLevel(l) || ownOrder.has(l));
    if (!isConst && !isValue && !reachableMethod) continue;

    // Only what the name means here: another class's `hp`, or a `Door` in
    // another namespace, does not document this one.
    if (isConst || isValue) {
      const meant = constantsMeant(ctx, name, locs, node ?? null);
      const docs = new Set(meant.map((l) => l.doc).filter(Boolean));
      items.push({
        label: name,
        kind: constantKind(meant),
        ...(docs.size === 1 ? methodDoc(ctx, meant) : {}),
      });
      continue;
    }
    const meant = reachableMethods(locs, ownOrder);
    items.push({
      label: name,
      kind: 3, // Function
      ...methodDetail(ctx, uri, name, meant),
      ...methodDoc(ctx, meant),
    });
  }
  if (kind === "instance") {
    // `K.include M`, a top-level `include Tools`: in no class body, so not in
    // the loop above.
    const known = new Set(items.map((i) => i.label));
    const ns = node && resolver.enclosingNamespace(node);
    items.push(
      ...(methodCompletions(ctx, uri, ns || "Object", false) as {
        label: string;
      }[]).filter((i) => !known.has(i.label)).map((i) => ({ ...i, kind: 3 })),
    );
  }
  if (node && kind === "singleton") {
    const ns = resolver.enclosingNamespace(node);
    // `extend` publishes the module's instance methods on this list.
    if (ns) {
      items.push(
        ...methodCompletions(ctx, uri, ns, true) as { label: string }[],
      );
    }
  }
  // `outputs`, `state`, … in a class with `attr_gtk`.
  const known = new Set(items.map((i) => i.label));
  const readers = readerItems(
    ctx,
    (node ? attrGtkMethods(ctx, node) : []).filter(([name]) =>
      !known.has(name)
    ),
  );
  const modules: unknown[] = [];
  for (
    const mod of ["Geometry", "Easing", "GTK", "DR", "Layout", "Grid"]
      .filter((mod) => engine.api.has(mod) && !known.has(mod))
  ) {
    // Class or Module
    modules.push({ label: mod, kind: ENGINE_CLASSES.has(mod) ? 7 : 9 });
  }
  // The project's names in label order within a match tier, as a client
  // without sortText would show them; then the engine's modules; then the
  // Kernel functions (`raise`, `puts`, …).
  items.sort(byLabel);
  // A finished keyword (`if`) is not the start of a call, so a function that
  // only holds its letters somewhere (`functIon_…_deFault`) is noise that
  // would lead the menu. Names it starts (`iffy`) stay.
  // After `class` and `<` comes a constant, in `send(:x)` a method.
  const fits = (i: { kind: number }) =>
    place === "constant"
      ? i.kind === 7 || i.kind === 9 || i.kind === 21
      : place !== "method" || i.kind === 2 || i.kind === 3;
  const meant = (list: unknown[]) =>
    IS_KEYWORD.has(typed)
      ? (list as { label: string; kind: number }[]).filter((i) =>
        !((i.kind === 2 || i.kind === 3) && matchTier(i.label, typed) === 3)
      )
      : list;
  const keywords = keywordsAt(prefix, typed) as { label: string }[];
  const groups: Group[] = [
    // `end` typed in full is `end`, not the project's `end_turn`.
    { origin: "user", items: keywords.filter((k) => k.label === typed) },
    { origin: "user", items: meant(items) },
    { origin: "provided", items: [...readers, ...modules] },
    ...(node && kind === "singleton" ? classScope(ctx, node, prefix) : []),
    { origin: "mruby", items: keywords },
    {
      origin: "mruby",
      items: [
        ...meant(mrubyItems(KERNEL_FUNCTIONS, "Kernel", 3)), // Function
        ...[...CORE_CONSTANTS].filter(([name]) => !known.has(name)).map((
          [label, kind],
        ) => ({
          label,
          kind: kind === "module" ? 9 : 7, // Module or Class
          documentation: { kind: "markdown", value: `mruby \`${label}\`` },
        })),
      ],
    },
  ];
  return ranked(
    groups.map(({ origin, items }) => ({
      origin,
      items: (items as { kind: number }[]).filter(fits),
    })),
    typed,
  );
};

/** What the name being typed at the end of `prefix` has to be: a `constant`
 * (`class Boss < N`), a `method` (`send(:n`), or a `new` one, that no name
 * there is helps with: `def n`, `|a, n|`, `for n`, `:n`. Null where any name
 * can go. `here` is the node at the cursor: a parameter list can have begun on
 * a line above. */
const namePlace = (
  prefix: string,
  here: Node | null,
): "constant" | "method" | "new" | null => {
  if (/\b(?:class|module)\s+[\w:]*$/.test(prefix)) return "constant";
  if (/\bclass\s+[\w:]+\s*<\s*[\w:]*$/.test(prefix)) return "constant";
  if (/\bdef\s+\w*$|\bfor\s+(?:\w+\s*,\s*)*\w*$/.test(prefix)) return "new";
  // `a ? b :c` is a value. `a ?b :c` is not written.
  if (/(?:^|[^:\w?!)\]}"'])&?:\w*$/.test(prefix) && !/\s\?\s/.test(prefix)) {
    return /(?:^|[^.\w])(?:send|method|respond_to\?|alias_method|define_method|module_function|private|public|protected)[\s(]+(?::\w+,\s*)*:\w*$/
        .test(prefix)
      ? "method"
      : "new";
  }
  const params = prefix.match(
    /\bdef\s+(?:\w+\.)?(?:\w+[?!=]?|[^\w\s(;]{1,3})(?:\s*\(|\s+(?![=;(]))(.*)$/,
  )?.[1] ?? prefix.match(/(?:\bdo|\{)\s*\|([^|]*)$/)?.[1] ??
    prefix.match(/->\s*\(?([^(){]*)$/)?.[1];
  if (params !== undefined) return lastParam(params);
  for (let n = here; n; n = n.parent) {
    if (/^(?:method|block|lambda)_parameters$/.test(n.type)) {
      return n.startPosition.row < n.endPosition.row ? lastParam(prefix) : null;
    }
    if (isBlockNode(n) || n.type.endsWith("method")) return null;
  }
  return null;
};

/** `new` when the last parameter of the unfinished list `params` is still its
 * name, not its default (`b = n`, `b: n`). Null past the end of the list. */
const lastParam = (params: string): "new" | null => {
  let depth = 0;
  let last = 0;
  for (let i = 0; i < params.length; i++) {
    if ("([{".includes(params[i]!)) depth++;
    else if (")]}".includes(params[i]!) && --depth < 0) return null;
    else if (params[i] === "," && depth === 0) last = i + 1;
    else if (params[i] === ";") return null;
  }
  return /=|\w:\s/.test(params.slice(last)) ? null : "new";
};

/** Classes, though only their class methods are used. */
const ENGINE_CLASSES = new Set(["Layout", "Grid"]);

/** What completion lists on the engine's `chain`: each name once, as a call on
 * the module itself runs it. */
const entriesOf = (ctx: Ctx, chain: string): ApiEntry[] | undefined => {
  const entries = ctx.engine.api.get(chain);
  if (!entries) return undefined;
  const byName = new Map<string, ApiEntry>();
  for (const entry of entries) {
    const known = byName.get(entry.label);
    if (NOT_ANSWERED.get(chain)?.has(entry.label)) continue;
    if (!known || (entry.singleton && !known.singleton)) {
      byName.set(entry.label, {
        ...entry,
        doc: entry.doc || known?.doc || "",
      });
    }
  }
  return [...byName.values()];
};

/** The docs of `args.outputs`, the member of `args`. */
const engineDoc = (ctx: Ctx, path: string): string => {
  const at = path.lastIndexOf(".");
  return ctx.engine.api.get(path.slice(0, at))?.find((e) =>
    e.label === path.slice(at + 1)
  )?.doc ?? `DragonRuby \`${path}\``;
};

/** The rows of the methods `attr_gtk` gives a class, with what each reads. */
const readerItems = (
  ctx: Ctx,
  readers: [name: string, reads: string][],
): unknown[] =>
  readers.map(([label, reads]) => ({
    label,
    kind: 2, // Method
    detail: reads,
    documentation: { kind: "markdown", value: engineDoc(ctx, reads) },
  }));

/** Keywords as typed. `redo` is one, though it is not offered. */
const IS_KEYWORD: ReadonlySet<string> = new Set([...KEYWORDS, "redo"]);

/** Where a name is being given or a symbol written, not code: `def go n`,
 * `class Boss < N`, `|a, n|`, `for n`, `alias n`, `:n`. */
const NAMING = [
  /\bdef\s[^=;]*$/,
  /\b(?:class|module|alias|undef)\s[^;]*$/,
  /(?:\bdo|\{)\s*\|[^|]*$/,
  /\bfor\s+(?:\w+\s*,\s*)*\w*$/,
  /(?:^|[^:\w]):\w*$/,
];

const isNaming = (prefix: string): boolean =>
  NAMING.some((re) => re.test(prefix));

/** The keywords that can come at the cursor, after `prefix` on its line, and
 * begin with the word typed. */
const keywordsAt = (prefix: string, typed: string): unknown[] => {
  const words = /\bdef\s+\w*$/.test(prefix)
    ? ["self"]
    : isNaming(prefix)
    ? []
    : KEYWORDS;
  return words.filter((word) => word.startsWith(typed))
    .map((label) => ({ label, kind: 14 })); // Keyword
};

const byLabel = (a: { label: string }, b: { label: string }): number =>
  a.label < b.label ? -1 : a.label > b.label ? 1 : 0;

/** The defs of a method called bare: those in `order`, nearest class first,
 * else the top-level ones. */
const reachableMethods = (locs: Def[], order: Map<Def, number>): Def[] => {
  const owned = locs.filter((l) => order.has(l))
    .sort((a, b) => order.get(a)! - order.get(b)!);
  return owned.length > 0 ? owned : locs.filter(isTopLevel);
};

/** The defs of a constant written bare at `node`: those Ruby's lookup finds,
 * else every one of that name. */
const constantsMeant = (
  ctx: Ctx,
  name: string,
  locs: Def[],
  node: Node | null,
): Def[] => {
  const constants = locs.filter((l) => l.kind && l.kind !== "method");
  if (new Set(constants.map((l) => l.container ?? "")).size < 2) {
    return constants;
  }
  const found = ctx.resolver.resolveConst(
    name,
    node ? ctx.resolver.lexicalScopes(node) : "",
  );
  return found
    ? constants.filter((l) => (l.container ?? "") === (found.container ?? ""))
    : constants;
};

/** The CompletionItemKind of a name the project defines as a constant: Class
 * (also when opened as both), Module or Constant. */
const constantKind = (locs: { kind?: string }[]): number =>
  locs.some((l) => l.kind === "class")
    ? 7
    : locs.some((l) => l.kind === "module")
    ? 9
    : 21;

/** The node whose parents are the scopes around the cursor. On the last line
 * of a class or module body the cursor is past the body, on the `class` node
 * itself, whose parents are the scopes outside it: its `end` stands in. */
const bodyNode = (here: Node, pos: Pos): Node => {
  // `Point = Struct.new(:x) do … end` is a class body as well.
  if (madeIn(here) !== null) {
    return pos.line > here.startPosition.row ? here.lastChild ?? here : here;
  }
  if (here.type !== "class" && here.type !== "module") return here;
  const header = here.childForFieldName("superclass") ??
    here.childForFieldName("name");
  return header && pos.line > header.endPosition.row
    ? here.lastChild ?? here
    : here;
};

/** `Game::`: the constants of the namespace and its ancestors, then its class
 * methods, which `::` also calls. Empty for a scope nothing here defines. */
const scopeCompletions = (
  ctx: Ctx,
  uri: string,
  scope: Node,
  typed: string,
): unknown[] => {
  const { ws, resolver, yard } = ctx;
  const path = constantPath(scope);
  const q = path
    ? resolver.resolveConstName(path, resolver.lexicalScopes(scope))
    : null;
  const constants: { label: string; [k: string]: unknown }[] = [];
  if (q) {
    // `Object`'s constants are not reachable through `::`.
    const owners = resolver.ancestors(q).filter((a) =>
      a !== "Object" || a === q
    );
    for (const [name, locs] of ws.defs) {
      const own = owners.map((owner) =>
        locs.filter((l) =>
          l.kind && l.kind !== "method" && (l.container ?? "") === owner
        )
      ).find((l) => l.length > 0);
      if (!own) continue;
      const documented = own.find((l) => l.doc);
      constants.push({
        label: name,
        kind: constantKind(own),
        ...(documented
          ? {
            documentation: {
              kind: "markdown",
              value: yard.render(documented.doc!, documented.container ?? ""),
            },
          }
          : {}),
      });
    }
    constants.sort(byLabel);
  }
  const name = engineConstant(scope);
  // `Math::PI`, `Math::sin` and `Float::INFINITY`, unless it is the project's.
  const core = name && !q ? name : null;
  const values = [...NUMERIC_CONSTANTS].filter((c) =>
    core && c.startsWith(`${core}::`)
  ).map((c) => ({
    label: c.slice(core!.length + 2),
    kind: 21, // Constant
    documentation: { kind: "markdown", value: `mruby \`${c}\`` },
  }));
  const entries = name ? entriesOf(ctx, name) ?? [] : [];
  return ranked([
    {
      origin: "user",
      items: [...constants, ...(q ? methodCompletions(ctx, uri, q, true) : [])],
    },
    {
      origin: "provided",
      items: entries.map((e) => ({
        label: e.label,
        kind: 2, // Method
        detail: e.signature,
        documentation: { kind: "markdown", value: e.doc },
      })),
    },
    {
      origin: "provided",
      items: [
        ...values,
        ...(core === "Math" ? mrubyItems(MATH_FUNCTIONS, "Math", 2) : []),
      ],
    },
  ], typed);
};

/** `h[:`: the symbol keys of the hash `recv`, a literal or one the project
 * stores in `args.state`. Empty when none are known. The edit replaces
 * `written`, the key after the colon, whatever the client takes for a word. */
const keyCompletions = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  recv: Node,
  written: string,
): unknown[] => {
  const { resolver } = ctx;
  const guess = recv.type === "hash"
    ? { class: "Hash", keys: hashLiteralKeys(recv) }
    : resolver.receiverType(uri, recv);
  if (guess?.class !== "Hash") return [];
  const state = resolver.fieldPath(uri, recv);
  const keys = new Set([
    ...(state ? resolver.fieldsOf(state, { uri, pos }) : []),
    ...(guess.keys ?? []),
  ]);
  return [...keys].filter((key) => /^[\p{L}_][\p{L}\p{N}_]*[?!]?$/u.test(key))
    .map((label) => ({
      label,
      kind: 5, // Field
      detail: "hash key",
      filterText: label,
      textEdit: {
        range: {
          start: { ...pos, character: pos.character - written.length },
          end: pos,
        },
        newText: label,
      },
    }));
};

/** Where a candidate comes from. `user` is the project's code (locals, its
 * classes, methods and hash keys); `provided` is the engine's API and the
 * core classes' own methods (Array#each, DragonRuby's extensions); `mruby` is
 * what every object, class or module answers, and the Kernel functions. */
type Origin = "user" | "provided" | "mruby";
type Group = { origin: Origin; items: unknown[] };
const ORIGIN_RANK: Record<Origin, number> = { user: 0, provided: 1, mruby: 2 };

const mrubyItems = (
  labels: readonly string[],
  owner: string,
  kind: number,
): unknown[] =>
  labels.map((label) => ({
    label,
    kind,
    detail: owner,
    documentation: { kind: "markdown", value: `mruby \`${owner}#${label}\`` },
  }));

/** Every object's methods (Kernel + BasicObject in DragonRuby's mruby). */
const objectGroup = (): Group => ({
  origin: "mruby",
  items: mrubyItems(OBJECT_METHODS, "Kernel", 2), // Method
});

/** What a class (`new`, `superclass`, …) or a module answers, beyond every
 * object's methods. */
const moduleGroup = (kind: "class" | "no-new" | "module"): Group => ({
  origin: "mruby",
  items: [
    ...(kind === "module" ? [] : mrubyItems(
      CLASS_METHODS.filter((m) => kind === "class" || m !== "new"),
      "Class",
      2,
    )),
    ...mrubyItems(MODULE_METHODS, "Module", 2),
    ...(kind === "module"
      ? MODULE_ONLY_METHODS.map((label) => ({
        label,
        kind: 2, // Method
        detail: "Module",
        documentation: {
          kind: "markdown",
          value:
            `mruby \`Module#${label}\`. In DragonRuby it takes the names ` +
            "of methods already defined (`module_function :a, :b`). With none " +
            "it does nothing.",
        },
      }))
      : []),
  ],
});

/** What `self` answers as a class or module, for a bare name at `node`: in
 * its body, what a body calls and DragonRuby's macros first. */
const classScope = (ctx: Ctx, node: Node, prefix: string): Group[] => {
  const ns = ctx.resolver.enclosingNamespace(node);
  if (!ns || isNaming(prefix)) return [];
  const rest = constantGroup(ctx, ns) ?? moduleGroup("class");
  if (enclosingMethod(node) || node.type.endsWith("method")) return [rest];
  const docs = ctx.engine.methodDocs("Module");
  const described = (label: string, value: string) => ({
    label,
    kind: 2, // Method
    detail: "Module",
    documentation: { kind: "markdown", value },
  });
  return [
    {
      origin: "mruby",
      items: BODY_METHODS.map((label) =>
        described(
          label,
          docs?.get(label) ??
            (VISIBILITY.has(label)
              ? `mruby \`Module#${label}\`. In DragonRuby it does not hide a ` +
                "method: each can still be called from outside."
              : `mruby \`Module#${label}\``),
        )
      ),
    },
    {
      origin: "mruby",
      // No engine, no macros.
      items: (ctx.engine.api.size > 0 ? CLASS_MACROS : []).map((label) =>
        described(label, docs?.get(label) ?? `DragonRuby \`${label}\``)
      ),
    },
    rest,
  ];
};

/** Whether the workspace defines `qualified` (`Game::Player`) as a class or
 * a module; null when it defines neither. A name opened as both is a class. */
const namespaceKind = (
  ctx: Ctx,
  qualified: string,
): "class" | "module" | null => {
  const at = qualified.lastIndexOf("::");
  const name = at < 0 ? qualified : qualified.slice(at + 2);
  const container = at < 0 ? "" : qualified.slice(0, at);
  const opens = (ctx.ws.defs.get(name) ?? []).filter((l) =>
    (l.kind === "class" || l.kind === "module") &&
    (l.container ?? "") === container
  );
  if (opens.length === 0) return null;
  return opens.some((l) => l.kind === "class") ? "class" : "module";
};

/** `moduleGroup` for the constant `qualified`: a class or module the project
 * defines, or mruby's own. A project that reopens `Integer` does not give it
 * a `new`. Null when it is neither. */
const constantGroup = (ctx: Ctx, qualified: string): Group | null => {
  const kind = CORE_CONSTANTS.get(qualified) ?? namespaceKind(ctx, qualified);
  if (!kind) return null;
  const group = moduleGroup(kind);
  return qualified === "Math"
    ? {
      ...group,
      items: [...mrubyItems(MATH_FUNCTIONS, "Math", 2), ...group.items],
    }
    : group;
};

/** How well `label` matches the name typed so far: 0 exact (`nil` or `nil?`
 * for `nil?`), 1 a prefix, 2 a prefix in another case (`Player` for `pla`),
 * 3 a fuzzy subsequence, 4 none. Nothing typed matches everything equally. */
const matchTier = (label: string, typed: string): number => {
  if (!typed) return 0;
  const bare = (s: string) => s.replace(/[?!]$/, "");
  if (label === typed || bare(label) === bare(typed)) return 0;
  if (label.startsWith(typed)) return 1;
  const l = label.toLowerCase();
  const t = typed.toLowerCase();
  if (l.startsWith(t)) return 2;
  let j = 0;
  for (const c of l) if (c === t[j]) j++;
  return j >= t.length ? 3 : 4;
};

/** One list from its groups, in `sortText` order:
 *
 * 1. the project's own code (`user`) above everything else, at any match
 *    quality: a fuzzy match on the project's `reject_nil` ranks above
 *    mruby's exact `nil?`;
 * 2. then, for the rest, match quality before origin: exact, prefix, fuzzy;
 * 3. within a match tier, the engine's and core classes' own methods
 *    (`provided`) before what every object answers (`mruby`), each in list
 *    order.
 *
 * Tradeoff: a strict origin order (`provided` above `mruby` at any match)
 * would put Array's `reject_nil` above `nil?` for `@gizmo.nil`, burying the
 * exact name. So below the project's code, match quality leads.
 *
 * An `mruby` name another group already offers keeps that group's entry. */
const ranked = (groups: Group[], typed: string): unknown[] => {
  const seen = new Set<string>();
  const rows: { item: { label: string }; i: number; o: number; t: number }[] =
    [];
  for (const { origin, items } of groups) {
    for (const item of items as { label: string }[]) {
      if (origin === "mruby" && seen.has(item.label)) continue;
      seen.add(item.label);
      rows.push({
        item,
        i: rows.length,
        o: ORIGIN_RANK[origin],
        t: matchTier(item.label, typed),
      });
    }
  }
  const width = String(rows.length).length;
  return rows
    .sort((a, b) =>
      Number(a.o > 0) - Number(b.o > 0) || a.t - b.t || a.o - b.o || a.i - b.i
    )
    .map(({ item }, i) => ({
      ...item,
      sortText: String(i).padStart(width, "0"),
    }));
};

/** Without the dot in the tree (blanked as dangling, or left in an ERROR),
 * the receiver's parents end at the dot too (`y = k.` is the assignment
 * `y = k`, `{ a: k. }` holds the pair `a: k`). A dot binds tighter than all of
 * them, so only a closing token, a chain link and a constant path are
 * climbed. */
const bindsToDot = (child: Node, parent: Node): boolean => {
  if (!child.isNamed) return true; // `)` `]` `}` `"` close their parent
  if (parent.type === "scope_resolution") return true;
  if (parent.type === "lambda") return child.type.endsWith("block");
  if (parent.type === "yield") return child.text.endsWith(")");
  if (parent.type !== "call") return false;
  if (parent.childForFieldName("method")?.id === child.id) return true;
  if (child.type === "argument_list") return child.text.endsWith(")");
  return child.type === "block" || child.type === "do_block";
};

/** A completion dot and the part of the method name typed after it. */
const AFTER_DOT = /(?:&\.|\.)\s*[\p{L}\p{N}_?!]*$/u;

/** The same for `Game::Pl`. */
const AFTER_SCOPE = /::[\p{L}\p{N}_?!]*$/u;

/** The same for `h[:na`: the bracket directly after what it indexes. */
const AFTER_KEY = /(?<=[\p{L}\p{N}_?!)\]}"'])\[\s*:([\p{L}\p{N}_]*[?!]?)$/u;

/** Anonymous tokens an expression can end with. */
const CLOSER = /^(?:[)\]}"'`/]|end)$/;

/** The last token of the receiver of a dot at `row`, `column`. Ruby lets blank
 * space come between them, and, before a dot that starts its line, the line
 * above and any comment lines. A blank line ends the statement. Space follows
 * only what ends an expression: `x = .` has no receiver. */
const receiverTail = (
  tree: Tree,
  lines: string[],
  row: number,
  column: number,
): { node: Node; row: number; column: number } | null => {
  const at = (r: number, c: number) =>
    tree.rootNode.descendantForPosition({ row: r, column: c });
  let line = row;
  let end = lines[row]!.slice(0, column).trimEnd().length;
  while (end === 0) {
    const above = lines[--line]?.trimEnd();
    if (!above) return null;
    const last = at(line, above.length - 1);
    end = last?.type === "comment"
      ? above.slice(0, last.startPosition.column).trimEnd().length
      : above.length;
  }
  const node = at(line, end - 1);
  if (!node) return null;
  const spaced = line !== row || end !== column;
  if (spaced && !node.isNamed && !CLOSER.test(node.type)) return null;
  return { node, row: line, column: end };
};

// The receiver expression immediately before the completion dot (or the `::`,
// with `after` set to `AFTER_SCOPE`). Returns the
// full call node for a chained receiver (`camera.ui`), else the identifier/ivar.
const receiverNode = (
  ctx: Ctx,
  uri: string,
  pos: Pos,
  prefix: string,
  after = AFTER_DOT,
): Node | null => {
  const tree = ctx.ws.fileTree(uri);
  if (!tree) return null;
  const dot = prefix.match(after);
  if (!dot) return null;
  const dotCol = pos.character - dot[0].length;
  if (dotCol < 0) return null;

  // A receiver on an earlier line (`<<EOF` / `EOF` / `.each`) need not end
  // just above. The call that owns the method after this dot has it.
  if (!prefix.slice(0, dotCol).trim()) {
    let call: Node | null = tree.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    while (call) {
      if (call.type === "call") {
        const method = call.childForFieldName("method");
        const recv = call.childForFieldName("receiver");
        if (
          recv && method &&
          method.startPosition.row === pos.line &&
          method.startPosition.column >= dotCol &&
          method.startPosition.column <= pos.character
        ) {
          return recv;
        }
      }
      call = call.parent;
    }
  }

  const lines = (ctx.ws.fileText(uri) ?? "").split("\n");
  const tail = receiverTail(tree, lines, pos.line, dotCol);
  if (!tail) return null;
  let node = tail.node;
  // Climb to the whole receiver when it ends exactly at the dot
  // (`camera.ui.` → the call, `%w[a].` → the array, `(Klass).` → the parens).
  // The completion call itself ends after the dot, so it is not climbed. Nor
  // is anything looser than the dot: a blanked or unparsed dot (`{ a: k. }`)
  // leaves the pair, splat or brace block around `k` ending here too.
  while (
    node.parent &&
    bindsToDot(node, node.parent) &&
    node.parent.endPosition.row === tail.row &&
    node.parent.endPosition.column === tail.column
  ) {
    node = node.parent;
  }
  return node;
};

/** `(expr)` is the inner expression. A cursor on `)` is that list. */
const expressionOf = (node: Node): Node => {
  let cur = node;
  if (!cur.isNamed && cur.parent?.type === "parenthesized_statements") {
    cur = cur.parent;
  }
  return unwrapParens(cur) ?? cur;
};

/** True inside a comment or string, unless this node is interpolation code. */
const inLiteralOrComment = (node: Node): boolean => {
  for (let p: Node | null = node; p; p = p.parent) {
    if (p.type === "interpolation") return false;
    if (
      p.type === "comment" ||
      p.type === "string" ||
      p.type === "string_content" ||
      p.type === "heredoc_content" ||
      p.type === "heredoc_body"
    ) return true;
  }
  return false;
};

/** What `obj.` can call on an instance of a workspace class. `initialize` is
 * private: `new` calls it. */
const instanceCompletions = (
  ctx: Ctx,
  uri: string,
  qualified: string,
): unknown[] =>
  methodCompletions(ctx, uri, qualified, false).filter((i) =>
    (i as { label: string }).label !== "initialize"
  );

/** Instance (`singleton` false) or class methods the project gives a class,
 * nearest ancestor first, including `include` / `extend`: its own, then each
 * parent's, then those from outside its body (`reachable`). */
const methodCompletions = (
  ctx: Ctx,
  uri: string,
  qualified: string,
  singleton: boolean,
): unknown[] => {
  const byName = new Map<string, Def[]>();
  for (const def of reachable(ctx, qualified, singleton)) {
    const copies = byName.get(def.name!);
    if (copies) copies.push(def);
    else byName.set(def.name!, [def]);
  }
  return [...byName].map(([name, defs]) => ({
    label: name,
    kind: 2, // Method
    ...methodDetail(ctx, uri, name, defs),
    ...methodDoc(ctx, defs),
  }));
};

/** `equip(weapon, slot: :right) → Weapon`: the parameters as written on the
 * copy that runs, of `defs`, nearest class first. Nothing when that is not
 * certain, for a reader without `@return`, or for `name=`. */
const methodDetail = (
  ctx: Ctx,
  uri: string,
  name: string,
  defs: Def[],
): { detail?: string } => {
  const target = settled(
    defs.filter((d) =>
      d.container === defs[0].container && !d.singleton === !defs[0].singleton
    ),
    uri,
  );
  if (!target || !/^[\p{L}_][\p{L}\p{N}_]*[?!]?$/u.test(name)) return {};
  const params = target.rubyParams;
  const type = ctx.resolver.returnType(target)?.type;
  if (!params && !type) return {};
  return {
    detail: name +
      (params ? `(${params.map((p) => p.label).join(", ")})` : "") +
      (type ? ` → ${formatType(type)}` : ""),
  };
};

/** The comment of the nearest class in `defs` that has one: an undocumented
 * override inherits its parent's. Nothing when its copies disagree. */
const methodDoc = (ctx: Ctx, defs: Def[]): { documentation?: unknown } => {
  const owner = defs.find((d) => d.doc);
  const docs = new Set(
    defs.filter((d) => d.doc && d.container === owner?.container)
      .map((d) => d.doc),
  );
  return owner && docs.size === 1
    ? {
      documentation: {
        kind: "markdown",
        value: ctx.yard.render(owner.doc!, owner.container ?? ""),
      },
    }
    : {};
};
