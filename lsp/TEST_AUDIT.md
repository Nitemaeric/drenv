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
[What was added](#what-was-added)), one fix, and 14 marked known gaps.

## Findings, by priority

`KNOWN GAP` tests state what the user should see and pass while the server still
gets it wrong (`knownGap()` in `src/testing/scenario.ts`); they fail when the
behaviour is fixed, so the marker has to be removed with the fix.

### P1: wrong or empty answers in common code

| # | Scenario                                                                                                                                                                  | Today                                                                                                                                        | Status                                                                                      |
| - | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1 | `@gizmo                                                                                                                                                                   |                                                                                                                                              | = Gizmo.new`in a top-level`def tick`, then`@gizmo.`inside an`if`,`unless`,`do … end`or`{ }` |
| 2 | `.nil?` / `.is_a?` on a receiver of unknown type: an ivar nothing assigns, a method or block parameter, `args.state.player`, an undocumented call's result, `items.first` | Empty reply. Every object answers `nil?`, `is_a?`, `respond_to?`.                                                                            | KNOWN GAP ×6                                                                                |
| 3 | Typing a comment (`# pu‸` at the end of the line)                                                                                                                         | The whole bare list is offered. Only a cursor in the _middle_ of a comment is quiet, which is what the existing test checks.                 | KNOWN GAP                                                                                   |
| 4 | Class-method call on the last line of a class body (`register …` after `def self.register`)                                                                               | The class's own class methods are missing; the cursor resolves to the `class` node and its namespace reads as the outer one. Works mid-body. | KNOWN GAP                                                                                   |

**The `if @gizmo.nil?` report.** The server never offers
`function_with_nil_default_with_local` after a dot; that now holds key by key in
six project shapes and over the wire. Two ways a user still meets it:

- Gap 2. For an untyped `@gizmo` the server answers `[]`. Editors then fall back
  to their own word lists (VS Code word-based suggestions, Zed and nvim-cmp
  buffer words), and `nil` fuzzy-matches `function_with_nil_default_with_local`.
  Bug 1 made this far more likely: an ivar assigned in a top-level `tick` was
  untyped inside any `if` or block. This is the most probable cause; it cannot
  be confirmed without the user's editor and file.
- Typing the keyword `if` itself. `i`,`f` is a subsequence of
  `functIon…deFault`, and the project's fuzzy matches rank first, so the top row
  for a bare `if` is that function (KNOWN GAP). The server offers no keywords
  and ranks fuzzy matches on two letters.

### P2: wrong rows in the menu

| #  | Scenario                                               | Today                                                                                              | Status     |
| -- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------- | ---------- |
| 5  | `Player.new("bob").`                                   | Offers the private `initialize` (and methods under `private`).                                     | KNOWN GAP  |
| 6  | `Game::`                                               | The full bare list (locals, `puts`, …), not the namespace's constants. An existing test pins this. | KNOWN GAP  |
| 7  | `outputs = args.outputs` then `outputs.`               | Empty: a local holding an engine receiver is not followed.                                         | KNOWN GAP  |
| 8  | `String.`, `Object.`, `Kernel.`                        | Empty: a core class constant gets no `new`.                                                        | KNOWN GAP  |
| 9  | `Geometry.d`, `Geometry.di`, … while typing `distance` | "`d` is not a method on Geometry" is published at each key.                                        | KNOWN GAP  |
| 10 | A project `module` on a bare name                      | Sent with the Class kind (icon), not Module.                                                       | Not tested |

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

## Suggested next steps

1. Decide gap 2: answer an untyped receiver with Object's methods (changes the
   pinned "returns nothing for … an untypeable receiver" test).
2. Fix gaps 3 and 4 (both are the cursor at the end of a node resolving to its
   parent).
3. Move new completion cases to `given(…)`; keep the old suites as they are.
4. Run `client-test.ts` in CI, or retire it in favour of
   `server.behavior.test.ts`.
