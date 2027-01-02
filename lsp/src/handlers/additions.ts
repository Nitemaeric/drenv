import {
  commentAbove,
  literalName,
  literalNames,
  nodeRange,
  writtenParams,
} from "../analyze.ts";
import {
  constantPath,
  factoryOf,
  isAssignNode,
  isBlockNode,
  madeIn,
  unwrapParens,
} from "../resolve.ts";
import type { Node } from "../ruby.ts";
import type { Def } from "../types.ts";
import { tagsOf } from "../yard.ts";
import type { Ctx } from "./ctx.ts";

/** Whose methods: a class's `instance`s (or one of them), the `class` itself,
 * or, for code in a method of a module, the classes that `extend` that module
 * (`macro`: `define_method` there runs on them) or `include` it (`hooked`: the
 * `base` of `def self.included(base)`). */
export type Side = "instance" | "class" | "macro" | "hooked";

/** A `target` and `side` as one key. */
export const place = (side: Side, target: string): string =>
  `${side}:${target}`;

/** Ruby's own modules. Mixing one in adds no method of the project's. */
export const CORE_MODULES = new Set([
  "Comparable",
  "Enumerable",
  "Kernel",
  "Math",
]);

/** Ruby's implicit roots: a method on one of these is on every object. */
export const ROOTS = new Set(["Object", "Kernel", "BasicObject"]);

/** What `self` is at some code. `own`: where a method put on it alone goes
 * (`extend`, `def self.x`). `inst`: where one goes that it defines as a class
 * (`include`, `define_method`). `target` is null when it does not type. */
type Self = { target: string | null; own: Side | null; inst: Side };

/** `defs`: on that class. `common`: on every object. `loose`: on a receiver
 * that does not type, so perhaps on this one. `open`: something may add a
 * method under a name that is not written. */
export type Additions = {
  defs: Def[];
  common: Def[];
  loose: Def[];
  open: boolean;
};

/** Arguments of a method that is only named `include` or `extend`. `self` adds
 * nothing the index does not read. */
const NOT_A_MODULE = new Set(
  "self integer float string simple_symbol array hash pair nil".split(" "),
);
const MIXINS = new Set(["include", "extend", "prepend"]);
const ATTRS = new Set(["attr", "attr_reader", "attr_writer", "attr_accessor"]);
const CLASS_EVALS = new Set([
  "class_eval",
  "module_eval",
  "class_exec",
  "module_exec",
]);
const SELF_EVALS = new Set(["instance_eval", "instance_exec"]);
const SENDS = new Set(["send", "public_send", "__send__"]);

// Where one may be written. The tree then says whether it is code.
const HINT =
  /\b(?:include|extend|prepend|attr\w*|(?:class|module|instance)_(?:eval|exec)|define_(?:singleton_)?method|alias_method|alias|method_missing|module_function|(?:def_)?delegat\w+|def(?=\s+[^\s(;]*\.)|def(?=\s*\()|class(?=\s*<<))\b/g;

// `attr_reader :x, :y`, the common line: it adds those names only.
const PLAIN_ATTR =
  /^\s*attr(?:_reader|_writer|_accessor)?[ (]+:\w+(?:\s*,\s*:\w+)*\)?\s*$/;

const methodName = (call: Node | null | undefined): string =>
  call?.type === "call" ? call.childForFieldName("method")?.text ?? "" : "";

/** The nearest node around `node` that changes what `self` is: a class body, a
 * `def`, `class << x`, or a block that runs with another `self`. */
const scopeOf = (node: Node): Node | null => {
  for (let c = node, p = node.parent; p; c = p, p = p.parent) {
    if (p.type === "class" || p.type === "module") {
      if (p.childForFieldName("superclass")?.id !== c.id) return p;
    } else if (
      p.type === "method" || p.type === "singleton_method" ||
      p.type === "singleton_class"
    ) {
      return p;
    } else if (p.type === "block" || p.type === "do_block") {
      const name = methodName(p.parent);
      if (CLASS_EVALS.has(name) || SELF_EVALS.has(name)) return p;
      if (factoryOf(p.parent)) return p;
    }
  }
  return null;
};

/** `self` at `node`. Null in the body of an unnamed class. */
const selfAt = (ctx: Ctx, uri: string, node: Node): Self | null => {
  const scope = scopeOf(node);
  if (!scope) return { target: "Object", own: null, inst: "instance" };
  if (scope.type === "class" || scope.type === "module") {
    const body = scope.childForFieldName("body") ?? scope.namedChild(0)!;
    const target = ctx.resolver.enclosingNamespace(body);
    return { target, own: "class", inst: "instance" };
  }
  if (scope.type === "singleton_class") {
    const value = scope.childForFieldName("value") ?? scope.namedChild(0);
    const of = value && subject(ctx, uri, value, scope);
    return eigen(of);
  }
  if (scope.type === "singleton_method") {
    const object = scope.childForFieldName("object");
    return object && subject(ctx, uri, object, scope);
  }
  if (scope.type === "method") {
    const around = selfAt(ctx, uri, scope);
    // A method of `class << K` runs on `K`, any other on an instance.
    return around &&
      (around.inst === "class"
        ? { ...around, own: "class", inst: "instance" }
        : { ...around, own: "instance", inst: "macro" });
  }
  const call = scope.parent!;
  if (factoryOf(call)) {
    if (!madeIn(scope)) return null;
    const target = ctx.resolver.enclosingNamespace(scope.namedChild(0)!);
    return { target, own: "class", inst: "instance" };
  }
  const recv = call.childForFieldName("receiver");
  return recv ? subject(ctx, uri, recv) : selfAt(ctx, uri, call);
};

/** The singleton class of `of`: what it defines goes on `of` alone. */
const eigen = (of: Self | null): Self | null =>
  of && { ...of, own: null, inst: of.own ?? "instance" };

/** The `base` of `def self.included(base)` in a module: the class that includes
 * it, whose instances have the module's methods. For `extended` it is what
 * extends the module. */
const hookSubject = (ctx: Ctx, node: Node): Self | null => {
  if (node.type !== "identifier") return null;
  let def: Node | null = node.parent;
  while (def && !/^(singleton_)?method$/.test(def.type)) def = def.parent;
  if (
    def?.type !== "singleton_method" ||
    def.childForFieldName("object")?.text !== "self" ||
    def.childForFieldName("parameters")?.namedChild(0)?.text !== node.text
  ) return null;
  const target = ctx.resolver.enclosingNamespace(def);
  const name = def.childForFieldName("name")?.text ?? "";
  if (!target) return null;
  if (name === "included" || name === "prepended") {
    return { target, own: "hooked", inst: "instance" };
  }
  return name === "extended"
    ? { target, own: "instance", inst: "macro" }
    : null;
};

/** What the receiver `node` is, as `self` would be in it. The `x` of
 * `class << x` and `def x.y` is read outside that `scope`. */
const subject = (
  ctx: Ctx,
  uri: string,
  node: Node,
  scope?: Node,
): Self | null => {
  const recv = unwrapParens(node) ?? node;
  if (recv.type === "self") return selfAt(ctx, uri, scope ?? recv);
  const name = methodName(recv);
  if (name === "singleton_class" || name === "class") {
    const on = recv.childForFieldName("receiver");
    const of = on
      ? subject(ctx, uri, on, scope)
      : selfAt(ctx, uri, scope ?? recv);
    if (name === "singleton_class") return eigen(of);
    return of && { ...of, own: "class", inst: "instance" };
  }
  const hooked = hookSubject(ctx, recv);
  if (hooked) return hooked;
  const { resolver } = ctx;
  const at = resolver.receiverClass(uri, recv);
  const path = constantPath(recv)?.replace(/^::/, "");
  const union = (resolver.receiverType(uri, recv)?.classes?.length ?? 1) > 1;
  if (path && (!at || at.singleton)) {
    return { target: at?.cls ?? path, own: "class", inst: "instance" };
  }
  const typed = at && !union && at.cls !== "NilClass" ? at.cls : null;
  return { target: typed, own: "instance", inst: "instance" };
};

/** The names in `*FIELDS`, where that constant is a list written out. */
const splatNames = (ctx: Ctx, arg: Node): string[] | null => {
  const value = arg.type === "splat_argument" ? arg.namedChild(0) : null;
  const path = value && constantPath(value);
  if (!path) return literalNames(value);
  const { resolver, ws } = ctx;
  const def = resolver.resolveConst(path, resolver.lexicalScopes(arg));
  if (def?.kind !== "constant") return null;
  const name = path.split("::").pop()!;
  const writes = (ws.defs.get(name) ?? []).filter((d) =>
    d.kind !== "method" && d.container === def.container
  );
  let node = ws.fileTree(def.uri)?.rootNode.descendantForPosition({
    row: def.range.start.line,
    column: def.range.start.character,
  }) ?? null;
  if (node?.parent?.type === "scope_resolution") node = node.parent;
  const assignment = node?.parent;
  return writes.length === 1 && assignment && isAssignNode(assignment)
    ? literalNames(assignment.childForFieldName("right"))
    : null;
};

/** True for a top-level `def`, which is on every object. One in a block that
 * runs in a class (`K.class_eval do def x`) is that class's. */
export const isTopLevel = (def: Def): boolean =>
  def.kind === "method" && !def.singleton && !def.container && !def.elsewhere;

/** What adds `word` (any method when null) to a class from a place the def index does not read as
 * that class: `K.include M`, `obj.extend(M)`, a top-level `include`, `def K.x`,
 * `class << K`, `K.class_eval do def x`, `define_method`, `alias`, `attr_*`
 * names and the like, anywhere in the project. `places` are the sides and
 * classes (`place`) the receiver gets its methods from; code about another
 * class is skipped. */
export const additions = (
  ctx: Ctx,
  places: ReadonlySet<string>,
  word: string | null,
): Additions => {
  const { ws, resolver } = ctx;
  const out: Additions = { defs: [], common: [], loose: [], open: false };
  const wanted = (name: string | null | undefined): name is string =>
    !!name && (word === null || name === word);

  const attr = word === null ? null : `:${word.replace(/=$/, "")}`;

  const visit = (uri: string, hit: Node) => {
    /** Calls `add` / `open` when code that puts methods on `side` of `of` is
     * about the receiver. */
    const about = (
      of: Self | null,
      side: Side | null | undefined,
      then: (add: (...defs: Def[]) => void, known: boolean) => void,
    ) => {
      if (!of || !side) return;
      const { target } = of;
      if (target !== null && !places.has(place(side, target))) return;
      const list = target === null
        ? out.loose
        : ROOTS.has(target)
        ? out.common
        : out.defs;
      then((...defs) => list.push(...defs), target !== null);
    };
    /** The method `name` named at `node`, with the parameters of `def` or the
     * ones given. */
    const defAt = (
      of: Self,
      side: Side,
      node: Node,
      name: string,
      params: Node | NonNullable<Def["rubyParams"]>,
    ): Def => {
      const range = nodeRange(node);
      const indexed = (ws.defs.get(name) ?? []).find((d) =>
        d.uri === uri && d.range.start.line === range.start.line &&
        d.range.start.character === range.start.character
      );
      const doc = indexed ? undefined : commentAbove(
        (ws.fileText(uri) ?? "").split("\n"),
        range.start.line,
      );
      const tags = tagsOf(doc);
      return {
        ...(indexed ?? {
          doc,
          ...(tags ? { tags } : {}),
          rubyParams: Array.isArray(params) ? params : writtenParams(params),
        }),
        uri,
        range,
        kind: "method",
        name,
        elsewhere: undefined,
        container: of.target ?? undefined,
        singleton: side === "class" ? true : undefined,
      };
    };
    /** The `def word` written directly in `scope`. */
    const written = (of: Self | null, side: Side | null, scope: Node) =>
      about(of, side, (add) => {
        for (const def of scope.descendantsOfType("method")) {
          const name = def?.childForFieldName("name");
          if (wanted(name?.text) && scopeOf(def!)?.id === scope.id) {
            add(defAt(of!, side!, name!, name!.text, def!));
          }
        }
      });
    /** Names given as arguments. One that is not written out may be `word`. */
    const named = (
      of: Self | null,
      side: Side | null | undefined,
      args: (Node | null | undefined)[],
      names: (name: string) => string[] = (name) => [name],
      params: (name: string) => NonNullable<Def["rubyParams"]> = () => [
        { name: "...", label: "..." },
      ],
    ) =>
      about(of, side, (add) => {
        for (const arg of args) {
          const list = arg ? splatNames(ctx, arg) : null;
          if (list) {
            for (const name of list.flatMap(names).filter(wanted)) {
              add(defAt(of!, side!, arg!, name, params(name)));
            }
            continue;
          }
          const name = literalName(arg);
          if (name === null || arg!.type === "identifier") out.open = true;
          else {
            add(
              ...names(name).filter(wanted).map((n) =>
                defAt(of!, side!, arg!, n, params(n))
              ),
            );
          }
        }
      });

    const parent = hit.parent;
    if (hit.type === "def") {
      const object = parent?.type === "singleton_method"
        ? unwrapParens(parent.childForFieldName("object"))
        : null;
      const name = parent?.childForFieldName("name");
      if (!object || !wanted(name?.text)) return;
      // The index has `def self.x`, but for a block that runs elsewhere.
      if (
        object.type === "self" && !isBlockNode(scopeOf(parent!) ?? parent!)
      ) return;
      const of = subject(ctx, uri, object, parent!);
      about(
        of,
        of?.own,
        (add) => add(defAt(of!, of!.own!, name!, name!.text, parent!)),
      );
      return;
    }
    if (hit.type === "class") {
      const value = parent?.type === "singleton_class"
        ? unwrapParens(
          parent.childForFieldName("value") ?? parent.namedChild(0),
        )
        : null;
      if (!value || value.type === "self") return;
      const of = subject(ctx, uri, value, parent!);
      written(of, of?.own ?? null, parent!);
      return;
    }
    if (hit.type === "alias") {
      const name = parent?.type === "alias"
        ? parent.childForFieldName("name")
        : null;
      const of = name && selfAt(ctx, uri, parent!);
      const written = literalName(name);
      if (of && wanted(written)) {
        about(
          of,
          of.inst,
          (add) =>
            add(defAt(of, of.inst, name!, written, [
              { name: "...", label: "..." },
            ])),
        );
      }
      return;
    }
    if (
      (parent?.type === "method" || parent?.type === "singleton_method") &&
      parent.childForFieldName("name")?.id === hit.id
    ) {
      if (hit.text !== "method_missing") return;
      // `self` in the body is what the method answers for.
      const of = selfAt(ctx, uri, hit);
      about(of, of?.own, () => out.open = true);
      return;
    }

    // `K.include M`, `K.send(:include, M)`, a bare `attr_gtk`.
    let call: Node | null = null;
    let args: Node[] = [];
    const argsOf = (c: Node) =>
      (c.childForFieldName("arguments")?.namedChildren ?? [])
        .filter((n): n is Node => !!n);
    if (
      parent?.type === "call" &&
      parent.childForFieldName("method")?.id === hit.id
    ) {
      call = parent;
      args = argsOf(call);
    } else if (
      hit.type === "simple_symbol" && SENDS.has(
        methodName(parent?.parent),
      )
    ) {
      call = parent!.parent!;
      args = argsOf(call);
      if (args.shift()?.id !== hit.id) return;
    }
    const name = hit.type === "simple_symbol" ? hit.text.slice(1) : hit.text;
    const recv = call?.childForFieldName("receiver");
    if (!call) {
      const inBody = hit.type === "identifier" &&
        /^(program|body_statement)$/.test(parent?.type ?? "") &&
        !/method$/.test(scopeOf(hit)?.type ?? "");
      if (!inBody || !name.startsWith("attr_") || ATTRS.has(name)) return;
    }
    // Typing the receiver is the slow part: a module that is known and has no
    // `word` is not worth it.
    const mixed: Def[] = [];
    let unresolved = false, unwritten = false;
    if (MIXINS.has(name)) {
      for (const arg of args) {
        const path = constantPath(arg);
        const mod = path &&
          resolver.resolveConstName(path, resolver.lexicalScopes(arg));
        if (mod) {
          mixed.push(
            ...(word === null
              ? resolver.methodsOf(mod)
              : resolver.nearestMethods(mod, word)),
          );
          // `T = Tools`: not read as a module here.
          const def = resolver.namespaceIndex().get(mod);
          unwritten ||= def?.kind === "constant" && !def.made;
        } else if (path) {
          unresolved ||= !CORE_MODULES.has(path.replace(/^::/, ""));
        } else {
          unwritten ||= !NOT_A_MODULE.has((unwrapParens(arg) ?? arg).type);
        }
      }
      if (mixed.length === 0 && !unresolved && !unwritten) return;
    }
    const of = recv ? subject(ctx, uri, recv) : selfAt(ctx, uri, hit);

    if (MIXINS.has(name)) {
      about(of, name === "extend" ? of?.own : of?.inst, (add, known) => {
        add(...mixed);
        // A module the index does not have brings no method of the project's:
        // only a class that is known to take it is open.
        if (unwritten || (unresolved && known)) out.open = true;
      });
    } else if (ATTRS.has(name)) {
      named(
        of,
        of?.inst,
        args,
        (attr) => [
          ...(name === "attr_writer" ? [] : [attr]),
          ...(name === "attr_reader" ? [] : [`${attr}=`]),
        ],
        (name) =>
          name.endsWith("=")
            ? [{ name: name.slice(0, -1), label: name.slice(0, -1) }]
            : [],
      );
    } else if (
      name === "define_method" || name === "alias_method" ||
      name === "define_singleton_method"
    ) {
      const block = name === "alias_method"
        ? null
        : call!.childForFieldName("block");
      named(
        of,
        name === "define_singleton_method" ? of?.own : of?.inst,
        args.slice(0, 1),
        undefined,
        block ? () => writtenParams(block) : undefined,
      );
    } else if (CLASS_EVALS.has(name) || SELF_EVALS.has(name)) {
      const side = (CLASS_EVALS.has(name) ? of?.inst : of?.own) ?? null;
      const block = call!.childForFieldName("block");
      if (block) return written(of, side, block);
      // Code in a string, or a block written elsewhere: its `def`s are in the
      // index, but not as this class's.
      const text = args.some((arg) => arg.type !== "block_argument");
      about(of, side, (_, known) => {
        if (text || known) out.open = true;
      });
    } else if (name === "module_function" && of?.target) {
      // In the file of the `def`, the index has read it already.
      const copies = args.flatMap((arg) => {
        const named = arg.type === "simple_symbol" ? literalName(arg) : null;
        return wanted(named)
          ? resolver.nearestMethods(of.target!, named)
            .filter((d) => d.uri !== uri)
          : [];
      });
      about(
        of,
        of.own,
        (add) =>
          add(...copies.map((d) => ({
            ...d,
            container: of.target!,
            singleton: true,
          }))),
      );
    } else if (/^attr_|^(def_)?delegat/.test(name) && !recv) {
      about(of, of?.inst, () => out.open = true);
    }
  };

  for (const uri of ws.fileUris()) {
    const root = ws.fileTree(uri)?.rootNode;
    const text = ws.fileText(uri);
    if (!root || !text) continue;
    text.split("\n").forEach((line, row) => {
      if (attr && PLAIN_ATTR.test(line) && !line.includes(attr)) return;
      for (const { index } of line.matchAll(HINT)) {
        const hit = root.descendantForPosition({ row, column: index });
        if (hit) visit(uri, hit);
      }
    });
  }
  return out;
};
