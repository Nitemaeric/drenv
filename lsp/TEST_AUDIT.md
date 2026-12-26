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
- **CRLF, tabs, non-ASCII before the cursor**: probed by hand and correct
  (UTF-16 columns), but only `offsetAt` has a test for it.

## Common code: completion and documentation

A later pass over everyday Ruby and DragonRuby code: does the menu list what the
receiver answers, and do completion and hover show its documentation? About 200
cursor positions were asked over stdio against the real 7.25-pro docs, then
written as `src/handlers/common-code.behavior.test.ts`. The wrong answers have
since been fixed; 6 `KNOWN GAP` tests are left there, all of something missing:
5 want a description this project has no source for, and `outputs.` by name
alone is not typed on purpose (see [Still open](#still-open)). The server has no
`completionItem/resolve`: a row's documentation is what it is sent with.

**As expected**, completion and docs: YARD and plain comments on project methods
(the same markdown in the menu, hover and signature help), inherited, mixed-in,
`attr_*` and class methods, classes, `args.outputs.*`, `args.inputs.*`, a tagged
parameter. Completion only: literals and `Klass.new` in a local or ivar, `||=`,
`&.`, interpolation, `case`, the arms of a ternary, `@return` chains, block
parameters by bare name.

### Wrong answers

All fixed after v0.23.2; the tests are in the same file, unmarked.

| Scenario                                 | Was shown                                     | Now                                                                                                                                                                                             |
| ---------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `[1].map { … }.`, `5.times { … }.`       | Hash's methods                                | What every object answers, for any brace block and `->(x) { … }.`. The result's own class is still missing.                                                                                     |
| Hover on `h[:x]`, `h.x`, `{ x: 1 }`      | `Entity#x` of an unrelated project class      | Nothing. A symbol or label hovers only where it defines a method (`attr_reader :x`) or names one (`send(:x)`, `&:x`). A core receiver has only its own methods and what the project adds to it. |
| Hover on a word in a string or a comment | The docs of any project method with that name | Nothing, `#{…}` and a class in a YARD type (`[Weapon]`) aside.                                                                                                                                  |
| Bare `hp` where the class has its own    | The docs of another class's `hp`              | Its own comment, else the one it inherits. A class name follows Ruby's lookup too.                                                                                                              |
| `args.gtk.reset`                         | The docs of the `reset` callback              | The method's. The callbacks (`boot`, `did_reset`, …) and class macros of `runtime.md` are no longer listed on `args.gtk.`.                                                                      |

Hover with the cursor just past a word now answers for that word: at the end of
`@x` it used to show a method `x`.

### Documentation missing

- Built-in methods have a placeholder (`` mruby `Array#select` ``). Hover names
  the class and, where the verified tables have it, what the call returns, but
  not what it does. Rows with a real description, 7.25-pro: Array 8 of 117,
  number 42 of 145, Hash (121), String (109), Range (58) and Symbol (16) none.
  The 41 methods every object answers and the Kernel functions have none. All
  that the engine's docs and source say is used: it ships patches to mruby, not
  mruby's source or docs. The rest needs a table written by hand (about 500
  entries, and Ruby's own docs are wrong where mruby differs) or a second source
  to download.

### Completion missing

All fixed; see [Closed](#closed-after-the-audit).

### Order

Both fixed; see [Closed](#closed-after-the-audit).

### Sweep of the engine's samples

The samples shipped with DragonRuby 7.25-pro (`samples/` in the drenv version
directory: 228 apps, 269 Ruby files, 46,816 lines) were read, never written or
copied here. Each app was indexed as its own project and every position asked.
The code runs, so the method after a dot is one the menu should list, and a
warning is a likely false positive. Diagnostics of 249 app files and 1,513 menus
were asked again over stdio: all equal. No handler threw; completion took 0.3 ms
(median), 12 ms at most.

| Question                                  | Result                                                          |
| ----------------------------------------- | --------------------------------------------------------------- |
| Menu after a dot lists the method used    | 9,388 of 30,475 (31%); 4,336 of them are `args.` itself         |
| Menu on a bare name lists it              | 22,965 of 27,000 (85%)                                          |
| Listed method is described                | 7,622 of 9,388; 848 placeholder, 741 none, 177 cut off          |
| Hover on a called method shows anything   | 9,188 of 30,475 (30%)                                           |
| Signature help inside written parentheses | 974 of 3,354; see [Signature help](#signature-help-since-fixed) |
| Error or warning severity                 | 19 in 10 files, all false; 0 since the fixes                    |
| Information or hint                       | 117: 85 Array primitives, 17 recursion, 12 bulk append, 3 other |

Since the completion work listed under [Closed](#closed-after-the-audit), by the
same sweep:

| Question                                | Before           | After            |
| --------------------------------------- | ---------------- | ---------------- |
| Menu after a dot lists the method used  | 9,386 of 30,475  | 18,560 of 30,475 |
| Menu on a bare name lists it            | 22,956 of 26,993 | 25,919 of 26,993 |
| Hover on a called method shows anything | 9,384 of 30,475  | 11,789 of 30,475 |
| Diagnostics                             | 117              | the same 117     |

What the 21,087 dots missed before it were called on:

| Receiver                                                        | Missed |
| --------------------------------------------------------------- | ------ |
| `state.` and `state.name.`                                      | 7,832  |
| A local                                                         | 2,585  |
| `inputs.`, `outputs.` and below (`keyboard.key_down.`)          | 2,163  |
| A call's result                                                 | 1,773  |
| A method parameter                                              | 1,630  |
| A constant: `Kernel` 442, `DR` 356, `Layout` 314, `Grid` 184, … | 1,607  |
| A block parameter                                               | 1,501  |
| An ivar                                                         | 636    |
| `list[0].`                                                      | 633    |
| Other                                                           | 727    |

- **False positives.** All fixed, each checked by running the calls in the 7.25
  engine, and the sweep repeated: none left, and the 117 informations and hints
  are unchanged. `Geometry.rect` (11) and `Geometry.angle_vector` (1) are
  `alias_method`s, now indexed with the original's parameters; ten native
  methods in no doc or source are listed in `engine/core.ts`.
  `Geometry.distance(*points)` is reported only when it already has too many
  arguments (`...` and `**opts` too). `def id = raise "…"` (5, one file) is
  parsed as `raise("…")`, so the method is indexed; the grammar has no rule for
  it.
- **Advice on code that is fine.** `Array` primitives are the documented slower
  form, so those 85 are right but frequent. Recursion is flagged on `heapify`
  and on `rect.map { |r| to_world_space camera, r }`, which are shallow.
- **Bare names.** 2,801 of the 4,035 missing are `state`, `outputs`, `inputs` or
  `args` in files with `attr_dr`, which works after the dot. `for` variables and
  GLSL-like helpers (`vec4`) are most of the rest.
- **`outputs.` with no `attr_dr`.** 721 are an `attr_accessor :outputs` or a
  parameter of that name.
- **Hover by name alone.** It showed a project method on 885 hash keys (`x:`,
  `y:`), 210 symbols, 1,052 words in comments and 112 in strings: fixed. It
  still does on calls whose receiver has no type (859), on purpose: it says
  which class the method is from, and lists them when there are several.

### Signature help, since fixed

It was silent, on purpose, for a method with no `@param` or `@return`, and for
every `Klass.new(`. It now shows the parameters as written, with the comment.
The same samples, asked inside written parentheses before and after:

| Calls                  | Before       | After        |
| ---------------------- | ------------ | ------------ |
| All                    | 166 of 3,354 | 974 of 3,354 |
| Bare, a project method | 0 of 603     | 598 of 603   |
| `Klass.new(`           | 0 of 178     | 175 of 178   |

The diagnostics of all 269 files are unchanged, byte for byte.

- `Klass.new` is the class's own `def self.new`, else the nearest `initialize`,
  inherited and mixed in ones included; hover on `new` shows the same method.
- Still silent: a receiver or method that does not resolve, a union whose
  classes each have their own, several top-level defs in other files, and a
  class reopened in other files whose parameters differ (this one used to show
  whichever was indexed last). `Point = Struct.new(:x)` has no `initialize` to
  show. Methods written in C and built-ins (`puts`) are not covered.
- `(a, b)`, `&blk` and `...` used to be left out of the label. They are shown,
  for tagged methods too.
- Tests changed because they expected silence: "stays quiet for an untyped,
  unreachable or unknown bare call" (`signature.test.ts`) and "types a parameter
  until it is assigned" (`yard-intel.test.ts`). Two `KNOWN GAP`s for `new` are
  closed (`common-code.behavior.test.ts`).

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

- `args.state.` listed nothing. It lists the fields the project assigns in any
  file (nested ones, hash keys and `state = args.state` included, not the name
  being typed) and the members `runtime.md` documents. A field has the class its
  writes agree on: `nil` counts only alone, `+=` keeps the class, and one write
  of unknown class leaves the field untyped. `$state`, `$outputs` and the other
  globals `runtime.rb` sets are the same chains.

- `outputs`, `state` and the other `AttrDR` methods worked before a dot but were
  not listed as bare names in a class with `attr_gtk`. They are, documented.

- `GTK.`, `DR.`, `Layout.` and `Grid.` list what `args.gtk`, `args.layout` and
  `args.grid` do, and `Kernel.` its ticks and functions. The members the docs
  leave out (`keyboard.key_down.space`, `mouse.buttons.left.held_at`) are read
  from the engine's classes (`engine/surface.ts`); all of them were found on the
  objects of the running 7.25 engine. `args.outputs[:hud]` is a set of outputs,
  `args.outputs.sprites` an Array, `Grid.w` and `tick_count` numbers
  (`ENGINE_VALUES`, probed). None of it is used by diagnostics.

- `ps[0].`, `ps.first.` and the parameters of a block (`ps.each { |pl| pl. }`,
  `each_with_index`, `5.times { |i| i. }`) had no type. A list now has the class
  its literal, its `<<`/`push` calls and `Array<Player>` tags agree on; a list
  of several classes, or with one element of unknown class, has none.

- A local or an ivar needed a literal, `Klass.new` or a tag. Both are now typed
  from the expressions a constant is (`w = 16 * 4`, `pl = Player.find 'a'`). A
  local has the class of the write that surely ran last, else what all its
  writes agree on; an ivar what all its writes agree on, `nil` aside. `x *= 3`
  used to give `x` the class of the `3`.

- Ranges, symbols, errors, `Math.` and results in a chain (`'a b'.split.`,
  `(16 * 4).`) completed nothing of their own. `for` and `rescue => err`
  variables were not listed and had no type. The core tables now have every
  method that both the running 7.25 engine and standard Ruby give the class, and
  the methods `numeric.rb`, `string.rb` and `geometry.rb` add. `Hash#sum` and
  `Integer#pred` are gone: the engine does not have them. Exception and other
  core classes are listed as bare names.

- After an edit, completion reads again only the edited file for the fields and
  variables it knows: 5 ms in a project of 10,000 lines, 30 ms in one of 80,000.

- Keywords were not in the menu. They are where code can start, not where a name
  is given (`def go n`, `|n|`, `for n`, `:n`). Each was run in the 7.25 engine,
  so `defined?` (raises), `BEGIN` and `END` (syntax errors) and `redo` (acts as
  `next` in a block) are left out. One typed in full leads the menu.
- `h[:` listed every bare name. It lists the hash's symbol keys, for a literal,
  a variable and a hash in `args.state`, and nothing when none are known. `:` is
  a trigger character now; after a label (`x:`) the reply is empty.
- A class or module body listed none of what it calls. It has `attr_accessor`,
  `include`, `define_method` and the rest a class answers, and `attr_dr`,
  `attr_sprite` and DragonRuby's other macros with the engine's docs; a class
  method has `new` too. `private`, `public` and `protected` say that they hide
  nothing in DragonRuby. All were called in a class of the 7.25 engine.
- `module_function :twice` and `module_function def twice` put the method on the
  module. The gap test here asked for it after a `module_function` with no name,
  which was wrong: DragonRuby's mruby ignores that, and `Util.twice` raises. It
  is not offered, and the word's own row says so.
- `player.` listed methods in the order files were indexed. A class's own come
  first, then each ancestor's in Ruby's lookup order.
- `pla` put the class `Player` above the local `player`. A prefix in the same
  case now ranks above one in another.
- A project method's row shows its parameters and `@return`
  (`equip(weapon, slot: :right) → Weapon`), by signature help's rules: nothing
  where copies in other files differ. Its comment is the nearest class's; it was
  missing when an override and its parent both had one.
- Engine prose stopped at its first paragraph, so 89 entries ended at a colon
  (`Geometry.intersect_rect?` read "Invocation variants:"). It goes on through
  the list to the first paragraph that says something, with an example of up to
  15 lines where the text introduces one; none ends at a colon now.
- Hover on a local or an ivar gives its type where that is certain, by the rules
  completion uses (`Type: Player`, `Array<Player>`, `args.outputs`). A local
  being assigned shows what it is given; a tagged parameter, its tag.
- Hover on a built-in method showed nothing. It says whose it is and what the
  call returns (`Array#select — mruby`, `Returns Array`), from the tables probed
  in the engine; on `attr_dr` and the other macros, the engine's docs. A
  description is still missing. In the samples 425 more of the 10,103 calls the
  sweep asked about have a hover, and the 117 diagnostics are the same.
- `attr :hp` was read as a reader, so `hp=` was missing. In DragonRuby `attr` is
  `attr_accessor`, for every name it is given (`attr :x, :y`), in a class, a
  module and `class << self`; each was run in the 7.25 engine. Ruby 1.8's
  `attr :hp, true` raises a `TypeError` there, so it has no rule of its own.

## Still open

- A variable completes only what every object answers when its class is not
  certain: a project method without `@return` (its body is not read), an element
  of a mixed list, a comparison, sides of `||` or `? :` that differ or are
  unknown, and an `if`, `case` or `begin` used as a value.
- `outputs.` where `outputs` is an `attr_accessor` or an untagged parameter (721
  in the samples) has no type: the name alone would be a guess. The `KNOWN GAP`
  for it records that choice.
- What built-in methods do is not described (5 `KNOWN GAP`s: `Array#select`,
  `String#upcase`, `Hash#fetch`, `nil?`, `puts`). The engine ships no text for
  them, and standard Ruby's docs are not to be used.
- `private` is not read. mruby ignores it, so those methods stay offered.

## Suggested next steps

1. Move new completion cases to `given(…)`; keep the old suites as they are.
2. Run `client-test.ts` in CI, or retire it in favour of
   `server.behavior.test.ts`.
