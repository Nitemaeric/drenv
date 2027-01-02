# drenv lsp — production architecture contract

This is the binding contract for modularizing the spike into production modules.
`lsp/server.ts` is a thin entry, not an ~1,800-line spike. Implementers extract
logic from the spike — behavior must not drift. The end-to-end lock is
`lsp/client-test.ts` (65 checks):
`deno run -A lsp/client-test.ts deno run -A
main.ts lsp` must print
`ALL CHECKS PASSED` when integration completes.

## Ground rules

- Deno 2.x. Imports: `@std/*` via the root import map; tree-sitter as
  `npm:web-tree-sitter@0.25.3` (same as the spike).
- Tests are colocated `<module>.test.ts` (repo convention — see
  `utils/*.test.ts`), run by CI's `deno test -A --unstable-kv` on 4 platforms:
  **no test may depend on a real DragonRuby install, the network, or this
  machine's paths**. Synthesize fixtures in temp dirs; use forward slashes via
  `@std/path` joins.
- stdout of the LSP process is protocol-pure. All logging goes to stderr
  (`console.error`).
- Comments: sparse. Only non-obvious constraints; never narration. Density in
  the spike is the ceiling, not the floor.
- Module-level mutable state is banned. State lives in the classes below and is
  wired together in `server.ts`.

## Layout and dependency edges

```
lsp/
  server.ts            entry (rewritten LAST, in integration)
  client-test.ts       behavior lock (do not modify)
  vendor/*.wasm        embedded grammars (do not modify)
  src/
    types.ts           shared types (no imports from src/)
    ruby.ts            tree-sitter lifecycle          → repair, types
    repair.ts          repair of half-typed text      → ruby (types only)
    protocol.ts        JSON-RPC framing               → types
    analyze.ts         pure tree analysis             → ruby, types
    workspace.ts       workspace index                → ruby, analyze, types
    resolve.ts         name/local/context resolution  → workspace, chain, ruby, types
    chain.ts           what an `args.*` path is       → workspace, resolve, ruby
    flow.ts            which writes reach a read  → resolve, ruby
    yard.ts            doc rendering                  → types (ConstResolver)
    engine.ts          engine-index facade (EngineIndex) → engine/*, ruby, analyze, types
    engine/            (P2 split — see Fleet contracts)
      args_tree.ts     args.* chain tree from docs/api/*.md
      surface.ts       members of the engine's classes from docs/oss/dragon/**/*.rb
      modules.ts       Geometry/Easing from docs/oss/dragon/*.rb + md enrichment
      core.ts          CORE_BASELINE (mruby exception) + DR core-class extensions
      md.ts            md heading/fence parsing, doc-only signature extraction
    perf.ts            pure perf-rule fns + tick call-graph (P3)  → analyze, resolve, types
    handlers/
      ctx.ts           shared handler context         → workspace, resolve, yard, engine, types
      completion.ts    → workspace, resolve, yard, engine
      hover.ts         → workspace, resolve, yard, engine
      navigation.ts    → workspace, resolve, analyze
      signature.ts     → workspace, engine
      diagnostics.ts   → workspace, engine, analyze, resolve, perf
      additions.ts     methods a class gets outside its body → resolve, analyze
      engine-receiver.ts  "is this receiver the engine chain X" → resolve
      reach.ts         the project's defs `recv.word` reaches → resolve
      manifest.ts      drenv.toml diagnostics + completion (P3) → utils/manifest (repo)
```

No cycles but two: `chain.ts` and `flow.ts` each call `resolve.ts` and back,
never at load time. `yard.ts` depends only on the `ConstResolver` interface from
`types.ts`, never on `resolve.ts`.

## Module contracts

### types.ts

```ts
export type Pos = { line: number; character: number };
export type Range = { start: Pos; end: Pos };
export type Loc = { uri: string; range: Range };
/** A workspace definition. */
export type Def = Loc & {
  container?: string; // enclosing namespace, "Conjuration::Animation"
  kind?: "method" | "class" | "module";
  doc?: string; // raw comment block, rendered lazily
  /** Method name. Set on method defs so inheritance can match without the map key. */
  name?: string;
  /** Parameters as written on the def or on an `@!method` signature. */
  rubyParams?: { name: string; label: string }[];
  /** YARD tags parsed once at index time. Absent when the comment has none. */
  tags?: YardTags;
  superclass?: string; // as written at the class site
  superclassCref?: string[]; // bodies around the class that wrote `superclass`
  cref?: string[]; // class/module: bodies around this opening, innermost first
  singleton?: boolean; // P3: `def self.x` — display `Class.x`, not `Class#x`
  includes?: string[]; // `include X` names as written, in Ruby's mix-in order:
  //                       `include A, B` is stored `B`, `A` (`include B; include A`)
  extends?: string[]; // `extend X`, ordered like `includes`
  prepends?: string[]; // `prepend X`, ordered like `includes`
  removed?: {…}[]; // `undef_method` / `remove_method` names in this body
  elsewhere?: boolean; // in a block that runs in a class that is not certain
  singletonPrepends?: string[]; // `prepend X` inside `class << self`
  made?: "Struct" | "Data" | "Class" | "Module"; // by `X = Struct.new(:a)` etc.
};
export type Param = {
  label: string;
  name: string;
  kind: "required" | "optional" | "rest" | "keyword" | "keyword_optional";
  shape?: string[];
};
export type ApiEntry = {
  label: string;
  doc: string;
  params?: Param[];
  signature?: string;
};
export interface ConstResolver {
  resolveConst(path: string, container: string): Def | null;
  resolveConstName(path: string, container: string): string | null;
}
```

### ruby.ts

```ts
export class Ruby {
  /** Loads both wasm blobs from ../vendor as BYTES (deno compile --include
   * compatibility — never Language.load(path)). */
  static async init(): Promise<Ruby>;
  /** The caller owns the tree and must `delete()` it. */
  parse(text: string): Tree;
  /** Size of the WASM heap, where trees live. It never shrinks. */
  static heapBytes(): number;
  /** The tree the index and the handlers use. Half-typed text is repaired
   * before parsing when the plain tree lost the structure around it: text is
   * blanked with spaces, or a closer is added at the end of a line. Rows and
   * columns of real text are unchanged. */
  parseRepaired(text: string): Tree;
  /** What `parseRepaired` changed for this tree, in real-text positions. */
  repairs(tree: Tree): readonly Repair[];
}
/** `blank`: `token` is real text from `start` to `end`, spaces in the tree.
 * `insert`: `token` (`)`, `] )`, `end`) was added after the last character of
 * line `end.line`; `start` to `end` is the code on that line. */
export type Repair = {
  kind: "blank" | "insert";
  token: string;
  start: { line: number; character: number };
  end: { line: number; character: number };
};
export type { Node, Tree } from "npm:web-tree-sitter@0.25.3";
```

**Tree lifetime.** A `Tree` lives on the WASM heap, which the garbage collector
does not see and which stops growing at 2 GB: about 2 MB per 1,500-line file.
Whoever gets a tree from `parse` / `parseRepaired` calls `tree.delete()` when it
is done. `Workspace` owns the tree of each file and frees it when the file is
indexed again or removed, so a tree from `fileTree` or `indexFile`, and every
node of it, is valid only until the next `indexFile` / `removeFile` of that uri.
Handlers are synchronous and ask `fileTree` afresh on every request; nothing
keeps a node across requests (`Def` holds ranges, not nodes). No `Query` or
`TreeCursor` is used.

A tree is as deep as the text makes it: a level per term of `a + b + …`, one per
statement below an unclosed `(`. The index, the diagnostics, the repair and the
scope scans therefore use `walk` (`walk.ts`, an explicit stack), not a visitor
that calls itself. A statement the indexer or a node the diagnostics fail on is
logged and skipped; the rest of the file still counts. If the repair throws, the
unrepaired tree is used.

**A parse that fails.** `parse` throws when the parser throws or returns no
tree. Before rethrowing it restores the C stack pointer (a throw skips the wasm
frames that would pop it; 75 such parses used to overrun the stack for good),
resets the parser, and replaces the parser if it still cannot parse one word.
The WASM module is loaded once per process and shared by every `Ruby`.

**Parse repair** (`repair.ts`). Text on screen between two keystrokes is rarely
whole: `k.` before `end`, `pl.hit(`, an `if` with no `end` yet. tree-sitter
recovers from these well in a small piece of code and badly inside nested
`class` / `module` / `def`: the `end`s stop pairing and every enclosing
namespace turns into one `ERROR`. `Workspace.indexFile` therefore parses with
`parseRepaired`:

1. Parse the text as it is. With no error, that tree is used (one parse, as
   before), with two exceptions below.
2. With errors, decide whether the tree lost structure: `collapsed` (an `ERROR`
   over several lines or over a `class` / `module` / `def` / `end`, a missing
   `end`, an `end` left over at the top level), a heredoc that never ends, or
   `lostHeader` (a structural header line, see 3, that is not the start of a
   `class` / `module` / `def` node). If not, the error is local and the plain
   tree is used: the handlers read some local `ERROR` shapes (`(Bar) ::Baz`,
   `foo(k.)`), and those must stay.
3. `segmentsOf` cuts the file by indentation. A `class` / `module` / `def` line
   whose `end` is at the same indentation, with only deeper lines between, is
   structural, provided the line above it in indentation is structural too (a
   `def` inside `Struct.new do` is not cut out of its block) and the line is a
   whole header by itself. A `def` with `rescue` at its own indentation stays
   one piece. Blank lines, comments, heredoc bodies, `=begin` blocks and
   everything from `__END__` carry no structure; a line that would cut a class
   short is skipped when the plain tree has it inside a string. The lines
   between structural lines are the segments: runs of whole statements. A header
   line that is not whole (`class Foo <`, `def hit(n,`) is cut back, token by
   token, to the part that is, and stays structural. Text after a structural
   `end` is blanked.
4. `repairSegment` parses each segment alone, where the parser's recovery is
   local, and repairs it from what that tree reports, parsing again after each
   round (six at most): dangling dots first, kept when the segment gets better;
   a missing `)` / `]` / `}` / `end` is added at the end of its line; the token
   before any other missing node is blanked (the `+` of `1 +`); an `ERROR` that
   opens a bracket or block gets its closer; any other `ERROR` is blanked; the
   `<<~ID` of a heredoc that never ends is blanked. If that does not end in a
   clean parse, the lines the errors are on are blanked, and last the whole
   segment (up to 200 lines). If a longer one still costs the file a header, all
   segments are cut into pieces of whole statements (`piecesOf`, at least 50
   lines) and each piece is repaired or blanked by itself. A missing `;` and an
   `ERROR` before a spaced `::` are not repaired: they are how the parser reads
   valid `(Bar) ::Baz`.
5. The patched text is parsed once. Its tree is used only when it scores lower
   than the plain one (error weight, plus one for a lost header and for an open
   heredoc); otherwise the plain tree stays.

A closer is only ever added after the last character of a line (before the `\r`
of a CRLF line), and blanking keeps the length, so every row and column of real
text is the same in the tree and in `Workspace.fileText`, which is always the
real text. Byte offsets differ after an insertion: handlers compare `startIndex`
between nodes of one tree, never against the text. A node can end past the end
of its line by the added closer; LSP clients clamp that.
`Workspace.fileRepairs(uri)` lists the changes, and diagnostics report each one
on the text it stands for (`syntax error: missing \`)\`` on the code of that
line) instead of one error across the file.

Three other gaps of the grammar are closed before any parse (`grammar-gaps.ts`).
It takes `list<<item` and `list<<1` for a heredoc, where Ruby has the operator:
always when the `<<` touches a value, and after a space when the word before it
is a local. `name <<item` is first parsed by a guess (a heredoc when its last
line exists), then `settle` looks the name up in the scopes of that tree, and
the text is parsed again if the guess was wrong; under an ERROR node the words
above it decide. In the same way `w /2` is a division when `w` is a local, and
the start of a regex otherwise. And it takes `def !=(o)` for an endless method
named `!`. `Ruby.parse` hands the parser `>>`, `%` and `!~` in those places,
same length and same kind, and the tree answers `node.text` from the text as
written. So an operator is read by its `text`, never by its `type`. Engine files
go through the same `parse`.

One valid form is rewritten before all this, and is not a repair: the grammar
has no rule for `def id = raise "x"`. When the plain tree has an error,
`parenthesizeEndless` parses the body of each endless method by itself and, when
it is a whole call without parentheses, puts them in (`raise("x")`, the `(` over
the space). That text is used only if it has fewer errors.

Two kinds of text parse without error and are still repaired. A line-ending `.`
/ `&.` / `::` before `else` / `elsif` / `ensure` / `rescue` / `when` (`k.else`
is a call) is blanked when the tree still has no error. And a line-ending dot or
a bare `def` directly above a `def` / `class` / `module` line takes that keyword
as a name (`k.def`): steps 3 to 5 run when a header line was lost that way.

**Cost.** A clean file is one parse. For a broken one, everything between the
plain parse and the parse of the patched text has a budget of twice the file's
length plus 20,000 characters of parser input; a segment that would exceed it is
left as it is. `Ruby` remembers, by text, what each segment and header line
needed (`#fixes`, cleared past 4 million characters, and `#headers`, past 20,000
lines; both hold copies, because a line cut from a text keeps the whole text in
memory), so a keystroke parses again only the segment it changed: the plain
text, that segment, the patched text. In a file with only local errors, dots are
tried all together and then at most three alone. Measured at 1,500 lines: clean
22 ms, broken in one to nine places 31 to 45 ms per `indexFile`. The plain parse
of broken text is itself slower than of clean text (tree-sitter's recovery).

**Long texts.** That recovery grows with the square of what follows an unclosed
bracket: 12,000 rows of hashes with one left open took 10.8 s per edit. A text
over 20,000 characters is therefore handled by `Ruby.#parseLong`:

1. `unclosedByLayout` reads the brackets in one pass, without the parser: one is
   open when a later line starts no deeper than the bracket's own line and does
   not close it. A `#{` of a string that its line does not close is closed with
   its string on that line (`x = "a #{foo(` gets `)}"`); in a shorter text with
   an error, `openInterpolations` does this alone. The closers go after the last
   code before that line. If every added closer is a bracket token in the tree
   of that text (not text of a string) and no error there holds a closer left
   over, those brackets were missing, and the text as written is not parsed at
   all.
2. Otherwise the text is parsed as written too, and the tree with fewer errors
   is repaired as above. Valid Ruby laid out differently (`foo(1,` above `2)`)
   ends here with no repair; `#asWritten` remembers the line, so the next edit
   is one parse again.
3. Each stage has a limit of CPU time, 250 ms plus 5 ms per 1,000 characters,
   about five times what whole code takes. When neither text parses within it,
   `#cut` repairs pieces of at least 50 lines by themselves and blanks a piece
   that cannot be repaired. If no piece has an error the text is whole and is
   parsed with no limit.

Measured: 30,000 rows with one left open 1.4 s, 1.2 s clean (before: 57.6 s).

**Limits.** The cut is by indentation, so it follows the layout, not the
grammar: an `end` typed at the indentation of an enclosing `class` closes that
class for the repair, a multi-line string that holds `def` lines can be read as
code while the file is broken elsewhere, and a file whose bodies are not
indented is one segment (repaired from the parser's own recovery, within the
budget). Text that the parser reads without error is not touched, even when it
reads it oddly (`class Kid <` above a `def` takes that method as the
superclass).

### protocol.ts

```ts
export type RpcMessage = {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
};
/** Content-Length framed reader; must handle messages split across chunks
 * and multiple messages per chunk (multi-byte-safe). */
export async function* readMessages(
  input: ReadableStream<Uint8Array>,
): AsyncGenerator<RpcMessage>;
export class Connection {
  constructor(out: { write(p: Uint8Array): Promise<number> });
  respond(id: number | string, result: unknown): Promise<void>;
  notify(method: string, params: unknown): Promise<void>;
}
```

### analyze.ts

Pure functions over tree nodes, extracted verbatim from the spike:
`extractParams(method: Node): Param[]`, `deriveShapes` (internal),
`renderSignature(name: string, params: Param[]): string`,
`nodeRange(node:
Node): Range` (the shared Node→Range helper used by workspace,
diagnostics, navigation, and resolve), and the `GEOM_ATTRS` whitelist.

### workspace.ts

```ts
export class Workspace {
  constructor(ruby: Ruby);
  readonly defs: Map<string, Def[]>;
  /** Monotonic, starts at 0; every `defs` mutation (indexFile, removeFile)
   * bumps it. Consumers cache against it and must seed their cached value with
   * a sentinel that can never equal a live generation (the spike uses -1) so
   * the first query always rebuilds. */
  generation: number;
  fileText(uri: string): string | undefined;
  fileTree(uri: string): Tree | undefined;
  fileUris(): Iterable<string>;
  /** The spike's indexFile visitor: containers, method/class/module defs
   * (`module Game::Tools` is `Tools` in `Game`, like the nested form),
   * value constants (`MAX = 3`, `A, B = …`, `X ||= …` in a namespace body or
   * at top level; kind `constant`, resolved like a class by `resolveConst`),
   * attr_reader/writer/accessor defs, `alias`, `alias_method` and
   * `define_method` with a literal name, `def K.x` and `class << K` in the
   * body of `K` or at top level (`K.class_eval do` too; where the class is not
   * certain the method is `elsewhere`, neither its nor top-level), superclass
   * capture, `include`/
   * `extend`/`prepend` module-name capture on the enclosing namespace,
   * `X = Struct.new(:a) do … end` / `X = Class.new(Base) do … end` as class
   * bodies of the constant `X`, as for `Data.define` and `Module.new` (Struct
   * members become readers and writers, those of `class X < Struct.new(:a)`
   * too, `Base` its superclass; constants in the block stay outside `X`), line-walk docAbove
   * (comments are NOT reliable tree siblings). If the parser throws, the text
   * is still stored, the tree is that of a blank text of the same lines, the
   * file has no defs, and `parseError(uri)` is set until a parse succeeds;
   * diagnostics then report only that the file cannot be parsed. The tree
   * this replaces is freed; the returned one is freed by the next
   * `indexFile` / `removeFile` of the uri. */
  indexFile(uri: string, text: string): Tree;
  parseError(uri: string): string | undefined;
  /** Drops `fileText`/`fileTree` for `uri` and bumps `generation`. New
   * behavior (no spike caller): used by didClose and watch events for a file
   * that is gone or that `wouldScan` rejects — see server.ts. */
  removeFile(uri: string): void;
  /** Whether `scan` would index this uri as the disk stands now (a `.rb` in a
   * scanned tree, not in a vendored twin). didClose and watch events ask it
   * before re-reading a file, so a closed or rewritten twin stays out. */
  wouldScan(
    uri: string,
    roots: string[],
    indexedRoots: Set<string>,
  ): Promise<boolean>;
  /** `indexFile` for a file read from disk outside `scan`; a later scan drops
   * it like one it found itself (deleted, or now in a skipped twin). */
  indexFromDisk(uri: string, text: string): void;
  /** Indexes all `.rb` under each root's `mygame/` (app/, lib/, or any layout)
   * plus a top-level `app`/`lib`, excluding `vendor/`; then the vendored
   * packages under `<root>/mygame/vendor` and `<root>/vendor`, skipping twins
   * computed per vendor base (missing dirs are swallowed; an unreadable dir or
   * file skips only itself). `fileText`/
   * `fileTree` cover every scanned on-disk file, not just open buffers.
   * `indexedRoots` is the `resolve()`-normalized set of all indexed roots — it
   * must include the workspace root passed to the server plus every detected
   * project dir (spike: `new Set([root, ...projectDirs].map(resolve))`). */
  scan(roots: string[], indexedRoots: Set<string>): Promise<void>;
}
/** Spike's dormant/monorepo detection: markers (dragonruby, dragonruby.exe,
 * mygame) at root and one level down; root drenv.toml counts as a library. */
export function detectProjectDirs(root: string): Promise<string[]>;
/** Spike's vendorSkips, computed per vendor base: vendored packages whose lock
 * (`<base>/drenv.lock`, via utils/lockfile readLock) has a `path:` source that
 * `resolve()`s into `indexedRoots`. Skips are per-base — `mygame/vendor` and
 * `<root>/vendor` may carry different locks, so a single union set can
 * over-skip. May instead be an internal helper of `scan`. */
export function vendorSkips(
  base: string,
  indexedRoots: Set<string>,
): Promise<Set<string>>;
```

(Match the spike's actual signatures for detection/skips if they differ in
detail — behavior wins over this sketch.)

### resolve.ts

```ts
export type LocalHit = {
  role: "parameter" | "block parameter" | "local variable";
  node: Node;
  method: Node;
  methodLabel: string;
};
export class Resolver implements ConstResolver {
  constructor(ws: Workspace);
  /** Name under the cursor. `?` / `!` belong to it only where the tree
   * agrees: `a!=b` reads `a`, `save!` and `empty?` keep theirs. */
  wordAt(uri: string, pos: Pos): string | null;
  enclosingNamespace(node: Node): string;
  resolveLocal(uri: string, pos: Pos, word: string): LocalHit | null;
  /** Qualified class/module -> Def; cached against ws.generation. Skips method
   * and kind-less defs, and keeps the first Def per qualified name (first-wins;
   * later same-named defs do not overwrite). */
  namespaceIndex(): Map<string, Def>;
  /** Ruby's cref at a node: each enclosing class/module body, qualified,
   * innermost first. `class Game::Enemy` opens one scope (`Game::Enemy`);
   * `module Game; class Enemy` opens two. A class's name and superclass are
   * outside its body. */
  lexicalScopes(node: Node): string[];
  /** With a cref (`lexicalScopes`): each scope, then the ancestors of the
   * innermost, then top level — Ruby's constant lookup. With a namespace
   * string (YARD types, indexed containers): every `::` prefix, then top
   * level. Code at a node passes the cref. Superclass and mixin names resolve
   * from the cref the indexer recorded at the class opening (`superclassCref`,
   * `cref`), so `class Game::Enemy < Player` is `::Player`, and `include X`
   * in `module A::B; class C` searches `A::B::C`, `A::B`, then `::X`, never
   * `A::X`. A path `A::B` the index does not hold as written is `A` from
   * here, then `B` in `A` or its ancestors, stopping at `Object` (Ruby does
   * not find a top-level constant through `Foo::`). Top level is also what
   * `class Object` holds. In `class << self` it comes before the ancestors. */
  resolveConstName(
    path: string,
    container: string | readonly string[],
  ): string | null;
  resolveConst(path: string, container: string | readonly string[]): Def | null;
  /** A class's instance-method ancestry, nearest first, as Ruby's `ancestors`
   * builds it (workspace names only): the modules it `prepend`s, itself, the
   * modules it `include`s, then its superclass's ancestors. Each call inserts
   * the module's own ancestors next to the class, so a later call is nearer and
   * `include A, B` is `include B; include A`; a module already in the chain
   * (or, for `include`, in the superclass's) is not added again, unless the
   * superclass took it further down the same file. Reopened
   * classes contribute their calls in index order. Cycle-guarded. `extend`
   * adds singleton methods, so it's excluded here (see methodsOf's singleton
   * branch). */
  ancestors(qualified: string): string[];
  /** Instance (default) or singleton methods reachable on a class. Instance:
   * walks `ancestors`. Singleton: the singleton class's ancestors, built the
   * same way: each class in the superclass chain contributes the modules its
   * `class << self` `prepend`s, its own `def self.x` methods, then the instance methods of the modules it
   * `extend`s. */
  methodsOf(qualified: string, opts?: { singleton?: boolean }): Def[];
  /** Every copy of `name` in the nearest owner of `methodsOf`'s order (a
   * reopened class has several). `nearestMethod` is the last of them. */
  nearestMethods(qualified: string, name: string, singleton?: boolean): Def[];
  /** What a constant names, by cref and through aliases: a class or module, or
   * the values the workspace assigns it. */
  constantTarget(node: Node): ConstantTarget | null;
  /** A receiver's class: literal core class, else `receiverType`, else the
   * class or module a constant names, with `singleton`. */
  receiverClass(
    uri: string,
    recv: Node,
  ): { cls: string; singleton: boolean } | null;
  /** The defs `recv.name` dispatches to: `nearestMethods` on the receiver's
   * class and side, never the other side. Hover and definition
   * both read this, so they name the same override (`extend` before the
   * superclass for `Kid.walk`). */
  callTargets(uri: string, recv: Node, name: string): Def[];
  /** A module's `def self.x` that the call at `node` cannot reach: only the
   * module itself answers to it, never a class that `extend`s or `include`s
   * it. Hover and definition drop these from their word-match fallback, as
   * completion and signature help already do. Nor can a bare `x` or `self.x`
   * reach the side of its class that `self` is not on. */
  outOfReach(uri: string, node: Node | null | undefined, def: Def): boolean;
  /** Bare-call candidate ranking: the enclosing class's `methodsOf` on the
   * side `self` is on, then same-file; null when no tier hits. */
  contextCandidates(uri: string, pos: Pos, found: Def[]): Def[] | null;
}
```

### yard.ts

```ts
export class YardRenderer {
  constructor(resolver: ConstResolver);
  /** Raw comment block (plain or YARD) -> markdown. Cache keyed by
   * container + raw. */
  render(raw: string, container?: string): string;
  /** Render a single YARD type list, linking workspace constants. (spike
   * renderType) — exposed because hover hand-builds inline `@param` docs from
   * it rather than the bulleted section `render` emits. */
  renderType(type: string, container: string): string;
  /** RDoc `+code+` → markdown backticks. (spike inlineMd) — same hover use. */
  inlineMd(s: string): string;
  clear(): void;
}
```

Behavior extracted verbatim: `@param`/`@return`/`@yield`/`@yieldparam`/
`@yieldreturn`/`@raise`/`@note`/`@deprecated`/`@see`/`@example`, unknown-tag
italics, indented continuations (blockquote-aware), RDoc `+code+` → backticks,
namespace-relative constant links (`renderType`, `seeLink`). Lines indented
under `@overload` render as that overload's own block.

To match the spike, `server.ts` does NOT call `clear()` on reindex — the render
cache persists for the process lifetime (cached constant links may go stale
after the namespace index moves; the spike accepts this). `clear()` exists only
for tests that recreate state.

### engine.ts

```ts
export class EngineIndex {
  /** Discovers the installed engine like the spike (utils/installed-versions,
   * constants versionsPath). Never returns null: with no engine installed it
   * returns an empty index (label "unknown", empty `api`/`methodDocs`, no args
   * chains — exactly the spike's early-return state) so the server still serves
   * workspace intelligence. The version-independent `coreMethods`/`literalClass`
   * tables are populated even in the empty index, so literal-receiver core
   * completion keeps working with no engine. `rootDir`, when given, is used
   * directly as the engine directory (the dir the spike forms as
   * `join(versionsPath, version)`, holding the parsed `.rb`/docs sources);
   * discovery is skipped and `label` is `basename(rootDir)`. */
  static build(ruby: Ruby, rootDir?: string): Promise<EngineIndex>;
  readonly label: string; // e.g. "7.11", or "unknown" with no engine
  readonly api: Map<string, ApiEntry[]>; // "Geometry", "Easing", args chains
  readonly validityReceivers: Set<string>;
  methodDocs(cls: string): Map<string, string> | undefined;
  coreMethods(cls: string): string[] | undefined;
  literalClass(prefix: string): string | null;
}
```

The public accessor surface above is **frozen** — handlers depend on it. P2
changes only how the maps are _populated_ (see Fleet contracts §1): the curated
`ARGS_CHAINS` is replaced by a docs-derived args tree, `CORE_METHODS` is renamed
`CORE_BASELINE` and demoted to the documented mruby exception with
engine-derived extensions layered on top. The implementation splits into
`src/engine/*` behind this facade. The cache grows a `CACHE_SCHEMA_VERSION`
constant (§1). Tests synthesize a fake engine dir (temp): a minimal
`docs/oss/dragon/geometry.rb`, `docs/api/{array,outputs,inputs}.md`, guide file
— then assert parsing, args-tree derivation, shape derivation, doc attachment,
and cache-schema invalidation.

### handlers/*

Stateless functions over a shared context:

```ts
// handlers/ctx.ts — it imports the four concrete classes, so it must NOT live
// in types.ts (which imports nothing from src/; that edge would cycle
// types → workspace → types, even as `import type`).
export type Ctx = {
  ws: Workspace;
  resolver: Resolver;
  yard: YardRenderer;
  engine: EngineIndex;
};
```

`ctx.engine` is always present but may be the empty index (no engine installed):
its `api`/`methodDocs` are empty and it exposes no args chains. Every
engine-derived branch must treat empty maps as "no engine data" and degrade
exactly as the spike does — literal-receiver core completion
(`coreMethods`/`literalClass`), syntax-error diagnostics, and array-manipulation
perf hints are all version-independent and keep firing with an empty engine.

- `engine-receiver.ts`: `engineChain(ctx, uri, receiver)` — the one test of
  "this receiver node is the engine chain X" that completion, hover and
  signature help share. Roots: `args` (`isEngineParam` in chain.ts: not `*args`,
  a local or a block parameter of the project's), `$args`, `@args` (unless a
  write gives it something else, `ivarValues`), `self.args`, `x.args`
  (`$gtk.args`) unless the project writes a `def args`, `$gtk` (`args.gtk`),
  `Geometry` / `::Geometry`, and in a class whose ancestors call `attr_gtk` /
  `attr_dr` (or include `AttrGTK`) the AttrDR readers (`outputs`, `inputs`,
  `keyboard`, `gtk`, …) unless a local or the class's own method shadows them.
  Every further link is a bare name with no arguments or block, and the result
  must be an `engine.api` key. An alias, a local (`outputs = args.outputs`) or a
  constant (`Geo = Geometry`), is the chain it was assigned. `engineConstant` is
  the cheap constant-only part diagnostics uses.
- `completion.ts`: `completion(ctx, uri, pos): unknown[]` — engine chains via
  `engineChain` on the receiver node (a constant chain such as `Geometry.` also
  lists the singleton methods the workspace index holds for that name),
  literal-receiver methods (union of `coreMethods(cls)` and `methodDocs(cls)`
  keys, with an `mruby` label fallback), workspace fallback with unambiguous
  docs. The receiver before a dot is climbed only through what binds as tightly
  as the dot (closing token, chain link, constant path), so a pair, splat or
  operator around it is never taken. Space may come between the receiver and the
  dot, and a dot that starts its line continues the line above (past comment
  lines, not a blank one); space only follows what ends an expression, and a dot
  with no receiver completes nothing. A receiver that does not type completes
  `OBJECT_METHODS` only; `Game::` completes constants and class methods; mruby's
  own constants (`CORE_CONSTANTS`) complete Class's or Module's methods. `h[:`
  completes the hash's keys. A bare name also gets `KEYWORDS`, and in a class or
  module body `BODY_METHODS` and `CLASS_MACROS`, unless a name is being given
  there (`NAMING`); `namePlace` withholds the other rows where only a new name,
  a constant or a method can go. `NOT_ANSWERED` (engine/core.ts) leaves out
  names the docs give a receiver that raises on them.
- `hover.ts`: `hover(ctx, uri, pos): unknown` — engine api (only when the word
  is the method of a call whose receiver `engineChain` accepts, unless the
  project redefines that method on the engine module: then the project's def,
  with an "Overrides DragonRuby's …" line, as definition and diagnostics do);
  instance/class variables (attr-doc borrowing); locals (`@param` doc
  extraction); def-site pinning; context candidates; reopened-namespace
  collapse; ambiguous list; mruby's own methods (`builtin`), last. Order matters
  — preserve the spike's branch order.
- `navigation.ts`: `definition(ctx, uri, pos)`, `references(ctx, uri, pos)` —
  local narrowing (method-scoped references), receiver narrowing through
  `reached` (the same dispatch as hover), context narrowing, plain
  `{uri, range}` payloads (strip Def extras). References match the word as text,
  with `name`, `name?`, `name!`, and `name=` distinct; setters (`name=`) and
  operator methods are read from the tree (definitions and calling syntax).
- `reach.ts`: `reached(ctx, uri, node, word)` — the project's defs the call
  reaches: a list, `[]` when it is known to reach none, `null` when that is not
  known and the match by name may stand in (a receiver that does not type, is
  `nil` or has several classes). On a core value only what the project adds to
  that class counts. On a workspace class it is `callTargets`, then what
  `additions` finds, then the project's methods on every object (`Object`,
  `Kernel`, `Class` / `Module` for a call on a class, a top-level `def`, a
  top-level `include`). Where a tag declares the class (`@param e [Entity]`, a
  variable holding it included) or it is a rescued error, its subclasses'
  methods count before those last. `[]` needs the whole chain to resolve to
  workspace namespaces (or `Comparable` and the like), no core superclass or
  `Struct.new(*FIELDS)`, and no code that adds a method under a name it does not
  write. A bare `word` and `self.word` go the same way from the class around
  them, on the side `self` is on, then to its subclasses. `[]` also needs the
  call to be outside every block, and in a class or at top level, not in a
  module. `reachedByOperator(ctx, uri, node)` does the same for the operator
  token `node`. `reachable(ctx, cls, singleton, word?)` lists the same methods
  by class, for completion and for a call on `self` in signature help.
- `additions.ts`: `additions(ctx, places, word)` — what gives a class `word`
  from a place the index does not file under it: `K.include M`, `obj.extend(M)`,
  `def K.x`, `class << K`, `K.class_eval do def x`, `define_method`, `alias`,
  `attr_*` with a string. It finds the words in the text, reads them in the
  tree, and works out what `self` or the receiver is there. `open` is set by a
  computed name or module, `method_missing`, `attr_gtk`, `delegate` and code in
  a string. Hover, definition and signature help run it only when `callTargets`
  found nothing; completion, through `reachable`, with `word` null for every
  name: about 15 ms for 12,500 lines.
- `signature.ts`: `signatureHelp(ctx, uri, pos)` — tree-based active param for
  engine methods and for user methods. The call is the innermost one whose
  argument list holds the cursor (`go(1, pl.foo|)` is `go`), else the one the
  cursor is on; past a closing `)`, or inside the block of a paren-less call,
  the enclosing call takes over. A receiver-less call and `self.x` resolve like
  a call on `self` (enclosing class chain on the instance or singleton side,
  then a top-level def). Copies of the method in several other files have to
  agree on their parameters. `Klass.new` is resolved by `constructors`
  (`constructor.ts`, shared with hover and definition): the class's own
  `self.new`, else the nearest `initialize`. The active argument is the one
  after the last comma before the cursor; a keyword, also half typed, goes to
  the parameter of that name, else to `**`; so does a bare word starting a
  keyword where the positional is optional, if it reads no local or method. An
  `@overload` is chosen for the argument being typed, not only the ones written,
  after the keyword names and positional arguments have narrowed the choice. An
  argument no parameter takes gets an index out of range, so none is
  highlighted. `super` shows the method it reaches above the namespace. A
  paren-less call has no node for an argument not written yet, so after a name
  or `key:` and a space, or after a comma, the call is read from the workspace
  tree and signed if it takes arguments; a local, or an operator after the
  cursor, is not such a call. Only where that tree cannot say (what was typed is
  blanked, or left in an `ERROR` node) is the buffer parsed again aside, once,
  with a placeholder at the cursor and the `(` of calls left open above it
  blanked; that parse is stopped, with no answer, after about twice the time of
  whole code. `x.name =`, `x[` and `x[i] =` are read from the cursor's line and
  sign the project's writer or index method. In a `#{` of a string not closed
  yet the text is parsed aside with it closed. A space after a written argument
  keeps the paren-less call it ends. The server lists a space as a signature
  help trigger for this.
- `diagnostics.ts`: `diagnostics(ctx, uri): unknown[]` — syntax errors,
  validity, arity, kwargs, duck shapes, perf hints. Validity/arity/kwargs/shape
  fire only when both `engine.validityReceivers.has(recv)` AND `engine.api` has
  a non-empty entry for `recv` (an unparsed receiver emits nothing). A method
  every module answers (`MODULE_ANSWERS`: `Geometry.constants`, the mruby
  methods completion lists) is not unknown. A method the workspace index defines
  on that module (`module Geometry; def
  self.my_helper`) is the project's: it
  is neither unknown nor checked against an engine signature of the same name. A
  name on the line after a line-ending dot (`Geometry.` typed above
  `Geometry.x`, which parses as one chain) is not checked either. `MUTATORS`,
  the fixed `PERF_GUIDE` URL, and `mutationDuringIteration` are module
  constants/functions here — syntax errors and perf hints are engine-independent
  and fire with or without an engine, as in the spike. All gating rules
  (VALIDITY_RECEIVERS only, literal args only, Information severity for perf)
  preserved exactly, including message wording (client-test asserts on it).

### server.ts (integration, rewritten last)

Thin: parse args → `Ruby.init` → dispatch loop over
`readMessages(Deno.stdin.readable)`, awaiting each message before the next
(sequential — this is what guarantees `initialize`'s scan finishes before the
first `didOpen`, and serializes `indexFile`/`generation` bumps and diagnostic
publication). `EngineIndex.build`, workspace scan, and dormant detection run
inside the `initialize` handler (they need `rootUri`/`rootPath`); `Ruby.init` is
the only pre-loop setup. A request the server does not serve is answered
MethodNotFound, a handler that throws InternalError, and a frame that is not a
request ParseError or InvalidRequest. A bare `\r` in a document is turned into
`\n`, which moves no position. Watched files are registered only with a client
that declares `dynamicRegistration`. With no project markers the server goes
dormant: respond with empty `capabilities` and a `serverInfo.version` whose
string contains `"dormant"` (client-test asserts on it). didOpen/didChange
reindex + publish diagnostics for a Ruby document only (`languageId` `ruby` or a
`.rb` path); any other non-manifest document (a README) is ignored. After a
`didChange` they are published once the editor has been quiet for 150 ms; the
next edit starts the wait over. Until the workspace has been walked once for the
perf hints, `didOpen` answers without them and the publish that follows adds
them. Other open files are published again when what they are told changed, and
a closed file is sent an empty list. didClose (new behavior, not in the spike)
re-reads the uri from disk and re-indexes it if it still exists and `wouldScan`
accepts it, calling `removeFile` otherwise — closing a still-on-disk file must
not drop its defs or `fileText` (references scans every `fileText` entry), and
closing a vendored twin or a file outside the scanned trees must not leave it
indexed. Watch events for a `.rb` apply the same `wouldScan` test. **Every
request or notification is wrapped in try/catch: a handler failure logs to
stderr and answers `null` (never an LSP error object) — it must never kill the
server.** Unknown methods: respond `null` to requests, ignore notifications.
Preserve the spike's initialize response shape. Every uri the client sends
(document sync, watch events, request params) is mapped through `workspaceUri`,
so one file on disk is one index entry: `canonicalUri` fixes the spelling
(percent-escapes, drive letter, `.`, `..`, `//`), then a file whose real path
lies in an indexed root is spelled under that root as `scan` spells it, however
the client reached it (a symlinked root, macOS `/private/tmp`). A file that does
not exist yet resolves through its nearest existing directory. Diagnostics and
locations for an open document use the spelling the client opened it with; other
files use the root's spelling.

## Fleet contracts (P2 + P3)

These amend the module contracts above for the P2/P3 work. Same rules apply:
engine-derived over curated (one documented exception), complete generously and
warn conservatively, inference stops at one explicit hop. New diagnostics fire
only on provably-certain receivers/arguments.

### 1. Engine index generation (P2)

`engine.ts` becomes a thin facade (`EngineIndex`, unchanged public surface) over
`src/engine/*`. The build pipeline (`#index`) runs, in order: args tree →
runtime modules → md enrichment → core-class layering. Each stage is a pure
builder in its own file so it can be unit-tested against a synthesized engine
dir.

**Cache schema version (critical).** `CacheFile` gains `schemaVersion: number`,
guarded by a module constant `const CACHE_SCHEMA_VERSION = 2` (shape 1 is the
spike's current cache). `#loadCache` rejects (returns false → reparse+rewrite)
when `data.schemaVersion !== CACHE_SCHEMA_VERSION` **in addition to** the
existing `drenvVersion`/`engineVersion` checks — `drenvVersion` alone is
insufficient because iterative dev shares one version while the derived shape
changes. `#loadCache` keys only on `drenvVersion`/`engineVersion`, so the same
staleness hits derived **content** at unchanged shape: editing `CORE_BASELINE`
(adding a method) or fixing the args-tree parser changes output with no shape
change and no `drenvVersion` bump. Therefore bump `CACHE_SCHEMA_VERSION` on any
change to derivation **logic or curated-baseline content**, not only to the
`api`/`methodDocs` payload shape (new args-tree keys, added `params`/`signature`
fields, core-baseline layout) — else a dev machine serves stale derived data.
The args tree is stored in the existing `api` map under `args.*` keys, and
enriched `params`/`signature` already ride `ApiEntry`, so no new top-level cache
field beyond `schemaVersion` is required.

**Args chain tree (`engine/args_tree.ts`) — from `docs/api/*.md`.** The
authoritative source is the parenthetical chain annotation on markdown headings:
a heading of the form `# Title (`args.CHAIN`)` (any level `#`..`######`) opens a
section keyed `args.CHAIN`. Nested chains are their own keys — `inputs.md`
carries `# Inputs (`args.inputs`)`, `## Mouse (`args.inputs.mouse`)`, and
`## Keyboard (`args.inputs.keyboard`)`, each a separate `api` entry. In
`inputs.md` the parent `# Inputs (`args.inputs`)` is H1 while every nested chain
is H2, so a section must end at the next chain-annotated heading of **any**
level (not equal-or-higher) — otherwise the H1 parent never closes and would
swallow every H2 member of mouse/controller/keyboard. Members attach to the
nearest-preceding (innermost) chain annotation. Within a chain section, every
heading carrying one-or-more backticked lowercase-identifier tokens is a
**member** of that chain. Extract the **leading identifier** from each
backticked token, matching `^[a-z_][\w?!]*` and discarding any trailing
signature or arg text: `` `rect(offset: nil)` `` → `rect`,
`` `inside_rect? rect` `` → `inside_rect?`. Split multi-token headings on both
`,` and `OR` (real headings include `` `angle_to`, `angle` `` and
`` `click` OR `down`, `previous_click`, `up` ``), yielding each name.
Backtick-free category headings (`## Collection Render Orders`, `## Status`,
`### Properties`) are skipped. Two variadic annotation forms exist and expand
deterministically (the only two in the shipped docs):
`args.inputs.controller_(one-four)` → `controller_one|two|three|four`,
`args.inputs.key_(down|up|held)` → `args.inputs.key_down|key_up|key_held`. An
unrecognized parenthetical pattern keeps the literal token and logs to stderr.
The single-hop `args.` chain's members = the union of (a) every `args.X` chain
root discovered from md H1 annotations and (b) the `attr_accessor` symbols **and
`alias_method` targets** on `GTK::Args` in `docs/oss/dragon/args.rb` (this
recovers `runtime`, `recording` etc. from the accessors, and `gtk` — which is
`alias_method :gtk, :runtime`, absent from the `attr_accessor` block — from the
aliases; none have a dedicated md file). `args.cvars` and `args.pixel_arrays`
appear as `args.` members but expose **no** static sub-members — their contents
are runtime/user-defined (P5). Chain members are properties: no
`signature`/`params`; `doc` is the first prose under the member's heading
(`firstProse`: past a lead-in and its list, until the next heading or code
fence), else a generic `DragonRuby`args.CHAIN.member`` fallback.

**Class surfaces (`engine/surface.ts`).** The docs leave members out
(`keyboard.key_down` is only in a table), so each chain whose object is an
instance of a shipped class also gets the public methods that class defines:
`def`, `attr*`, `alias_method`, and `LABELS.each { attr }`. Names only. Which
class a chain is (`INSTANCES`) was checked in the running engine. `GTK`, `DR`,
`Layout` and `Grid` pass every method on to `args.gtk`, `args.layout` and
`args.grid`, and share their entries.

**Runtime modules (`engine/modules.ts`).** The spike's `#indexEngineModule`
(parse `docs/oss/dragon/*.rb`, collect non-`_`-prefixed `method` defs with
`extractParams`/`renderSignature` and contiguous `#` comment docs) moves here
unchanged, driving `Geometry` and `Easing`. `validityReceivers` stays exactly
`{Geometry, Easing}` — the only receivers whose full surface is engine-owned.
Doc enrichment from `docs/api/*.md` (the spike's heading→body extraction and
doc-only surfacing) moves here too.

**Doc-only signatures (`engine/md.ts`).** For a method that has an md doc but no
runtime `.rb` def (C-implemented), synthesize `params`/`signature` **only when
unambiguous**: exactly one `def NAME ...` line inside a ```ruby fence in the
method's section, OR a single call form `Recv.NAME a, b` that is textually
identical (same arg count and names) across every fence in the section. If
fences disagree on arity, or mix positional and keyword forms ambiguously, or
show multiple variants → emit **no** signature (doc still rides
completion/hover; diagnostics stay silent — principle 2, since `signature`
drives arity/kwarg checks). Doc-only signatures **never** add to
`validityReceivers`: they enrich `api` entries for
completion/hover/signatureHelp on already-known receivers only.

**Core-class intelligence (`engine/core.ts`) — the documented mruby exception.**
`docs/oss/mruby/dragonruby-mruby-*.patch` are diffs against **upstream mruby
3.0.0** (per `dragonruby-mruby.readme.txt`: `git checkout 3.0.0` then apply).
All 9 patches together add only **5** `mrb_define_method` calls (`Kernel#rand`,
`Kernel#srand`, and `Random#initialize|rand|srand`); the full mruby core method
tables (`each`/`map`/`reduce`/…) live in unshipped upstream mruby. They
therefore **cannot** be engine-derived. `CORE_BASELINE` is a curated per-class
constant of plain-mruby-3.0.0 methods (the spike's `CORE_METHODS`, renamed) —
**the one deliberate, documented exception** to engine-derivation, and it must
carry a comment saying so and citing the patch-diff reality. On top of the
baseline, engine-derived DR core-class extensions are layered per class from
`docs/api/<class>.md` headings (array.md, numeric.md, …), cross-checked against
`docs/oss/dragon/<class>_docs.rb` (`docs_method_sort_order` + `def docs_<name>`
names). Instance extensions come from method **headings** (e.g.
`##`map_2d`),
but class-level (constant-receiver) methods live in a **bullet list** under a`
`Array` Class Methods ``heading (`- `filter_map``, `-`each``) — this bullet-list
channel must be retained and drives constant-receiver completion (`Array.` lists
`filter_map`, which the behavior lock asserts). A heading-only rewrite would
drop it. `coreMethods(cls)` returns `baseline ∪ extension labels`;
`methodDocs(cls)` returns the subset with docs: the md's, else the comment above
the method in `numeric.rb`, `string.rb` or `geometry.rb` (`CORE_ADDITIONS` in
engine/surface.ts, which also adds the names those files define). Core classes
get richer completion/hover but are **never** added to `validityReceivers` (they
have core methods beyond the documented set — principle 2). Hover for a
core/class method: the hover handler resolves the literal receiver via
`literalClass`, then looks up `methodDocs(cls).get(word)` — no new engine API
needed.

### 2. Inference-lite (P3)

**Singleton indexing (`workspace.ts`).** `indexFile`'s visitor adds
`singleton_method` (only when its `object` field is `self`) as a method `Def`
with `singleton: true`, container = enclosing namespace. `def SomeConst.x`
(non-`self` receiver) is skipped (certainty). Qualified display uses `Class.x`
(dot) for singletons vs `Class#x` for instance methods — the hover/navigation
`qualified()` helpers branch on `Def.singleton`. This adds Defs but removes
none; the vendored `DragonInput.pressed?` fixture in `client-test.ts` exists
precisely for the integration agent's new `DragonInput.pressed?` singleton
check. `client-test.ts` contains `def self.build`, and a check asserts
`Factory.build` resolves to that site.

**Object model — `resolve.ts` gains:**

```ts
/** Instance (default) or singleton method Defs of `qualifiedClass` AND its
 * superclass chain, nearest class first. Cached against ws.generation; cycle-
 * guarded (seen-set, as contextCandidates already does). The superclass walk is
 * class hierarchy, NOT an inference hop — always permitted. */
methodsOf(qualifiedClass: string, opts?: { singleton?: boolean }): Def[];

/** ONE explicit hop of receiver typing. Returns a core class ("Array" | "Hash"
 * | "String" | "Numeric" | "Symbol") or a workspace-qualified class name, plus
 * the origin (which gates diagnostics). null when no rule fires. */
receiverType(uri: string, receiver: Node): TypeGuess | null;
// TypeGuess = { class: string; classes?: string[]; keys?: string[]; source: "literal" | "new" | "ivar" | "return" | "yard" }

/** The single literal RHS a local was assigned in `method`, if assigned exactly
 * once and never reassigned. `deriveShapes`' inherited guard only adds to
 * `reassigned` when an `assignment`'s `left` is a bare `identifier` — that was
 * sufficient for engine-owned bodies but NOT for argument-checking here: it
 * misses element-assignment (`p[:y] = 0`, left is `element_reference`) and
 * mutating calls (`p.merge!`, `p.store`, `p.y = 1`), which mutate shape at runtime. So this
 * must ALSO return null when the local is the receiver of an element-assignment
 * or any mutating method call between the literal and the use — otherwise the
 * shape-check fires a false "missing key" on an uncertain type (principle 2).
 * Feeds the diagnostics shape-check extension. null otherwise. */
sameMethodLiteral(method: Node, name: string): Node | null;
```

`receiverType` rules (exactly one hop, hard-stopped):

1. **local ← literal in same method** — the `assignment`s of `name` that can
   have run last where it is read (`flow.ts`: branches, loops, blocks, `rescue`,
   early `return`) have to agree on one class. Of a literal RHS: `[]`→Array,
   `{}`→Hash, `""`/`''`→String, integer/float→Numeric, `:sym`→Symbol.
   `source: "literal"`.
2. **local ← `Klass.new`** — RHS `Klass.new(...)`, `Klass` resolving via
   `resolveConstName` to a workspace class. `source: "new"`.
3. **`@ivar` ← literal|`Klass.new`** — every `@ivar = …` in code that runs on
   the same objects (`#sharing`) must agree: the class, its superclasses, its
   subclasses and their mixins. An instance and its class are two objects, and
   so are a class and its subclass. `g.x = …`, `self.x = …` and `g.x << …` count
   where `x` is an `attr_accessor` of that class (`#sentIn`); where `g` has no
   type they count when the value has one. `source: "ivar"`.
4. **`recv.meth` return-dispatch** — the receiver is itself a call `recv.meth`
   where `meth` resolves **uniquely** in the workspace (one Def by name, or one
   after `methodsOf` on an already-known `recv` type) and that Def's doc has
   `@return [T]` with `T` resolving to a workspace class. `source: "return"`.
   This is the `camera.ui.view` case. The result is **not** re-fed to type a
   further receiver: a chain types at most the immediately-prior hop, then
   resolves the next method, then stops.

5. **constant ← value** — `MAX = 3`, `LIST = [].freeze`, `HERO = Klass.new`, a
   `@type` tag, or an expression whose class is certain (`#typeValue`): an
   operator or core method in `coreReturn` (engine/core.ts, probed in the
   engine), a call with `@return`, another constant, `a || b` and `c ? a : b`
   when both sides agree. The project's own method decides over mruby's, and one
   without `@return` types nothing. `source: "computed"`. Unlike rule 4 this
   follows a whole chain. Every assignment must agree. A constant naming a class
   or module (`class`, `Struct.new`, `Class.new`, an alias of one) is not typed
   here: it is the class.

6. **`args.state` field ← value** — `#fields` indexes every assignment under
   `args.state` by path (`chainPath` in chain.ts decides what is under it), once
   per generation. The writes of a field must agree (`#agreed`): `nil` counts
   only alone, `x += v` is what `x` holds sent `+`, and a write that reads the
   field itself is typed with what the others give. `source: "field"`. On a hash
   a name that Hash answers is its method, not the field (`#isHashMethod`).

7. **element and block parameter** — an Array's guess carries `element`: the
   class its literal, its `<<`/`push` calls (`#additions`) and `Array<T>` tags
   agree on. `null` is a list whose elements differ or are unknown, no `element`
   a list nothing is known to be in. `#typeElement` reads one (`ps[0]`,
   `ps.first`), `#yielded` what a method calls its block with (the `YIELDS_*`
   tables in engine/core.ts).

8. **local or `@ivar` ← any other expression** — typed as a constant's value is
   (rule 5). `#localGuess` follows the write that `reaches` the reader: a
   statement before it in the same body or one around it, with no later write
   coming round in a loop. Otherwise all writes must agree. An ivar's writes
   (`#stored`, indexed with the fields) must always agree, `nil` aside. A local
   with no type offers the keys its hash writes share (`possibleKeys`). Past
   `DEEP` open questions, what a local needs is typed first (`#typeNeeded`).

   An `attr_reader` is what its ivar holds (`#typeReader`). `float` marks a
   "Numeric" that is certainly a Float, which has no `times`.

   `for item in list` and `rescue Boom => err` are writes too (`#typeBinding`);
   an error that is not a class of the project's is an "Exception".

9. **expression as the receiver** — `'a b'.split.`, `(1..5).`: typed as if
   assigned (`#typeExpression`), but a `@return` stays with rule 4.

Rules 5 to 9 can go round in a circle (`@a = @b`, `@b = @a`). `#once` works each
answer out once per edit, takes an open question for null, and reuses an answer
that rested on such an assumption only where it still holds.

A chain of calls (`list.push(1).push(2)…`) is walked with a loop, and
`#alongChain` types each of its links once per edit, the first one first. Typed
from its end, every link would type all the ones before it again.

**Where inference may act (BINDING gate):**

| consumer                                                 | may use                                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| completion, hover, definition, references, signatureHelp | any `receiverType` source + `methodsOf`                                                     |
| diagnostics (validity/arity/kwarg/shape)                 | **only** `source: "literal"` in the same method, unreassigned — never `new`/`ivar`/`return` |

In practice the sole live diagnostic extension is **argument duck-shape
checks**: `diagnostics.ts` `shapeCheck`, when an argument is an identifier
rather than a hash literal, may resolve it via `sameMethodLiteral(method, name)`
to its same-method literal hash and check that hash's shape exactly as if inline
(`p = { x: 0, y: 0 }; Geometry.distance(p, q)`). Receiver-side extension is
inert today — engine-owned receivers (Geometry/Easing) are constants, not
locals, and workspace/core receivers carry no engine signature to check against
— but the gate is stated generically so it stays correct if that changes.
`@return` dispatch never touches diagnostics.

### 3. New rules (P3) — `perf.ts`

Four rules, each **Information (severity 3)** as their _base_ severity (before
the tick-reachability gate below, which may soften a firing to **Hint (severity
4)**), certainty-gated, guide-linked via `codeDescription`. They live as pure
functions in `src/perf.ts` (alongside the tick call graph); `diagnostics.ts`
imports and runs them. The spike's
`mutationDuringIteration`/`MUTATORS`/`PERF_GUIDE` also move to `perf.ts`
unchanged in behavior.

- **array-primitives-should-be-hashes** — `args.outputs.<layer> << [ … ]` where
  the RHS is an array literal (`node.type === "array"`). Gate: receiver chain
  ends in a known **render layer** AND RHS is an array literal. The render-layer
  set is `sprites|solids|labels|lines|borders|primitives|debug` plus the
  `static_*` variants. `outputs.md` contains no `static_` token — those layer
  names come from `def static_*` in `docs/oss/dragon/outputs.rb` (or a hardcoded
  six). The derived `args.outputs` members also include `background_color` and
  `screenshots`, which are **not** append layers and must be **excluded** from
  this gate. Suggest the hash form.
- **bulk concatenation inside iteration** — `outputs.<layer> << x` or `.concat`
  lexically inside an `each`/`each_with_index`/`map`/`times`/`upto`/`downto`
  block. Gate: append target is an outputs-layer chain, and it sits within an
  iteration block. Distinct from `mutationDuringIteration` (that flags mutating
  the _iterated_ receiver; this flags per-iteration appends to outputs). Suggest
  building an array and appending once.
- **recursion notice** — a method whose body contains a self-call whose name
  equals the enclosing def's name. A self-call is any of: a receiver-less `call`
  (`foo()`), a `self.NAME` `call`, OR — the dominant zero-arg form — a bare
  `identifier` whose text equals the def name (tree-sitter parses `foo` with no
  args as an `identifier`, **not** a `call`, so a call-only match misses it).
  The bare-identifier form must be shadow-guarded: exclude the def's own name
  node, parameter/block-parameter bindings, assignment LHSs, and any name
  shadowed by a prior same-method local (reuse `resolveLocal`'s local-scan).
  Gate: exact same-name self-call within the def. Note the 60fps mruby-stack
  risk; prefer iteration.
- **unused non-final `.map`** — a `.map`-with-block call standing as its own
  statement that is **not** the last statement of its block/method body (a
  trailing `.map` is the legitimately-used return value), and whose result is
  not assigned/consumed. Tree-sitter Ruby has **no** `expression_statement`
  node, so "statement" is expressed structurally: the `map` `call` sits directly
  in a statement-list parent
  (`body_statement`/`block_body`/`then`/`else`/`ensure`/…) and has a non-null
  `nextNamedSibling`. Explicitly do **not** fire when the parent is
  `assignment`/`return`/`argument_list`/`pair`/`binary`/`call` (the result is
  consumed). Suggest `.each`. Conservative: block-form `.map` in non-final
  statement position only.

**Tick-reachability gating (`perf.ts` call graph).** Build a name-keyed call
graph over the workspace def index: for each method `Def`, edges to every def
whose name matches a self-call in its body — a receiver-less `call`, a
`self.NAME` `call`, or a bare `identifier` matching a def name (the same
zero-arg form the recursion rule handles; not shadowed by a local). Omitting the
bare-identifier form under-links zero-arg calls, which would falsely mark a hot
helper non-tick-reachable and soften its hint to Hint — the opposite of intent.
Name-level resolution deliberately over-links — that only _widens_ reachability,
keeping more hints Information, which is the conservative direction. Roots =
every method named `tick` (top-level `def tick args` and scene `def tick`). BFS
from roots. For a rule firing in method `M`:

- `M` reachable from a tick root → **Information** (hot path).
- `M` has ≥1 known caller (in-degree > 0) but is **not** tick-reachable → **Hint
  (severity 4)** (invoked somewhere, not provably per-frame → soften).
- `M` has **no** known callers (in-degree 0) → **Information** (cannot prove
  cold — may be an unmodelled entrypoint or dynamically dispatched).
- A rule firing at top level (outside any method) → **Information** (it runs).

Each file's part of the graph is cached against its tree, so a pass walks only
the files parsed since the last one; the reachability set is rebuilt from those
parts once per pass. `diagnostics.ts` caches its own walk of a file the same
way, and decides per pass what depends on other files (severity, and whether the
project defines the method) or on the cursor.

**fx_demo lock verification (checked against `lsp/client-test.ts`).** In `MAIN`,
`fx_demo` is a top-level `def` that nothing calls (only `spawn_enemy` and
`Geometry.*` are called from `tick`). Its in-degree is 0 → **no known callers**
→ the reachability gate keeps its `array-manipulation` diagnostic at
**Information (3)**. The existing check (client-test line ~545) asserts the
diagnostic exists with the message substring `"while it's being iterated"` and a
`troubleshoot-performance` `codeDescription.href`; it does **not** assert
severity, and severity is unchanged. The pre-existing `mutationDuringIteration`
rule keeps identical behavior; the shared reachability gate leaves no-caller
methods at Information. Therefore this lock check keeps passing.

### 4. Manifest service (P3) — `handlers/manifest.ts`

A standalone pair over raw text (not `Ctx` — toml never enters the ruby index):

```ts
/** drenv.toml validation. Parses via utils/manifest `parseManifest`/`sourceKind`;
 * maps InvalidManifest to a diagnostic. Range: the offending `[dependencies.<name>]`
 * header line located by name scan, else a whole-file line-0 range for a parse
 * error. */
export function manifestDiagnostics(text: string): unknown[];
/** Section/key completion: top-level `[dependencies]`/`[package]`; dependency
 * keys from utils/manifest SOURCE_KINDS (github|url|git|path) plus
 * tag|branch|ref|entrypoint; `[package]` keys root|entrypoint|include. */
export function manifestCompletion(text: string, pos: Pos): unknown[];
```

The completion key sets are the manifest schema — to keep them engine-of-truth
rather than duplicated, **export `SOURCE_KINDS` from `utils/manifest.ts`** and
import it here (the other keys mirror `DependencySpec`/`PackageSpec`, documented
there). `parseManifest` throws on the first error only, so diagnostics report
one issue at a time — acceptable; re-runs on each edit surface the next.

`server.ts` routing: a document whose path basename is **`drenv.toml`** routes
to the manifest handler for diagnostics (didOpen/didChange/didSave) and
completion. **Every other `.toml` is ignored** — no diagnostics, no completion.
The ruby handlers must not touch toml, and the manifest handler must not touch
ruby; `server.ts` branches on `basename(uri) === "drenv.toml"` before ruby
dispatch. Manifest docs are not `.rb`, so they never enter the workspace index
and leave `generation`/`defs`/diagnostics for ruby untouched.

## Definition of done

1. `deno check` clean across `lsp/`.
2. `deno test -A --unstable-kv lsp/` green (new unit tests), and the full repo
   `deno test -A --unstable-kv` stays green.
3. Behavior lock: `deno run -A lsp/client-test.ts deno run -A main.ts lsp` →
   `ALL CHECKS PASSED` (65/65), and again against the compiled binary.
4. `deno fmt --check lsp/src` clean.
5. `lsp/server.ts` shrinks to wiring only (~≤200 lines); no logic left in it
   that belongs to a module.
