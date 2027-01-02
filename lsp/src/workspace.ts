import {
  dirname,
  fromFileUrl,
  isAbsolute,
  join,
  relative,
  resolve,
  SEPARATOR_PATTERN,
  toFileUrl,
} from "@std/path";

import { readLock } from "../../utils/lockfile.ts";
import {
  commentAbove,
  literalName,
  nodeRange,
  writtenParams,
} from "./analyze.ts";
import {
  constantPath,
  factoryOf,
  joinSpaced,
  openedPath,
  superclassPath,
} from "./resolve.ts";
import { type Node, type Repair, Ruby, type Tree } from "./ruby.ts";
import type { Def, Pos } from "./types.ts";
import { childrenOf } from "./walk.ts";
import { parseSignature, parseTypeTag, tagsOf } from "./yard.ts";

/** A single `textDocument/didChange` edit. A ranged edit patches the stored
 * text; a change with no `range` is a full-document replacement. */
export type ContentChange = { range?: { start: Pos; end: Pos }; text: string };

/** UTF-16 offset of an LSP position within `text`. LSP characters are UTF-16
 * code units, which is exactly JS string indexing, so no re-encoding needed. */
/** Index of the next `\n` or `\r`. A column must not land past that break. */
const lineBreak = (text: string, from: number): number => {
  const nl = text.indexOf("\n", from);
  const cr = text.indexOf("\r", from);
  if (nl === -1) return cr;
  if (cr === -1) return nl;
  return Math.min(nl, cr);
};

const offsetAt = (text: string, pos: Pos): number => {
  let lineStart = 0;
  for (let line = 0; line < pos.line; line++) {
    const br = lineBreak(text, lineStart);
    if (br === -1) return text.length;
    lineStart = text[br] === "\r" && text[br + 1] === "\n" ? br + 2 : br + 1;
  }
  const br = lineBreak(text, lineStart);
  const lineEnd = br === -1 ? text.length : br;
  return Math.min(lineStart + pos.character, lineEnd);
};

const unwrapParens = (node: Node | null): Node | null => {
  let cur = node;
  while (cur?.type === "parenthesized_statements") cur = cur.namedChild(0);
  return cur;
};

/** `class << (self)` is still `self`. `class << (Other)` is not. */
const singletonValue = (node: Node): Node | null =>
  unwrapParens(node.childForFieldName("value") ?? node.namedChild(0));

/** A leading `::` is absolute. `class ::Foo` is top-level `Foo`, not `Game::::Foo`. */
const splitAbsolute = (
  raw: string,
): { absolute: boolean; written: string } =>
  raw.startsWith("::")
    ? { absolute: true, written: raw.slice(2) }
    : { absolute: false, written: raw };

/** One spelling per file, the one the scan writes. Clients percent-encode
 * `(`, `)` and `+`, and VS Code on Windows sends `file:///c%3A/` for `C:`.
 * `.` and `..` segments and a doubled `/` are dropped. Symlinks are not
 * resolved here (see `workspaceUri`). Any other scheme is returned as is. */
export const canonicalUri = (uri: string): string => {
  if (!uri.startsWith("file:")) return uri;
  try {
    const url = new URL(uri);
    const path = decodeURIComponent(url.pathname)
      .replace(/^\/([a-zA-Z]):/, (_, drive) => `/${drive.toUpperCase()}:`)
      // `app//x.rb` is `app/x.rb`. (`URL` already reads `file:////x` as `/x`.)
      .replace(/\/{2,}/g, "/");
    // What `toFileUrl` writes for this path, on any platform.
    const out = new URL("file:///");
    out.host = url.host;
    out.pathname = path.replace(/%/g, "%25").replace(/\\/g, "%5C")
      .replace(/[\t\n\v\f\r]/g, (c) => encodeURIComponent(c));
    return out.href;
  } catch {
    return uri;
  }
};

/** An indexed root: its real path on disk, and the spelling `scan` writes the
 * files under it with. */
export type RootAlias = { real: string; spelled: string };

/** `RootAlias` for each root that exists, a nested root first. */
export const rootAliases = (roots: Iterable<string>): RootAlias[] => {
  const out: RootAlias[] = [];
  for (const spelled of roots) {
    try {
      out.push({ real: Deno.realPathSync(spelled), spelled });
    } catch {
      // A root that is gone maps nothing.
    }
  }
  return out.sort((a, b) => b.real.length - a.real.length);
};

/** The real path of `path`. A file that does not exist yet (a new unsaved
 * buffer) is its nearest existing directory's real path plus the rest. Null
 * when nothing on the way resolves. */
const realPathOf = (path: string): string | null => {
  const rest: string[] = [];
  for (let dir = path;;) {
    try {
      return join(Deno.realPathSync(dir), ...rest);
    } catch {
      const parent = dirname(dir);
      if (parent === dir) return null;
      rest.unshift(relative(parent, dir));
      dir = parent;
    }
  }
};

/** `canonicalUri`, then one key per file on disk: a file whose real path lies
 * in an indexed root is spelled under that root as `scan` spells it, however
 * the client reached it (a symlinked root, macOS `/tmp` for `/private/tmp`).
 * Outside every root, or for another scheme, the canonical spelling stays. */
export const workspaceUri = (
  uri: string,
  aliases: readonly RootAlias[],
): string => {
  const canonical = canonicalUri(uri);
  if (!canonical.startsWith("file:") || aliases.length === 0) {
    return canonical;
  }
  let real: string | null;
  try {
    real = realPathOf(fromFileUrl(canonical));
  } catch {
    return canonical;
  }
  if (!real) return canonical;
  for (const alias of aliases) {
    const rel = relative(alias.real, real);
    if (rel === "" || /^\.\.(?:[\\/]|$)/.test(rel) || isAbsolute(rel)) {
      continue;
    }
    return canonicalUri(toFileUrl(join(alias.spelled, rel)).href);
  }
  return canonical;
};

const SKIP_VENDOR = [/[/\\]vendor[/\\]/];

export class Workspace {
  readonly defs = new Map<string, Def[]>();
  generation = 0;
  /** Where the last edit left off: the name that ends here is still being
   * typed. Null once its file is indexed whole or saved. */
  typing: { uri: string; pos: Pos } | null = null;

  #ruby: Ruby;
  #fileText = new Map<string, string>();
  #fileTree = new Map<string, Tree>();
  /** `@type` on the assignment that starts at this line. */
  #typeTags = new Map<string, Map<number, { name?: string; type: string }>>();
  /** Superclass text and its cref as written on that class def, not a copy
   * from a reopen. */
  #declaredSuper = new WeakMap<Def, { name: string; cref: string[] }>();
  /** Constants written as a path in a namespace body (`Config::MAX = 1`), with
   * the path before the name and the bodies around it. See `#placePaths`. */
  #paths = new Map<Def, { scope: string; cref: string[] }>();
  /** Uris `scan` indexed. A later scan drops one that was deleted or skipped. */
  #scanned = new Set<string>();
  /** Uris whose last text the parser threw on, with the error. */
  #parseErrors = new Map<string, string>();

  constructor(ruby: Ruby) {
    this.#ruby = ruby;
  }

  fileText(uri: string): string | undefined {
    return this.#fileText.get(uri);
  }

  fileTree(uri: string): Tree | undefined {
    return this.#fileTree.get(uri);
  }

  /** A parse of text that is not indexed, given up after `ms`: see
   * `Ruby.parseWithin`. */
  parseWithin(text: string, ms: number): Tree | null {
    return this.#ruby.parseWithin(text, ms);
  }

  /** What the stored tree holds differently from the text: half-typed code
   * blanked with spaces, or a closer added at the end of a line. */
  fileRepairs(uri: string): readonly Repair[] {
    const tree = this.#fileTree.get(uri);
    return tree ? this.#ruby.repairs(tree) : [];
  }

  fileUris(): Iterable<string> {
    return this.#fileText.keys();
  }

  /** Set while the file's current text is one the parser throws on; its tree
   * is then blank and it has no defs. */
  parseError(uri: string): string | undefined {
    return this.#parseErrors.get(uri);
  }

  /** `@type` attached to the assignment on this line, if the comment names it
   * or names no variable. */
  typeTag(uri: string, line: number): { name?: string; type: string } | null {
    return this.#typeTags.get(uri)?.get(line) ?? null;
  }

  /** The returned tree is the stored one: it is freed when this file is
   * indexed again or removed, so do not keep it or its nodes past that. */
  indexFile(uri: string, text: string): Tree {
    this.generation++;
    if (this.typing?.uri === uri) this.typing = null;
    this.#fileText.set(uri, text);
    let tree: Tree;
    try {
      tree = this.#ruby.parseRepaired(text);
      this.#parseErrors.delete(uri);
    } catch (error) {
      // Text, tree and defs must stay in step: index a blank text of the same
      // shape, so the file has no defs and every position in it is valid.
      console.error(`drenv-lsp: could not parse ${uri}:`, error);
      this.#parseErrors.set(uri, String(error));
      text = text.replace(/[^\r\n]/g, " ");
      try {
        tree = this.#ruby.parse(text);
      } catch (blankError) {
        // No parser at all: the file leaves the index until it parses.
        this.#fileTree.get(uri)?.delete();
        this.#fileTree.delete(uri);
        this.#dropDefs(uri);
        throw blankError;
      }
    }
    // Trees live on the WASM heap and are not garbage collected.
    this.#fileTree.get(uri)?.delete();
    this.#fileTree.set(uri, tree);
    const lines = text.split("\n");

    this.#dropDefs(uri);

    const docAbove = (row: number) => commentAbove(lines, row);

    const addDef = (name: string, loc: Def) => {
      if (loc.kind === "class" && loc.superclass) {
        this.#declaredSuper.set(loc, {
          name: loc.superclass,
          cref: loc.superclassCref ?? [],
        });
      }
      const list = this.defs.get(name) ?? [];
      list.push(loc);
      this.defs.set(name, list);
      // A later `class Foo < Bar` fills a bare earlier `class Foo`. A
      // superclass that was already written is left alone.
      if (loc.kind === "class") this.#keepSuper(list);
    };

    const MIXINS = new Set(["include", "extend", "prepend"]);

    const ATTRS = new Set([
      "attr",
      "attr_reader",
      "attr_writer",
      "attr_accessor",
    ]);

    // `instance`: class or module body. `singleton`: one `class << self` in
    // that body, so a plain `def` is a class method. `body`: inside a method
    // — a nested plain `def` is still an instance method, but `class << self`
    // and `def self` belong to the receiver at runtime, not this class.
    // `elsewhere`: a block that runs in a class that is not certain.
    // `skip`: eigen-of-eigen, `class << other`, `def self` inside
    // `class << self`, or an eigenclass opened from a method body.
    type Mode = "instance" | "singleton" | "body" | "elsewhere" | "skip";

    const addMethod = (
      method: Node,
      name: Node,
      container: string,
      singleton: boolean,
      elsewhere = false,
    ) => {
      if (name.text === "def") return;
      const doc = docAbove(method.startPosition.row);
      const tags = tagsOf(doc);
      addDef(name.text, {
        uri,
        range: nodeRange(name),
        kind: "method",
        name: name.text,
        container: container || undefined,
        doc,
        rubyParams: writtenParams(method),
        ...(tags ? { tags } : {}),
        ...(singleton ? { singleton: true } : {}),
        ...(elsewhere ? { elsewhere } : {}),
      });
    };

    /** `class K` / `def K.x` in the body of `K`, and a path at top level, name
     * that class for certain. Elsewhere the lookup needs the whole index. */
    const namedClass = (
      object: Node | null,
      container: string,
      mode: Mode,
    ): string | null => {
      const path = mode === "instance" ? constantPath(object) : null;
      if (!path) return null;
      const { absolute, written } = splitAbsolute(path);
      if (absolute || !container) return written;
      return `::${container}`.endsWith(`::${written}`) ? container : null;
    };

    // `alias b a`, `alias_method :b, :a` and `define_method(:b) { |x| … }`
    // name a method outright. An alias of a method that is not above it in
    // this file takes `...`: its parameters are not known here.
    const namedMethod = (node: Node, container: string, mode: Mode) => {
      if (mode !== "instance" && mode !== "singleton") return;
      let name: Node | null | undefined;
      let from: Node | null | undefined;
      if (node.type === "alias") {
        name = node.childForFieldName("name");
        from = node.childForFieldName("alias");
      } else {
        const recv = unwrapParens(node.childForFieldName("receiver"));
        const method = node.childForFieldName("method")?.text;
        if (!container || (recv && recv.type !== "self")) return;
        if (method !== "alias_method" && method !== "define_method") return;
        const args = node.childForFieldName("arguments")?.namedChildren ?? [];
        name = args[0]?.type === "identifier" ? null : args[0];
        if (method === "alias_method") from = args[1];
      }
      const written = literalName(name);
      if (!name || !written) return;
      const singleton = mode === "singleton";
      const source = this.defs.get(literalName(from) ?? "")?.findLast((d) =>
        d.uri === uri && d.kind === "method" && !!d.singleton === singleton &&
        (d.container ?? "") === container
      );
      const block = from ? null : node.childForFieldName("block");
      const doc = docAbove(node.startPosition.row) ?? source?.doc;
      const tags = tagsOf(doc);
      addDef(written, {
        uri,
        range: nodeRange(name),
        kind: "method",
        name: written,
        container: container || undefined,
        doc,
        rubyParams: source
          ? source.rubyParams
          : block
          ? writtenParams(block)
          : [{ name: "...", label: "..." }],
        ...(tags ? { tags } : {}),
        ...(singleton ? { singleton: true } : {}),
      });
    };

    // `undef x`, `undef_method :x` and `remove_method :x` in a class body.
    const removal = (node: Node, owner: Def | undefined, mode: Mode) => {
      if (!owner || (mode !== "instance" && mode !== "singleton")) return;
      const method = node.childForFieldName("method")?.text;
      const recv = unwrapParens(node.childForFieldName("receiver"));
      if (
        node.type === "call" &&
        ((method !== "undef_method" && method !== "remove_method") ||
          (recv && recv.type !== "self"))
      ) return;
      const names = node.type === "undef"
        ? node.namedChildren
        : node.childForFieldName("arguments")?.namedChildren ?? [];
      for (const arg of names) {
        const name = node.type === "call" && arg?.type === "identifier"
          ? null
          : literalName(arg);
        if (!name) continue;
        (owner.removed ??= []).push({
          name,
          line: node.startPosition.row,
          singleton: mode === "singleton",
          chain: method !== "remove_method",
        });
      }
    };

    /** The members of `Struct.new(:x, :y)`: readers and writers. Those of
     * `Data.define(:x)` are readers. */
    const structMembers = (
      args: (Node | null)[],
      container: string,
      writers: boolean,
    ) => {
      for (const arg of args) {
        if (arg?.type !== "simple_symbol") continue;
        const member = arg.text.slice(1);
        for (const name of writers ? [member, `${member}=`] : [member]) {
          addDef(name, {
            uri,
            range: nodeRange(arg),
            kind: "method",
            name,
            container,
            ...(name.endsWith("=")
              ? { rubyParams: [{ name: member, label: member }] }
              : {}),
          });
        }
      }
    };

    // `Point = Struct.new(:x, :y) do ... end`, `Data.define(:x) do ... end`,
    // `Klass = Class.new(Base) do ... end` and `Mix = Module.new do ... end`
    // make a class or module: a `def` in the block is its instance method, and
    // `self` there is the class. Constants in the block stay in the outer
    // cref. A Struct's members are readers and writers on its instances.
    const claimed = new Set<number>();
    /** A member list that is not all symbols: `*FIELDS`, `name`. */
    const isUnwritten = (arg: Node | null) =>
      !["simple_symbol", "string", "pair", "comment"].includes(arg!.type);
    const classFactory = (
      right: Node | null,
      qualified: string,
      def: Def,
      cref: string[],
    ) => {
      const call = unwrapParens(right);
      const factory = factoryOf(call);
      if (!call || !factory) return;
      const args = call.childForFieldName("arguments")?.namedChildren ?? [];
      if (factory === "Class") {
        const base = args[0] ? constantPath(args[0]) : null;
        if (base) {
          def.superclass = base;
          def.superclassCref = def.cref = cref;
          // `class Klass` may be open already, in a file indexed earlier.
          this.#declaredSuper.set(def, { name: base, cref });
          this.#keepSuper(this.defs.get(qualified.split("::").pop()!) ?? []);
        }
        if (base || args.length === 0) def.made = factory;
      } else if (factory === "Module") {
        def.made = factory;
      } else {
        structMembers(args, qualified, factory === "Struct");
        if (!args.some(isUnwritten)) def.made = factory;
      }
      const block = call.childForFieldName("block");
      if (!block) return;
      claimed.add(block.id);
      def.cref ??= cref;
      visitUnder(block, qualified, def, "instance", cref);
    };

    // `module_function :a, :b` and `module_function def a` copy those methods
    // to the module itself, as they are at that line. With no name DragonRuby's
    // mruby ignores it (`Util.a` raises in 7.25), so it is nothing here too.
    const moduleFunctions = (node: Node, container: string) => {
      if (
        node.type !== "call" ||
        node.childForFieldName("method")?.text !== "module_function"
      ) return;
      const recv = unwrapParens(node.childForFieldName("receiver"));
      if (recv && recv.type !== "self") return;
      for (
        const arg of node.childForFieldName("arguments")?.namedChildren ?? []
      ) {
        const name = arg?.type === "simple_symbol"
          ? arg.text.slice(1)
          : arg?.type === "method"
          ? arg.childForFieldName("name")?.text
          : undefined;
        const def = this.defs.get(name ?? "")?.findLast((d) =>
          d.uri === uri && d.kind === "method" && !d.singleton &&
          d.container === container
        );
        if (def) addDef(name!, { ...def, singleton: true });
      }
    };

    // Visits still to make, the next one last. Not a recursive visitor: the
    // tree of a long chain or below an unclosed `(` is thousands deep.
    const pending: (() => void)[] = [];
    // What the visit under way adds, in source order.
    let next: (() => void)[] = [];
    const visitUnder = (
      parent: Node,
      container: string,
      owner: Def | undefined,
      mode: Mode,
      cref: string[] = [],
    ) => {
      for (const child of childrenOf(parent)) {
        next.push(() => visit(child, container, owner, mode, cref));
      }
    };

    // `cref`: the class/module bodies around `node`, innermost first.
    // `module A::B; class C` is two bodies, `A::B` and `A::B::C`.
    const visit = (
      node: Node,
      container: string,
      owner: Def | undefined,
      mode: Mode,
      cref: string[] = [],
    ) => {
      // A `Struct.new` / `Class.new` block already visited as its class body.
      if (claimed.has(node.id)) return;
      if (
        (node.type === "class" || node.type === "module") &&
        node.childForFieldName("name")
      ) {
        const name = node.childForFieldName("name")!;
        // `class ((Bar))::Baz` and `class ((Bar)) ::Baz` reopen Bar::Baz.
        // `class ((::Out))::Item` is absolute. A call in the path is not a
        // constant, so the raw text stays.
        const { absolute, written } = splitAbsolute(
          openedPath(node) ?? name.text,
        );
        if (!written) {
          visitUnder(node, container, owner, mode, cref);
          return;
        }
        const superclass = node.type === "class"
          ? superclassPath(node) ?? undefined
          : undefined;
        const inner = absolute
          ? written
          : cref.length > 0
          ? `${cref[0]}::${written}`
          : written;
        // `module Game::Tools` is `Tools` in `Game`, like the nested form.
        const at = inner.lastIndexOf("::");
        const own = name.type === "scope_resolution"
          ? name.childForFieldName("name") ?? name
          : name;
        const def: Def = {
          uri,
          range: nodeRange(own),
          kind: node.type as Def["kind"],
          container: at < 0 ? undefined : inner.slice(0, at),
          doc: docAbove(node.startPosition.row),
          superclass,
          ...(superclass ? { superclassCref: cref } : {}),
          cref,
        };
        addDef(at < 0 ? inner : inner.slice(at + 2), def);
        // `class P < Struct.new(:x)`: the unnamed parent's members.
        const parent = superclass ? null : unwrapParens(
          node.childForFieldName("superclass")?.namedChild(0) ?? null,
        );
        const factory = factoryOf(parent);
        if (factory === "Struct" || factory === "Data") {
          const args = parent!.childForFieldName("arguments")?.namedChildren ??
            [];
          structMembers(args, inner, factory === "Struct");
          if (!args.some(isUnwritten)) def.made = factory;
        }
        visitUnder(node, inner, def, "instance", [inner, ...cref]);
        return;
      }

      if (node.type === "singleton_class") {
        const value = singletonValue(node);
        const own = value?.type === "self" && mode === "instance"
          ? container
          : namedClass(value, container, mode);
        const inside: Mode = own === null ? "skip" : "singleton";
        visitUnder(
          node,
          own ?? container,
          own === container ? owner : undefined,
          inside,
          cref,
        );
        return;
      }

      // `K.class_eval do … end` runs as the body of `K`. Constants in it stay
      // in the outer cref.
      const evals = node.type === "call" && mode !== "skip"
        ? /^(?:(class|module)|instance)_(?:eval|exec)$/.exec(
          node.childForFieldName("method")?.text ?? "",
        )
        : null;
      const block = evals && node.childForFieldName("block");
      if (block) {
        claimed.add(block.id);
        const recv = unwrapParens(node.childForFieldName("receiver"));
        const own = (!recv || recv.type === "self") && mode === "instance"
          ? container
          : recv
          ? namedClass(recv, container, mode)
          : null;
        visitUnder(node, container, owner, mode, cref);
        visitUnder(
          block,
          own ?? "",
          undefined,
          own === null ? "elsewhere" : evals[1] ? "instance" : "singleton",
          cref,
        );
        return;
      }

      if (node.type === "undef" || node.type === "call") {
        removal(node, owner, mode);
      }

      if (node.type === "method") {
        const name = node.childForFieldName("name");
        if (name && mode !== "skip") {
          addMethod(
            node,
            name,
            container,
            mode === "singleton",
            mode === "elsewhere",
          );
        }
        // `class << self` runs with `self` as the class, so a method opened
        // there stays `instance`. An instance-method body is `body`.
        const inner: Mode = mode === "singleton"
          ? "instance"
          : mode === "instance" || mode === "body"
          ? "body"
          : "skip";
        visitUnder(node, container, owner, inner, cref);
        return;
      }

      // `def self.x` is a class method only in the class body. Inside
      // `class << self`, `self` is the eigenclass. Inside a method, `def self`
      // is that object's singleton method, not the enclosing class's. `def K.x`
      // is `K`'s where that is certain (`namedClass`).
      if (
        node.type === "singleton_method" &&
        (mode === "instance" || mode === "elsewhere")
      ) {
        const name = node.childForFieldName("name");
        const object = unwrapParens(node.childForFieldName("object"));
        const own = object?.type === "self"
          ? container
          : namedClass(object, container, mode);
        if (name && own !== null) {
          addMethod(node, name, own, true, mode === "elsewhere");
        }
      }

      if (node.type === "alias" || node.type === "call") {
        namedMethod(node, container, mode);
      }

      // `include M` / `extend M` / `prepend M` recorded on the enclosing
      // namespace's Def. `self.include` / `self.extend` at class scope are the
      // same call. An instance-method body is not the class. `def self` runs
      // as the class, so its include stays. `include` inside `class << self`
      // is the singleton's include, stored as `extends`, and `prepend` there
      // goes before the class's own methods. `extend` there is neither. `extend self` publishes this module's instance methods as
      // singletons. Ruby mixes in `include A, B` as `include B; include A`,
      // so each call's names are stored last argument first.
      if (
        node.type === "call" && owner &&
        MIXINS.has(node.childForFieldName("method")?.text ?? "")
      ) {
        // `(self).include` is `self.include`. A different receiver is not.
        const recv = unwrapParens(node.childForFieldName("receiver"));
        if (!recv || recv.type === "self") {
          const kind = node.childForFieldName("method")!.text;
          const record = mode === "instance"
            ? kind
            : mode === "singleton" && kind === "include"
            ? "extend"
            : mode === "singleton" && kind === "prepend"
            ? "singletonPrepend"
            : null;
          const argsNode = node.childForFieldName("arguments");
          const args: Node[] = [];
          for (let n = 0; n < (argsNode?.namedChildCount ?? 0); n++) {
            args.push(argsNode!.namedChild(n)!);
          }
          const lead = argsNode?.previousNamedSibling;
          const names: string[] = [];
          for (let i = 0; record && i < args.length; i++) {
            // `extend (self)` and `include (Shown)` are the same calls.
            const argNode = args[i]!;
            // `include (Bar) ::Baz` is one path. The comma in
            // `include (Bar), ::Baz` keeps the two constants apart.
            const leadJoin = i === 0 && lead?.type === "ERROR"
              ? joinSpaced(lead, argNode)
              : null;
            const nextJoin = joinSpaced(argNode, args[i + 1]);
            const joined = leadJoin ?? nextJoin;
            if (joined) {
              if (nextJoin) i++;
              names.push(joined);
              continue;
            }
            const arg = unwrapParens(argNode) ?? argNode;
            if (arg.type === "self" && record === "extend") {
              // The module itself, not a constant lookup of its short name.
              // `Game::Voice` must not bind a nested `Voice`.
              if (container) names.push(container);
              continue;
            }
            // `(PathMod)::Baz` is PathMod::Baz. A call in the path is not.
            const path = constantPath(argNode);
            if (path) names.push(path);
          }
          if (names.length > 0) {
            const bag = record === "include"
              ? (owner.includes ??= [])
              : record === "prepend"
              ? (owner.prepends ??= [])
              : record === "singletonPrepend"
              ? (owner.singletonPrepends ??= [])
              : (owner.extends ??= []);
            bag.push(...names.toReversed());
          }
        }
      }

      // attr_reader :x, :y and friends define methods too. In DragonRuby
      // `attr` is `attr_accessor`, not Ruby's reader. Writers are `name=`,
      // matching `@!attribute [w]`.
      if (
        node.type === "call" && mode !== "skip" && mode !== "body" &&
        /^$|^self$/.test(
          unwrapParens(node.childForFieldName("receiver"))?.text ?? "",
        ) &&
        ATTRS.has(node.childForFieldName("method")?.text ?? "")
      ) {
        const which = node.childForFieldName("method")!.text;
        const doc = docAbove(node.startPosition.row);
        const tags = tagsOf(doc);
        const argsNode = node.childForFieldName("arguments");
        const args: Node[] = [];
        for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
          args.push(argsNode!.namedChild(i)!);
        }
        const addAttr = (methodName: string, arg: Node) => {
          addDef(methodName, {
            uri,
            range: nodeRange(arg),
            kind: "method",
            name: methodName,
            container: container || undefined,
            doc,
            ...(tags ? { tags } : {}),
            ...(mode === "singleton" ? { singleton: true } : {}),
            ...(mode === "elsewhere" ? { elsewhere: true } : {}),
            ...(methodName.endsWith("=")
              ? {
                rubyParams: [{
                  name: methodName.slice(0, -1),
                  label: methodName.slice(0, -1),
                }],
              }
              : {}),
          });
        };
        for (const arg of args) {
          const attrName = arg.type === "identifier" ? null : literalName(arg);
          if (!attrName) continue;
          const reader = which !== "attr_writer";
          const writer = which !== "attr_reader";
          if (reader) addAttr(attrName, arg);
          if (writer) addAttr(`${attrName}=`, arg);
        }
      }

      // `MAX = 3`, `Point = Struct.new(...)`, `A, B = 1, 2` and `MAX ||= 3` in
      // a namespace body or at top level define constants there. Ruby rejects
      // one in a method body.
      if (
        (node.type === "assignment" || node.type === "operator_assignment") &&
        (mode === "instance" || mode === "elsewhere")
      ) {
        const left = node.childForFieldName("left");
        const targets = left?.type === "left_assignment_list"
          ? left.namedChildren
          : [left];
        for (const target of targets) {
          const nameNode = target?.type === "scope_resolution"
            ? target.childForFieldName("name")
            : target;
          const path = nameNode?.type === "constant"
            ? constantPath(target)
            : null;
          if (!path) continue;
          const { absolute, written } = splitAbsolute(path);
          const scope = written.split("::").slice(0, -1).join("::");
          const owner = absolute
            ? scope
            : [cref[0], scope].filter(Boolean).join("::");
          const def: Def = {
            uri,
            range: nodeRange(nameNode!),
            kind: "constant",
            container: owner || undefined,
            doc: docAbove(node.startPosition.row),
          };
          if (scope && !absolute && cref.length > 0) {
            this.#paths.set(def, { scope, cref });
          }
          addDef(nameNode!.text, def);
          if (node.type === "assignment" && targets.length === 1) {
            const qualified = [owner, nameNode!.text].filter(Boolean)
              .join("::");
            classFactory(node.childForFieldName("right"), qualified, def, cref);
          }
        }
      }

      if (node.type === "assignment" || node.type === "operator_assignment") {
        const tag = parseTypeTag(docAbove(node.startPosition.row) ?? "");
        if (tag) {
          const map = this.#typeTags.get(uri) ?? new Map();
          map.set(node.startPosition.row, tag);
          this.#typeTags.set(uri, map);
        }
      }

      visitUnder(node, container, owner, mode, cref);
      if (
        mode === "instance" && owner?.kind === "module" && node.type === "call"
      ) {
        next.push(() => moduleFunctions(node, container));
      }
    };
    pending.push(() => visit(tree.rootNode, "", undefined, "instance"));
    for (let run = pending.pop(); run; run = pending.pop()) {
      try {
        run();
      } catch (error) {
        // One statement that cannot be read must not cost the file the rest.
        console.error(`drenv-lsp: could not index part of ${uri}:`, error);
      }
      while (next.length > 0) pending.push(next.pop()!);
    }
    this.#indexDirectives(uri, lines, tree, addDef);
    this.#placePaths();
    return tree;
  }

  /** Applies ranged `didChange` edits to the stored text, then re-indexes the
   * file. The def index has no incremental form, so the whole new tree is
   * re-visited (via indexFile) — cheap next to the parse. Falls back to
   * treating the uri as empty when it has no stored buffer yet. */
  applyEdits(uri: string, changes: ContentChange[]): Tree {
    let text = this.#fileText.get(uri) ?? "";
    let typing: Pos | null = null;
    for (const change of changes) {
      if (change.range === undefined) {
        text = change.text;
        typing = null;
        continue;
      }
      const start = offsetAt(text, change.range.start);
      const end = offsetAt(text, change.range.end);
      text = text.slice(0, start) + change.text + text.slice(end);
      const lines = change.text.split("\n");
      const last = lines.at(-1)!.length;
      const { line, character } = change.range.start;
      typing = {
        line: line + lines.length - 1,
        character: lines.length === 1 ? character + last : last,
      };
    }
    const tree = this.indexFile(uri, text);
    this.typing = typing && { uri, pos: typing };
    return tree;
  }

  removeFile(uri: string): void {
    this.generation++;
    this.#dropDefs(uri);
    this.#fileText.delete(uri);
    this.#fileTree.get(uri)?.delete();
    this.#fileTree.delete(uri);
    this.#parseErrors.delete(uri);
  }

  async scan(roots: string[], indexedRoots: Set<string>): Promise<void> {
    // Vendored packages are indexed separately (below) with twin-skips, so the
    // whole-tree walks must exclude them.
    const skipVendor = SKIP_VENDOR;
    const seen = new Set<string>();
    const skipped = new Set<string>();
    for (const root of roots) {
      // All Ruby under `mygame/` — app/, lib/, and whatever layout the project
      // chose — not just mygame/app. `app`/`lib` at the root cover library
      // repos and the case where mygame/ itself is opened as the workspace.
      for (const sub of ["mygame", "app", "lib"]) {
        await this.#indexTree(join(root, sub), seen, skipVendor);
      }

      for (const base of [join(root, "mygame"), root]) {
        const vendor = join(base, "vendor");
        let entries: Deno.DirEntry[];
        try {
          entries = await Array.fromAsync(Deno.readDir(vendor));
        } catch {
          continue;
        }

        const skips = await vendorSkips(base, indexedRoots);
        for (const entry of entries) {
          if (!entry.isDirectory) continue;
          const dir = join(vendor, entry.name);
          if (skips.has(entry.name)) {
            skipped.add(dir);
            continue;
          }
          await this.#indexTree(dir, seen);
        }
      }
    }
    for (const uri of this.#scanned) {
      if (seen.has(uri)) continue;
      if (await this.#droppedByScan(uri, skipped)) this.removeFile(uri);
    }
    const next = new Set(seen);
    for (const uri of this.#scanned) {
      if (this.#fileText.has(uri)) next.add(uri);
    }
    this.#scanned = next;
  }

  /** Indexes a file read from disk outside `scan` (a watch event, a closed
   * buffer). A later scan drops it like one it found itself. */
  indexFromDisk(uri: string, text: string): void {
    this.indexFile(uri, text);
    this.#scanned.add(uri);
  }

  /** Whether `scan` would index this file as it is on disk now: a `.rb` in a
   * scanned tree, outside a vendored twin. Document sync and watch events ask
   * this before they put a file they read from disk into the index. */
  async wouldScan(
    uri: string,
    roots: string[],
    indexedRoots: Set<string>,
  ): Promise<boolean> {
    let path: string;
    try {
      path = fromFileUrl(uri);
    } catch {
      return false;
    }
    if (!path.endsWith(".rb")) return false;
    const inside = (dir: string) => {
      const rel = relative(dir, path);
      return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)
        ? rel
        : null;
    };
    for (const root of roots) {
      for (const sub of ["mygame", "app", "lib"]) {
        if (
          inside(join(root, sub)) && !SKIP_VENDOR.some((re) => re.test(path))
        ) {
          return true;
        }
      }
      for (const base of [join(root, "mygame"), root]) {
        const rel = inside(join(base, "vendor"));
        const parts = rel?.split(SEPARATOR_PATTERN) ?? [];
        if (parts.length < 2) continue;
        const skips = await vendorSkips(base, indexedRoots, false);
        if (!skips.has(parts[0])) return true;
      }
    }
    return false;
  }

  /** A previously scanned file is gone, or it sits in a vendor twin this scan
   * started skipping. */
  async #droppedByScan(uri: string, skipped: Set<string>): Promise<boolean> {
    let path: string;
    try {
      path = fromFileUrl(uri);
    } catch {
      return false;
    }
    for (const dir of skipped) {
      const rel = relative(dir, path);
      if (rel !== "" && !rel.startsWith("..") && !rel.startsWith("/")) {
        return true;
      }
    }
    try {
      return !(await Deno.stat(path)).isFile;
    } catch {
      return true;
    }
  }

  #dropDefs(uri: string): void {
    for (const [name, locs] of this.defs) {
      const kept = locs.filter((loc) => loc.uri !== uri);
      if (kept.length > 0) {
        this.defs.set(name, kept);
        this.#keepSuper(kept);
      } else this.defs.delete(name);
    }
    this.#typeTags.delete(uri);
    for (const def of this.#paths.keys()) {
      if (def.uri === uri) this.#paths.delete(def);
    }
    this.#placePaths();
  }

  /** `Config::MAX = 1` in `module Game` is in `Game::Config` when there is one,
   * else in `::Config`. Any file may define or drop either. */
  #placePaths(): void {
    const exists = (qualified: string) => {
      const at = qualified.lastIndexOf("::");
      const container = at < 0 ? "" : qualified.slice(0, at);
      return this.defs.get(at < 0 ? qualified : qualified.slice(at + 2))
        ?.some((d) =>
          d.kind && d.kind !== "method" && (d.container ?? "") === container
        );
    };
    for (const [def, { scope, cref }] of this.#paths) {
      const first = scope.split("::")[0];
      const body = cref.find((c) => exists(`${c}::${first}`)) ??
        (exists(first) ? "" : cref[0]);
      def.container = body ? `${body}::${scope}` : scope;
    }
  }

  /** The first class def is what lookup reads. Give it the earliest written
   * superclass when it has none. Never overwrite one that was written. */
  #keepSuper(list: Def[]): void {
    const groups = new Map<string, Def[]>();
    for (const loc of list) {
      // `Klass = Class.new(Base)` is an opening of `Klass` too.
      if (loc.kind !== "class" && !this.#declaredSuper.has(loc)) continue;
      const key = loc.container ?? "";
      const group = groups.get(key) ?? [];
      group.push(loc);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      const first = group[0];
      if (!first || this.#declaredSuper.has(first)) continue;
      let winner: { name: string; cref: string[] } | undefined;
      for (const loc of group) {
        const declared = this.#declaredSuper.get(loc);
        if (declared) {
          winner = declared;
          break;
        }
      }
      if (winner) {
        first.superclass = winner.name;
        first.superclassCref = winner.cref;
      } else {
        delete first.superclass;
        delete first.superclassCref;
      }
    }
  }

  /** `@!method` and `@!attribute` in a class or module body become defs.
   * Indented tag lines belong to the directive above them. */
  #indexDirectives(
    uri: string,
    lines: string[],
    tree: Tree,
    addDef: (name: string, loc: Def) => void,
  ): void {
    const scopeAt = (
      line: number,
      column: number,
    ): { container: string; singleton: boolean } | null => {
      let node: Node | null = tree.rootNode.descendantForPosition({
        row: line,
        column,
      });
      const parts: string[] = [];
      let eigen = 0;
      let foreign = false;
      let inMethod = false;
      let rooted = false;
      for (let p: Node | null = node; p; p = p.parent) {
        if (p.type === "method" || p.type === "singleton_method") {
          if (!rooted) inMethod = true;
        }
        if (p.type === "singleton_class") {
          if (rooted) continue;
          if (singletonValue(p)?.type !== "self") foreign = true;
          else eigen++;
        } else if (p.type === "class" || p.type === "module") {
          if (rooted) continue;
          const raw = p.childForFieldName("name")?.text;
          if (!raw) continue;
          const { absolute, written } = splitAbsolute(raw);
          if (!written) continue;
          parts.unshift(written);
          if (absolute) rooted = true;
        }
      }
      if (inMethod || foreign || eigen > 1 || parts.length === 0) return null;
      return { container: parts.join("::"), singleton: eigen === 1 };
    };

    const flush = (rows: { text: string; line: number }[]) => {
      if (!rows.some((r) => /^@!(method|attribute)\b/.test(r.text))) return;
      const hash = lines[rows[0].line].indexOf("#");
      const scope = scopeAt(rows[0].line, Math.max(0, hash));
      if (!scope) return;
      let cur: {
        kind: "method" | "attribute";
        header: string;
        body: string[];
        line: number;
      } | null = null;
      const emit = () => {
        if (!cur) return;
        const doc = cur.body.join("\n").replace(/\n+$/, "") || undefined;
        const tags = tagsOf(doc);
        const base = {
          uri,
          kind: "method" as const,
          container: scope.container,
          doc,
          ...(tags ? { tags } : {}),
          ...(scope.singleton ? { singleton: true } : {}),
        };
        const raw = lines[cur.line];
        if (cur.kind === "method") {
          const sig = parseSignature(cur.header);
          if (!sig) return;
          const at = raw.indexOf(sig.name);
          if (at < 0) return;
          addDef(sig.name, {
            ...base,
            name: sig.name,
            range: {
              start: { line: cur.line, character: at },
              end: { line: cur.line, character: at + sig.name.length },
            },
            rubyParams: sig.params.map(({ name, label }) => ({ name, label })),
          });
          return;
        }
        const attr = cur.header.match(/^(?:\[(r|w|rw)\]\s+)?([A-Za-z_]\w*)$/);
        if (!attr) return;
        const mode = attr[1] ?? "rw";
        const name = attr[2];
        const at = raw.lastIndexOf(name);
        if (at < 0) return;
        const range = {
          start: { line: cur.line, character: at },
          end: { line: cur.line, character: at + name.length },
        };
        const names = mode === "r"
          ? [name]
          : mode === "w"
          ? [`${name}=`]
          : [name, `${name}=`];
        for (const methodName of names) {
          addDef(methodName, {
            ...base,
            name: methodName,
            range,
            ...(methodName.endsWith("=")
              ? {
                rubyParams: [{
                  name: methodName.slice(0, -1),
                  label: methodName.slice(0, -1),
                }],
              }
              : {}),
          });
        }
      };
      for (const row of rows) {
        const head = row.text.match(/^@!(method|attribute)\b\s*(.*)$/);
        if (head) {
          emit();
          cur = {
            kind: head[1] as "method" | "attribute",
            header: head[2].trim(),
            body: [],
            line: row.line,
          };
          continue;
        }
        if (cur && (row.text.startsWith("  ") || row.text.trim() === "")) {
          cur.body.push(row.text.startsWith("  ") ? row.text.slice(2) : "");
        }
      }
      emit();
    };

    let rows: { text: string; line: number }[] = [];
    const close = () => {
      if (rows.length) flush(rows);
      rows = [];
    };
    for (let r = 0; r < lines.length; r++) {
      const trimmed = lines[r].trim();
      if (trimmed.startsWith("#")) {
        rows.push({ text: trimmed.replace(/^#[ ]?/, ""), line: r });
      } else close();
    }
    close();
  }

  /** A missing or unreadable directory, or a `.rb` that cannot be read or
   * indexed (an editor lock symlink), skips only itself. */
  async #indexTree(
    dir: string,
    seen: Set<string>,
    skip: RegExp[] = [],
  ): Promise<void> {
    let entries: Deno.DirEntry[];
    try {
      entries = await Array.fromAsync(Deno.readDir(dir));
    } catch {
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      if (skip.some((re) => re.test(path))) continue;
      // Symlinked directories are not followed, as with `walk`.
      if (entry.isDirectory) {
        await this.#indexTree(path, seen, skip);
        continue;
      }
      if (!entry.name.endsWith(".rb")) continue;
      const uri = canonicalUri(toFileUrl(path).href);
      try {
        this.indexFile(uri, await Deno.readTextFile(path));
        seen.add(uri);
      } catch (error) {
        this.removeFile(uri);
        console.error(`drenv-lsp: skipped ${path}:`, error);
      }
    }
  }
}

const hasProjectMarker = async (dir: string): Promise<boolean> => {
  for (const marker of ["dragonruby", "dragonruby.exe", "mygame"]) {
    try {
      const stat = await Deno.stat(join(dir, marker));
      // `mygame` is the game directory. A file of that name is not a project.
      // `dragonruby` and `dragonruby.exe` are the engine binaries.
      if (marker === "mygame" ? stat.isDirectory : true) return true;
    } catch {
      // keep looking
    }
  }
  return false;
};

/**
 * DragonRuby project directories within the workspace: the root itself, or
 * any direct child (monorepos keep the game one level down, e.g.
 * conjuration/demo). A drenv library repo (root drenv.toml) counts too — its
 * lib/ deserves indexing and engine intelligence without a game directory.
 */
export const detectProjectDirs = async (root: string): Promise<string[]> => {
  const dirs: string[] = [];
  if (await hasProjectMarker(root)) dirs.push(root);

  try {
    for await (const entry of Deno.readDir(root)) {
      if (!entry.isDirectory || entry.name.startsWith(".")) continue;
      const child = join(root, entry.name);
      if (await hasProjectMarker(child)) dirs.push(child);
    }
  } catch {
    // unreadable root
  }

  if (!dirs.includes(root)) {
    try {
      await Deno.stat(join(root, "drenv.toml"));
      dirs.push(root);
    } catch {
      // not a library repo either
    }
  }

  return dirs;
};

/**
 * A DragonRuby engine that ships inside the workspace — the standard layout
 * where the engine zip is unpacked and the game lives in `mygame/` beside
 * `docs/oss/dragon/` and `docs/api/`. Returns the engine directory (the one
 * containing `docs/`) or null. Checked before drenv-managed versions so a
 * project opened in its own engine folder gets version-matched intelligence
 * even when drenv manages no copy of that version.
 */
export const detectWorkspaceEngine = async (
  root: string,
  projectDirs: string[],
): Promise<string | null> => {
  const candidates = new Set<string>();
  // The engine dir is the workspace root (game in mygame/), or one level up
  // when the game directory itself was opened (root is .../<engine>/mygame).
  for (const d of [root, ...projectDirs]) {
    candidates.add(d);
    candidates.add(dirname(d));
  }
  for (const dir of candidates) {
    try {
      const s = await Deno.stat(join(dir, "docs", "oss", "dragon"));
      if (s.isDirectory) return dir;
    } catch {
      // no engine here
    }
  }
  return null;
};

/**
 * Vendored packages whose `path:` source resolves to another indexed project
 * root are twins of workspace source (the vendored copy is a build artifact —
 * drenv re-syncs it from the source). Skip them so definitions point at the
 * one true copy, the one that's safe to edit.
 */
export const vendorSkips = async (
  base: string,
  indexedRoots: Set<string>,
  log = true,
): Promise<Set<string>> => {
  const skips = new Set<string>();
  const lock = await readLock(join(base, "drenv.lock")).catch(() => null);

  for (const dep of lock?.dependencies ?? []) {
    if (!dep.source.startsWith("path:")) continue;
    const source = resolve(base, dep.source.slice("path:".length));
    if (indexedRoots.has(source)) {
      skips.add(dep.name);
      if (!log) continue;
      console.error(
        `drenv-lsp: '${dep.name}' vendored from workspace source ${source} — indexing the source only`,
      );
    }
  }
  return skips;
};
