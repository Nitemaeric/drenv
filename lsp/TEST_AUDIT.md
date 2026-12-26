# LSP test audit

Audit of the language server tests as of v0.23.0 (`deno test -A --unstable-kv`,
~650 cases across 22 files before this pass). Two questions per feature: what
behaviour is covered, and what does a user do that no test does.

## Summary

- Coverage of **resolution rules** is deep: receivers, constants, mixins, parse
  repair and argument checking each have dozens of cases, most written from a
  proved bug.
- Coverage of **what the user meets while typing** was thin. Almost every test
  indexes a finished snippet and asks one question at one position. Only one
  test (the `if @gizmo.nil?` one) typed key by key; none typed through the real
  server.
- The existing completion, hover, signature and navigation tests each build
  their own fixture with their own cursor helpers (`afterDot`, `afterExact`,
  `onWord`, `at`, five local `at(body, text)` variants in `completion.test.ts`
  alone). A scenario reads as coordinates, not as code with a cursor.
- `lsp/client-test.ts` is the only end-to-end script for completion, hover and
  signature help, and **CI does not run it** (CI runs `deno test` and
  `smoke-test.ts`). Before this pass `server.test.ts` asked for a completion
  over the wire once.

Added in this pass: a shared scenario helper, 3 behaviour test files (see
[What was added](#what-was-added)), one fix, and 14 marked known gaps. All of
them have since been fixed.

## Findings, by priority

`KNOWN GAP` tests state what the user should see and pass while the server still
gets it wrong (`knownGap()` in `src/testing/scenario.ts`); they fail when the
behaviour is fixed, so the marker has to be removed with the fix. The ones below
are all fixed; the open ones are in
[Common code](#common-code-completion-and-documentation). "Before" is what
v0.23.0 did.

### P1: wrong or empty answers in common code

| # | Scenario                                                                                                                                                                  | Before                                                                                                                                       | Status |
| - | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| 1 | `@gizmo` assigned in a top-level `def tick`, then `@gizmo.` inside an `if`, `unless`, `do … end` or `{ }`                                                                 | Empty: the type was read from the nearest block only.                                                                                        | Fixed  |
| 2 | `.nil?` / `.is_a?` on a receiver of unknown type: an ivar nothing assigns, a method or block parameter, `args.state.player`, an undocumented call's result, `items.first` | Empty reply. Every object answers `nil?`, `is_a?`, `respond_to?`.                                                                            | Fixed  |
| 3 | Typing a comment (`# pu‸` at the end of the line)                                                                                                                         | The whole bare list is offered. Only a cursor in the _middle_ of a comment is quiet, which is what the existing test checks.                 | Fixed  |
| 4 | Class-method call on the last line of a class body (`register …` after `def self.register`)                                                                               | The class's own class methods are missing; the cursor resolves to the `class` node and its namespace reads as the outer one. Works mid-body. | Fixed  |

**The `if @gizmo.nil?` report.** The server never offers
`function_with_nil_default_with_local` after a dot; that now holds key by key in
six project shapes and over the wire. Two ways a user still met it, both fixed:

- Gap 2. For an untyped `@gizmo` the server answered `[]`. Editors then fall
  back to their own word lists (VS Code word-based suggestions, Zed and nvim-cmp
  buffer words), and `nil` fuzzy-matches `function_with_nil_default_with_local`.
  Bug 1 made this far more likely: an ivar assigned in a top-level `tick` was
  untyped inside any `if` or block. This is the most probable cause; it cannot
  be confirmed without the user's editor and file.
- Typing the keyword `if` itself. `i`,`f` is a subsequence of
  `functIon…deFault`, and the project's fuzzy matches rank first, so the top row
  for a bare `if` was that function. Once the typed word is a whole keyword,
  functions that only match it fuzzily are left out. A client that keeps
  filtering the list it got for `i` can still show it: the server sends no
  `isIncomplete`.

### P2: wrong rows in the menu

| #  | Scenario                                               | Before                                                                                             | Status |
| -- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ------ |
| 5  | `Player.new("bob").`                                   | Offers the private `initialize`.                                                                   | Fixed  |
| 6  | `Game::`                                               | The full bare list (locals, `puts`, …), not the namespace's constants. An existing test pins this. | Fixed  |
| 7  | `outputs = args.outputs` then `outputs.`               | Empty: a local holding an engine receiver is not followed.                                         | Fixed  |
| 8  | `String.`, `Object.`, `Kernel.`                        | Empty: a core class constant gets no `new`.                                                        | Fixed  |
| 9  | `Geometry.d`, `Geometry.di`, … while typing `distance` | "`d` is not a method on Geometry" is published at each key.                                        | Fixed  |
| 10 | A project `module` on a bare name                      | Sent with the Class kind (icon), not Module.                                                       | Fixed  |

### P3: not covered, lower risk

- **Client-side order.** Ranking tests assert `sortText`. VS Code orders by its
  own fuzzy score first and uses `sortText` only to break ties once a word is
  typed, so "exact > prefix > fuzzy" is the server's intent, not always what is
  on screen. No `filterText`, `preselect` or `isIncomplete` is sent.
- **Stale requests.** A position past the end of the line the server holds is
  answered from a clamped prefix (now tested not to fail or leak functions).
  Nothing tests a completion racing a `didChange` with document versions.
- **Top-level ivars across files** (`@gizmo` assigned in `setup.rb`, used in
  `main.rb`) stay untyped; inside a class the whole workspace is read.
- **Elements**: `items.each { |i| i. }` and `items.first.` have no type.
- **CRLF, tabs, non-ASCII before the cursor**: probed by hand and correct
  (UTF-16 columns), but only `offsetAt` has a test for it.

## Common code: completion and documentation

A later pass over everyday Ruby and DragonRuby code: does the menu list what the
receiver answers, and do completion and hover show its documentation? About 200
cursor positions were asked over stdio against the real 7.25-pro docs, then
written as `src/handlers/common-code.behavior.test.ts`. Nothing was fixed. The
54 `KNOWN GAP` tests there are open. The server has no `completionItem/resolve`:
a row's documentation is what it is sent with.

**As expected**, completion and docs: YARD and plain comments on project methods
(the same markdown in the menu, hover and signature help), inherited, mixed-in,
`attr_*` and class methods, classes, `args.outputs.*`, `args.inputs.*`, a tagged
parameter. Completion only: literals and `Klass.new` in a local or ivar, `||=`,
`&.`, interpolation, `case`, the arms of a ternary, `@return` chains, block
parameters by bare name.

### Wrong answers

| Scenario                                 | Shown                                                                                                                          |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `[1].map { … }.`, `5.times { … }.`       | Hash's methods. `literalClass` reads a brace block as a hash literal. `do … end` and `(&:to_s)` chains are untyped instead.    |
| Hover on `h[:x]`, `h.x`, `{ x: 1 }`      | `Entity#x` of an unrelated project class: the match by name also runs for a symbol, a hash key and a receiver typed as a Hash. |
| Hover on a word in a string or a comment | The docs of any project method with that name.                                                                                 |
| Bare `hp` where the class has its own    | The menu row carries the docs of another class's `hp`; an undocumented own method borrows them.                                |
| `args.gtk.reset`                         | The docs of the `reset` callback. `runtime.md` has two headings of that name and the first wins.                               |

### Documentation missing

- Built-in methods have a placeholder (`` mruby `Array#select` ``), and hover on
  them shows nothing. Rows with a real description, 7.25-pro: Array 6 of 95 (2
  more stop at a colon), Hash 0 of 77, String 0 of 69, number 26 of 84. The 41
  methods every object answers and the Kernel functions have none.
- Engine prose is the first paragraph only, so where that introduces a list it
  ends at the colon: `Geometry.intersect_rect?` reads "Invocation variants:". 31
  of 101 `Geometry` entries do, 88 of 730 across the index.
- `Klass.new(` has no signature help and no hover, even with a tagged
  `initialize`.
- A project method's row has no `detail`: its parameters are not in the menu.
- Hover on a local or ivar says what it is, not its type.

### Completion missing

Each of these offers only what every object answers, or lacks the row:

- **Elements and blocks**: `ps.each { |pl| pl. }`, `5.times { |i| i. }`,
  `ps[0].`.
- **`args.state`**: `args.state.score` after it is assigned, and
  `args.state.player.` after `||= Player.new`.
- **Engine**: `GTK.` and `DR.` (the docs' recommended form; `args.gtk.` works),
  `args.inputs.keyboard.key_down` (only in a table in `inputs.md`),
  `args.outputs.sprites.`, `Kernel.tick_count`, bare `outputs` under `attr_gtk`.
- **Locals and ivars from an expression**: arithmetic, `map`, a ternary, a
  `[Player, nil]` return.
- **Core**: ranges, symbols, `Math.`, `'a b'.split.`, `rescue => err` (neither
  `err` nor `err.message`), exception classes, `for` variables.
- **Words**: keywords, `attr_accessor`, `include`, hash keys in `h[:`,
  `module_function` methods.

### Order

- `player.` lists methods in the order files were indexed: `move!` and `x` of a
  parent before the class's own `equip`.
- `pla` puts the class `Player` above the local `player`: case is ignored, and
  ties go by label.

### To decide

- Signature help is silent for a method with no `@param` or `@return`, plain
  comments included (`draw_all(1,` shows nothing). CHECKLIST.md and
  `signature.test.ts` say so on purpose, so it is not a `KNOWN GAP`. It is what
  most hobby code looks like, and `super(` already shows untyped parameters.

## By feature

**Completion** (`handlers/completion.test.ts`, 77). Covers: engine chains,
literals, one-hop typed locals and ivars, `self`, constants, singleton vs
instance, parenthesized and `::` receivers, the dot in every syntactic position
(hash value, argument, heredoc, next line), comments and strings, the v0.23.0
Object/Kernel/Class/Module groups and ranking. Implementation-first: groups are
identified by `detail === "Kernel"`; ranking suites poke `engine.api.set` to
plant entries; most assert `labels.includes` on one position of a finished
snippet. Untested before: incremental typing beyond one case, backspace, broken
code _elsewhere_ in the file, top-level ivars in nested scopes, duplicates
across groups, user overrides of `nil?`/`new`, no-engine machines.

**Hover** (`hover.test.ts`, 33). Covers: ivars, engine docs, receiver-typed
methods, locals with `@param`, def-site pinning, ambiguity lists, constants,
inherited comments, non-file buffers. Gaps: hover while the line is half typed;
core methods (`items.each`, `x.nil?`) on typed receivers beyond one literal
case; markdown asserted by substring only.

**Signature help** (`signature.test.ts`, 35). Strong on overloads, keywords,
paren-less calls, nested calls. Gaps: typing the arguments key by key; calls on
ivars inside blocks (covered now via the shared scenarios); Kernel functions
(`puts`, `format`) have no signature.

**Navigation** (`navigation.test.ts`, 45). Definition and references across
constants, mixins, operators, `name?`/`name!`/`name=`. Gaps: references from a
_definition_ across files (added); vendored/library targets only in
`client-test.ts`; rename is not implemented.

**Diagnostics** (`diagnostics.test.ts`, 87; `perf.test.ts`, 26). Very thorough
on arity, keywords, splats and duck shapes, mostly negative ("does not flag")
cases from real false positives. Gaps: diagnostics _over time_ (warnings that
appear and clear as a line is typed, gap 9); severity and range asserted rarely
outside syntax errors.

**Manifest** (`manifest.test.ts`, 18). Diagnostics and completion for
`drenv.toml`. Gaps: no end-to-end test that a `.toml` buffer gets them; no
completion of values (versions, sources).

**Resolve** (`resolve.test.ts`, 95; `yard-intel.test.ts`, 10). The receiver
typing rules, constant lookup and method tables. Entirely helper-level
(`receiverType`, `methodsOf`, `lexicalScopes`): correct by design, but bug 1 sat
exactly between two rules each tested alone (ivar typing × nested scope × no
class).

**Workspace** (`workspace.test.ts`, 75; `repair.test.ts`, 17). Indexing,
incremental edits, scan rules, URIs, parse repair with a shape-by-place matrix.
Gaps: `applyEdits` is tested for tree equality, not for what a user then sees
(now exercised by every typed scenario).

**YARD** (`yard.test.ts`, 29). Tag rendering and types; rendering asserted on
exact markdown, which is appropriate here.

**Engine** (`engine.test.ts`, 21; `engine/*.test.ts`, 32). Index building from a
synthesized engine, cache, md parsing, `args` tree. Implementation-first by
nature (exact tables). Gap: the curated `OBJECT_METHODS` / `KERNEL_FUNCTIONS` /
`MODULE_METHODS` lists were verified by hand against DragonRuby 7.25 and mruby
3.0.0; no test pins them to a recorded probe output, so drift is silent.

**Protocol and server** (`protocol.test.ts`, 12; `server.test.ts`, 11;
`doctor.test.ts`, 3). Framing, lifecycle, URI spellings, watched files, a buffer
the parser throws on. Gaps before this pass: no feature request over the wire
except one completion; multi-change `didChange`, whole-document sync, unsaved
buffers seen from other buffers, diagnostics clearing: all added.

## What was added

- `src/testing/scenario.ts`: `given(source | files)` builds a real workspace,
  resolver and a small synthesized engine; the cursor is `‸` (U+2038; `|` is
  Ruby's block-parameter bar). `complete()` returns the menu in client order;
  `type()`, `insert()`, `backspace()` edit through `applyEdits` as `didChange`
  does; `hover()`, `signature()`, `definition()`, `references()`,
  `diagnostics()` return what the user reads.
- `src/testing/client.ts`: an `Editor` that spawns `drenv lsp` and types.
- `src/handlers/completion.behavior.test.ts`: the report, incremental typing,
  shadowing, Kernel on bare names only, engine receivers, class receivers, code
  that does not parse.
- `src/handlers/editor.behavior.test.ts`: hover, signature help, definition,
  references and diagnostics agreeing with completion about one receiver.
- `server.behavior.test.ts`: one editing session over stdio, and a non-project
  folder.

## Closed after the audit

Each has behaviour tests in `completion.behavior.test.ts` or
`editor.behavior.test.ts`.

- Hover and signature help did not follow `outputs = args.outputs`; completion
  did. All three now share one rule, for constants (`Geo = Geometry`) too. The
  hover test that pinned the old answer now expects the engine's docs.
- `Geometry.constants` and the other Module and Object methods completion offers
  were reported as "not a method on Geometry". Diagnostics now read the same
  verified tables; `Geometry.constnats` and `Geometry.new` are still reported.
- `MAX = 3` then `MAX.` offered Class's methods (`new`). A constant now
  completes as the value it holds, and as a class only when it holds one.
- `WIDTH = 16 * 4`, `ALL = load_all` completed only what every object answers. A
  constant is now typed from operators, chains of core methods, Kernel and
  `Math` functions, other constants, and calls with a `@return` tag. The return
  classes (`RETURNS` in `engine/core.ts`) were each called in DragonRuby 7.25;
  no test pins them to the engine.
- `@return [Integer]` and `[Float]` typed nothing, for any receiver: the core
  tables call both `Numeric`.
- `module Game::Tools` completed as a class (`new`, `superclass`), was missing
  from `Game::`, and hover named it `Tools`. A compact `class` was missing from
  `Game::` too, and its `attr_gtk` was not seen. The index now files both under
  their own name in their namespace, as it does the nested form. Diagnostics
  were already right.

## Still open

- A constant completes only what every object answers when its class is not
  certain: a project method without `@return` (its body is not read), an element
  (`LIST.first`, `LIST[0]`), a comparison, sides of `||` or `? :` that differ or
  are unknown, and an `if`, `case` or `begin` used as a value.
- Only constants are typed from an expression. A local or an ivar (`w = 16 * 4`,
  then `w.`) still needs a literal, `Klass.new` or a tag.
- `private` is not read. mruby ignores it, so those methods stay offered.

## Suggested next steps

1. Move new completion cases to `given(…)`; keep the old suites as they are.
2. Run `client-test.ts` in CI, or retire it in favour of
   `server.behavior.test.ts`.
