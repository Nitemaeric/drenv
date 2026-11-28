import { walk } from "@std/fs";
import { dirname, join, resolve, toFileUrl } from "@std/path";

import { readLock } from "../../utils/lockfile.ts";
import { extractParams, nodeRange } from "./analyze.ts";
import { type Node, Ruby, type Tree } from "./ruby.ts";
import type { Def, Pos } from "./types.ts";
import { parseSignature, parseTypeTag, tagsOf } from "./yard.ts";

/** A single `textDocument/didChange` edit. A ranged edit patches the stored
 * text; a change with no `range` is a full-document replacement. */
export type ContentChange = { range?: { start: Pos; end: Pos }; text: string };

/** UTF-16 offset of an LSP position within `text`. LSP characters are UTF-16
 * code units, which is exactly JS string indexing, so no re-encoding needed. */
const offsetAt = (text: string, pos: Pos): number => {
  let lineStart = 0;
  for (let line = 0; line < pos.line; line++) {
    const nl = text.indexOf("\n", lineStart);
    if (nl === -1) return text.length;
    lineStart = nl + 1;
  }
  const nextNl = text.indexOf("\n", lineStart);
  const lineEnd = nextNl === -1 ? text.length : nextNl;
  return Math.min(lineStart + pos.character, lineEnd);
};

export class Workspace {
  readonly defs = new Map<string, Def[]>();
  generation = 0;

  #ruby: Ruby;
  #fileText = new Map<string, string>();
  #fileTree = new Map<string, Tree>();
  /** `@type` on the assignment that starts at this line. */
  #typeTags = new Map<string, Map<number, { name?: string; type: string }>>();

  constructor(ruby: Ruby) {
    this.#ruby = ruby;
  }

  fileText(uri: string): string | undefined {
    return this.#fileText.get(uri);
  }

  fileTree(uri: string): Tree | undefined {
    return this.#fileTree.get(uri);
  }

  fileUris(): Iterable<string> {
    return this.#fileText.keys();
  }

  /** `@type` attached to the assignment on this line, if the comment names it
   * or names no variable. */
  typeTag(uri: string, line: number): { name?: string; type: string } | null {
    return this.#typeTags.get(uri)?.get(line) ?? null;
  }

  indexFile(uri: string, text: string): Tree {
    this.generation++;
    this.#fileText.set(uri, text);
    const tree = this.#ruby.parse(text);
    this.#fileTree.set(uri, tree);
    const lines = text.split("\n");

    this.#dropDefs(uri);

    // Comments aren't reliably tree siblings of the def they document (a
    // class's doc block can attach to the enclosing module node), so walk
    // raw lines upward instead.
    const docAbove = (row: number): string | undefined => {
      const docLines: string[] = [];
      for (let r = row - 1; r >= 0; r--) {
        const trimmed = lines[r].trim();
        if (!trimmed.startsWith("#")) break;
        docLines.unshift(trimmed.replace(/^#[ ]?/, ""));
      }
      return docLines.length > 0 ? docLines.join("\n") : undefined;
    };

    const addDef = (name: string, loc: Def) => {
      const list = this.defs.get(name) ?? [];
      list.push(loc);
      this.defs.set(name, list);
    };

    const ATTRS = new Set(["attr_reader", "attr_writer", "attr_accessor"]);

    // `instance`: class or module body. `singleton`: one `class << self` in
    // that body, so a plain `def` is a class method. `body`: inside a method
    // — a nested plain `def` is still an instance method, but `class << self`
    // and `def self` belong to the receiver at runtime, not this class.
    // `skip`: eigen-of-eigen, `class << other`, `def self` inside
    // `class << self`, or an eigenclass opened from a method body.
    type Mode = "instance" | "singleton" | "body" | "skip";

    const addMethod = (
      method: Node,
      name: Node,
      container: string,
      singleton: boolean,
    ) => {
      const doc = docAbove(method.startPosition.row);
      const tags = tagsOf(doc);
      addDef(name.text, {
        uri,
        range: nodeRange(name),
        kind: "method",
        name: name.text,
        container: container || undefined,
        doc,
        rubyParams: extractParams(method).map(({ name: n, label }) => ({
          name: n,
          label,
        })),
        ...(tags ? { tags } : {}),
        ...(singleton ? { singleton: true } : {}),
      });
    };

    const visit = (
      node: Node,
      container: string,
      owner: Def | undefined,
      mode: Mode,
    ) => {
      if (
        (node.type === "class" || node.type === "module") &&
        node.childForFieldName("name")
      ) {
        const name = node.childForFieldName("name")!;
        const def: Def = {
          uri,
          range: nodeRange(name),
          kind: node.type as Def["kind"],
          container: container || undefined,
          doc: docAbove(node.startPosition.row),
          superclass: node.type === "class"
            ? node.childForFieldName("superclass")?.namedChild(0)?.text
            : undefined,
        };
        addDef(name.text, def);
        const inner = container ? `${container}::${name.text}` : name.text;
        for (let i = 0; i < node.namedChildCount; i++) {
          visit(node.namedChild(i)!, inner, def, "instance");
        }
        return;
      }

      if (node.type === "singleton_class") {
        const next: Mode = node.namedChild(0)?.type === "self" &&
            mode === "instance"
          ? "singleton"
          : "skip";
        for (let i = 0; i < node.namedChildCount; i++) {
          visit(node.namedChild(i)!, container, owner, next);
        }
        return;
      }

      if (node.type === "method") {
        const name = node.childForFieldName("name");
        if (name && mode !== "skip") {
          addMethod(node, name, container, mode === "singleton");
        }
        // `class << self` runs with `self` as the class, so a method opened
        // there stays `instance`. An instance-method body is `body`.
        const inner: Mode = mode === "singleton"
          ? "instance"
          : mode === "instance" || mode === "body"
          ? "body"
          : "skip";
        for (let i = 0; i < node.namedChildCount; i++) {
          visit(node.namedChild(i)!, container, owner, inner);
        }
        return;
      }

      // `def self.x` is a class method only in the class body. Inside
      // `class << self`, `self` is the eigenclass. A non-`self` receiver
      // is not this namespace. Inside a method, `def self` is that object's
      // singleton method, not the enclosing class's.
      if (
        node.type === "singleton_method" &&
        node.childForFieldName("object")?.type === "self" &&
        mode === "instance"
      ) {
        const name = node.childForFieldName("name");
        if (name) addMethod(node, name, container, true);
      }

      // `include M` / `extend M` recorded on the enclosing namespace's Def.
      // `include` mixes instance methods in; `extend` mixes a module's
      // instance methods in as the class's singleton methods. `include` inside
      // `class << self` is the singleton's include, stored as `extends`.
      // `extend` there is not the class's `extend`.
      if (
        node.type === "call" && !node.childForFieldName("receiver") && owner &&
        (node.childForFieldName("method")?.text === "include" ||
          node.childForFieldName("method")?.text === "extend")
      ) {
        const kind = node.childForFieldName("method")!.text;
        const record = mode === "instance" || mode === "body"
          ? kind
          : mode === "singleton" && kind === "include"
          ? "extend"
          : null;
        const argsNode = node.childForFieldName("arguments");
        for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
          const arg = argsNode!.namedChild(i)!;
          if (arg.type !== "constant" && arg.type !== "scope_resolution") {
            continue;
          }
          if (!record) continue;
          const bag = record === "include"
            ? (owner.includes ??= [])
            : (owner.extends ??= []);
          bag.push(arg.text);
        }
      }

      // attr_reader :x, :y and friends define methods too.
      if (
        node.type === "call" && !node.childForFieldName("receiver") &&
        mode !== "skip" &&
        ATTRS.has(node.childForFieldName("method")?.text ?? "")
      ) {
        const doc = docAbove(node.startPosition.row);
        const argsNode = node.childForFieldName("arguments");
        for (let i = 0; i < (argsNode?.namedChildCount ?? 0); i++) {
          const arg = argsNode!.namedChild(i)!;
          if (arg.type !== "simple_symbol") continue;
          const attrName = arg.text.slice(1);
          const tags = tagsOf(doc);
          addDef(attrName, {
            uri,
            range: nodeRange(arg),
            kind: "method",
            name: attrName,
            container: container || undefined,
            doc,
            ...(tags ? { tags } : {}),
            ...(mode === "singleton" ? { singleton: true } : {}),
          });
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

      for (let i = 0; i < node.namedChildCount; i++) {
        visit(node.namedChild(i)!, container, owner, mode);
      }
    };
    visit(tree.rootNode, "", undefined, "instance");
    this.#indexDirectives(uri, lines, tree, addDef);
    return tree;
  }

  /** Applies ranged `didChange` edits to the stored text, then re-indexes the
   * file. The def index has no incremental form, so the whole new tree is
   * re-visited (via indexFile) — cheap next to the parse. Falls back to
   * treating the uri as empty when it has no stored buffer yet. */
  applyEdits(uri: string, changes: ContentChange[]): Tree {
    let text = this.#fileText.get(uri) ?? "";
    for (const change of changes) {
      if (change.range === undefined) {
        text = change.text;
        continue;
      }
      const start = offsetAt(text, change.range.start);
      const end = offsetAt(text, change.range.end);
      text = text.slice(0, start) + change.text + text.slice(end);
    }
    return this.indexFile(uri, text);
  }

  removeFile(uri: string): void {
    this.generation++;
    this.#dropDefs(uri);
    this.#fileText.delete(uri);
    this.#fileTree.delete(uri);
  }

  async scan(roots: string[], indexedRoots: Set<string>): Promise<void> {
    // Vendored packages are indexed separately (below) with twin-skips, so the
    // whole-tree walks must exclude them.
    const skipVendor = [/[/\\]vendor[/\\]/];
    for (const root of roots) {
      // All Ruby under `mygame/` — app/, lib/, and whatever layout the project
      // chose — not just mygame/app. `app`/`lib` at the root cover library
      // repos and the case where mygame/ itself is opened as the workspace.
      for (const sub of ["mygame", "app", "lib"]) {
        await this.#indexTree(join(root, sub), skipVendor);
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
          if (entry.isDirectory && !skips.has(entry.name)) {
            await this.#indexTree(join(vendor, entry.name));
          }
        }
      }
    }
  }

  #dropDefs(uri: string): void {
    for (const [name, locs] of this.defs) {
      const kept = locs.filter((loc) => loc.uri !== uri);
      if (kept.length > 0) this.defs.set(name, kept);
      else this.defs.delete(name);
    }
    this.#typeTags.delete(uri);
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
      for (let p: Node | null = node; p; p = p.parent) {
        if (p.type === "method" || p.type === "singleton_method") {
          inMethod = true;
        }
        if (p.type === "singleton_class") {
          if (p.namedChild(0)?.type !== "self") foreign = true;
          else eigen++;
        } else if (p.type === "class" || p.type === "module") {
          const name = p.childForFieldName("name")?.text;
          if (name) parts.unshift(name);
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

  async #indexTree(dir: string, skip: RegExp[] = []): Promise<void> {
    try {
      for await (
        const entry of walk(dir, { exts: [".rb"], includeDirs: false, skip })
      ) {
        this.indexFile(
          toFileUrl(entry.path).href,
          await Deno.readTextFile(entry.path),
        );
      }
    } catch {
      // Directory doesn't exist in this project shape — fine.
    }
  }
}

const hasProjectMarker = async (dir: string): Promise<boolean> => {
  for (const marker of ["dragonruby", "dragonruby.exe", "mygame"]) {
    try {
      await Deno.stat(join(dir, marker));
      return true;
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
): Promise<Set<string>> => {
  const skips = new Set<string>();
  const lock = await readLock(join(base, "drenv.lock")).catch(() => null);

  for (const dep of lock?.dependencies ?? []) {
    if (!dep.source.startsWith("path:")) continue;
    const source = resolve(base, dep.source.slice("path:".length));
    if (indexedRoots.has(source)) {
      skips.add(dep.name);
      console.error(
        `drenv-lsp: '${dep.name}' vendored from workspace source ${source} — indexing the source only`,
      );
    }
  }
  return skips;
};
