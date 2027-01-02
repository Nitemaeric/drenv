# drenv lsp — feature checklist

`drenv lsp` is the self-contained language server for a DragonRuby project. It
learns mruby, DragonRuby GTK, and the project's own Ruby from the engine install
and the workspace. It does not run CRuby, RuboCop, or a gem.

Two bars, used for different rows:

- **ruby-lsp** (Shopify) is the bar for editor features: completion, hover,
  signature help, navigation, symbols, diagnostics.
- **Solargraph** is the bar for YARD. Tags there drive completion and
  signatures, not only hover text.
- **Steep**, **Sorbet**, and **TypeProf** are CRuby type systems (RBS or
  `.rbi`). They are listed so the comparison is complete. They are not
  dependencies and not a model for mruby.
- **RuboCop's LSP** is a linter. Out of scope.

Status: `shipped`, `partial`, `gap`, `next`, `later`, `out`.

`later` waits until completion, hover, signature help, definition, references,
and diagnostics are solid. `out` is a CRuby, Rails, or formatting feature this
server will not grow. The YARD cut below has shipped.

## Completions

Show every method the engine or the project can actually reach.

- [x] `args.*` from the installed engine, including nested chains. `shipped`
- [x] Engine modules (`Geometry`, `Easing`), including `def self` and
      `class << self` in the engine's own sources. `shipped`
- [x] mruby core on literal receivers, plus DragonRuby extensions from
      `docs/api`. `shipped` (plain mruby is the one curated table; the engine
      ships patches, not the upstream method tables)
- [x] Constant-receiver variants the engine documents (`Array.filter_map`).
      `shipped`
- [x] One hop from a local or `@`/`@@` variable: literal RHS, `Klass.new`, or a
      unique `@return`. `shipped`
- [x] Superclass and `include`d instance methods on a typed instance. `shipped`
- [x] A receiver of unknown type completes what every object answers (`nil?`,
      `is_a?`), and nothing else. `shipped`
- [x] `String.`, `Object.`, `Kernel.` complete Class's or Module's methods.
      `shipped`
- [x] A constant holding a value (`MAX = 3`, `HERO = Player.new`) completes as
      that value; one holding a class completes as the class. `shipped`
- [x] A computed constant (`WIDTH = 16 * 4`, `ALL = load_all`) completes as its
      result where operators, core methods or `@return` make it certain.
      `shipped`
- [x] Locals, ivars, `args.state` fields, list elements, and block, `for` and
      `rescue` variables complete as the class of what the code gives them, when
      that is certain. An ivar's writes are those of the class, its subclasses
      and its `attr_accessor`; `player.hp` completes as what `@hp` holds.
      `shipped`
- [x] `GTK.`, `DR.`, `Layout.`, `Grid.`, `Kernel.` and `Math.` complete their
      members, and `Math::` its constants too; `attr_gtk`'s readers complete by
      bare name and on an instance (`game.`). `shipped`
- [x] `Game::` completes the namespace's constants and class methods, not the
      bare list. `shipped`
- [x] Bare completion is locals, constants, and methods reachable on `self`.
      Nothing where a new name is given (`def n`, `|n|`, `:n`), only constants
      after `class` and `<`, and the globals after `$`. `shipped`
- [x] `@` and `@@` names from the enclosing class chain. `shipped`
- [x] `Factory.` completes `def self.build`, inherited singleton methods,
      `extend`, and one level of `class << self`. Instance methods stay on the
      instance. `shipped`
- [x] `@param`, `@type`, and `@return` change what completes. A `@param` holds
      until that name is assigned. `@type` binds the next assignment only.
      `@return` is one hop. A comma union completes every arm. `shipped`
- [x] `@!method` and `@!attribute` complete, hover, and define like real defs.
      `[r]` / `[w]` / `[rw]` follow YARD. `shipped`
- [x] A dot typed as the last statement before `end` keeps the enclosing `class`
      / `module` in the index, so it completes like any other dot. `shipped`
- [x] So does anything else left open while typing: `(`, `[`, `{`, `if` /
      `unless` / `while` / `case`, `do |x|`, a string, a `def` or `class` line
      without its `end`, a trailing operator, comma or `=`. Completion, hover,
      definition and signature help work at the cursor (`pl.hit(` signs the
      call, `foo(pl.` completes) and in the rest of the file. It relies on the
      file being indented the usual way; a file that is not degrades to the
      parser's own recovery. `shipped`
- [x] A dot completes wherever the expression sits: hash value, element,
      argument, keyword value, splat, interpolation, operand, block body, or
      ternary branch. `shipped`
- [x] Space before the dot (`pl .`) and a leading-dot line continuing a chain
      complete like `pl.`. `shipped`
- [x] Keywords, where code can start and not where a name is given; those the
      engine cannot run (`defined?`) are left out. `shipped`
- [x] What a class or module body calls (`attr_accessor`, `include`, `attr_dr`),
      and a hash's symbol keys in `h[:`. `shipped`
- [x] `module_function :name` methods on their module. `shipped`
- [x] A class's own methods first, then each ancestor's; a project method's row
      shows its parameters and `@return`. `shipped`
- [ ] `require` path completion. `out` — DragonRuby has no gem load path.
      Vendored libraries are indexed as source.
- [ ] Ruby keyword snippets. `out` — the editor owns snippets. ruby-lsp and
      Solargraph do not invent `def`/`class` templates in the server.

## Hover and documentation

- [x] Engine markdown on engine and core methods. `shipped`
- [x] Engine hover reads the call under the cursor: its receiver must be an
      engine chain (`args.outputs`, `Geometry`). A local, a user method, or
      `my_outputs.solids` on the same line is not engine API. `shipped`
- [x] Hover, completion and signature help share one engine-receiver test:
      `$args.`, `@args.`, `self.args.`, `$gtk.`, `$gtk.args.` and, in a class
      with `attr_gtk`, the bare `outputs.` / `inputs.` / `keyboard.` / `gtk.`.
      An alias (`outputs = args.outputs; outputs.`, `Geo = Geometry; Geo.`) is
      followed by all three, when every assignment that can have run last says
      the same. `args` is the engine's unless something else binds it: `*args`,
      a block's `|args|`, `args = { … }`, a `def args`. So is `@args`, unless
      something else is assigned to it. `shipped`
- [x] A method the project redefines on an engine module
      (`module Geometry; def self.distance`) hovers as the project's def and
      says it overrides the engine's, as definition and diagnostics already
      treat it. `shipped`
- [x] A word in a string or comment, a hash key and a symbol are not calls: they
      show no method that shares the name. `#{…}`, `send(:x)`, `&:x`,
      `attr_reader :x` and a class in a YARD type still hover. A method on an
      array, hash, string or number is never one of a project class. `shipped`
- [x] A local or an ivar shows its type, where completion is certain of it. A
      built-in method shows its class and what it returns. `shipped`
- [ ] Descriptions of mruby's built-in methods. `gap` — the engine ships none.
- [x] Hover works in buffers that are not files (`untitled:`, `git:`): "defined
      in" names the buffer's path. `shipped`
- [x] Leading comments rendered as markdown, with RDoc `+code+`. `shipped`
- [x] YARD rendered on hover: `@param`, `@return`, `@yield`, `@yieldparam`,
      `@yieldreturn`, `@raise`, `@note`, `@deprecated`, `@see`, `@example`.
      Constant paths link when the workspace defines them. Each `@overload`
      renders as its own signature with its own tags. `shipped`
- [x] A parameter hover shows its `@param` line. `shipped`
- [x] `@overload` is a set of signatures, chosen by argument count. `shipped`
- [x] `@!method` / `@!attribute` carry their own doc. `shipped`
- [x] An override with no tags inherits `@param` and `@return` from the nearest
      ancestor method of the same name and singleton bit. A written tag stops
      the walk for that tag only. `shipped`
- [ ] A documentation search palette (Solargraph). `out` — hover is the LSP
      equivalent.

## Signature help

- [x] Engine methods, paren-less calls included, with the active argument: the
      one the cursor is in or touching, until a comma. `shipped`
- [x] User methods, tagged or not: with no `@param` / `@return`, the parameters
      as written and the comment. Quiet when the method is not certain. Engine
      signatures stay exact. `shipped`
- [x] `Klass.new(` shows the class's own `self.new`, else its `initialize`,
      inherited ones included. Hover on `new` shows the same method. `shipped`
- [x] `@param` names and types on that signature. `shipped`
- [x] Bare calls and `self.` calls: the method `self` reaches in the enclosing
      class chain, then a top-level def. `shipped`
- [x] Help ends at the closing paren, and a paren-less call's at its block. An
      enclosing call takes over. `shipped`
- [x] Writers and index calls (`x.name =`, `x[`, `x[i] =`), and calls in a `#{`
      of a string not closed yet. `shipped`
- [x] Without parentheses, help appears after the space that follows a method
      name taking arguments, and follows the commas, on later lines too.
      `shipped`
- [x] An argument that is itself a call (`go(1, pl.foo`) keeps the outer
      signature until it opens its own arguments. `shipped`
- [x] Keyword arguments highlight the parameter of that name, wherever written,
      half-typed ones included; other keys go to `**`. Over an optional
      positional, a word that starts a keyword and reads nothing is that
      keyword. `shipped`
- [x] `@overload` picked by the written or half-typed keyword names, then by
      argument count when one variant fits. A positional argument rules out a
      keyword variant with no place for it. Past the last comma, the variant
      must have room for the argument being typed. Zero or several fits stay
      quiet. `shipped`

## Navigation

- [x] Definition for methods, lexically resolved constants, locals, and
      parameters. Constants include values (`MAX = 3`, `Point = Struct.new(…)`),
      bare or as `Kid::MAX`, with hover. `Kid::MAX` also finds a `MAX` from
      `Kid`'s superclass or mixins, but never a top-level one.
      `Point = Struct.new(:x, :y) do … end`, `Data.define(:x)`, `Module.new` and
      `Klass = Class.new(Base) do …
      end` are classes: the block's methods,
      the members `x`, `x=`, and `Base`'s methods are on their instances.
      `shipped`
- [x] Constants follow Ruby's cref: compact `class Game::Enemy` is one scope, so
      `Player` there is `::Player`; then the innermost scope's ancestors, then
      top level. Hover and definition agree. `shipped`
- [x] Mixin and superclass names follow the same cref: `include X` in
      `module A::B; class C` is `A::B::C::X`, `A::B::X`, then `::X`, never
      `A::X`. `shipped`
- [x] `Factory.build` jumps to `def self.build`, `Factory.new` to the
      `initialize` it runs. `shipped`
- [x] A call on a typed or constant receiver jumps to the one override Ruby
      calls, the same def hover names: `include`s before the superclass, and
      `extend` for `Kid.walk`. An instance method called on the class, or a
      class method on an instance, answers nothing. On a core value (`[].clear`,
      `{ x: 1 }.x`) only a method the project adds to that class counts.
      `shipped`
- [x] A bare `x` and `self.x` reach only the side `self` is on: instance methods
      in `def y`, class methods in `def self.y` and the class body. After the
      class chain comes a top-level `def x`, then a subclass's `x`, never an
      unrelated class's; in a module or a block the match by name stays when
      none of those has it. `shipped`
- [x] Mixins follow Ruby's `ancestors`: `include A, B` and `extend A, B` put `A`
      first, a later `include` is nearer, a repeated one does nothing, and
      `prepend P` answers before the class's own method, in `class << self` too.
      Hover, definition, completion and signature help share it. `shipped`
- [x] A module's `def self.helper` stays on the module: `Kid.helper` through
      `extend Walk` and `Kid.new.helper` through `include Walk` hover, jump,
      complete and sign nothing. A superclass's `Kid.create` still does.
      `shipped`
- [x] A typed receiver whose whole chain is in the workspace and lacks the
      method (`A::B::C.new.ax`, `Kid.new.only_other`) hovers and jumps nowhere,
      as completion offers nothing. The match by name stays when the receiver
      does not type or its chain has an engine or core class, an unresolved
      superclass or mixin, `method_missing`, or a method name or module that is
      computed (`define_method(name)`, `include MODS[0]`). `shipped`
- [x] A tag may name a base class: `e.roar` after `@param e [Entity]` reaches
      the subclass that has `roar`. After `e = Entity.new` it does not.
      `shipped`
- [x] Methods a class gets from elsewhere are found: a top-level `def` or
      `include`, patches of `Object`, `Module` and `Class`, `K.include M`,
      `obj.extend(M)`, `K.class_eval`, `def K.x`, `class << K`, a `base.extend`
      in `def self.included(base)`. Hover, definition, completion and signature
      help agree. Two are not in the menu after a dot: a top-level `def`, and an
      addition to a receiver that does not type. `shipped`
- [x] `attr_reader(*FIELDS)` adds the names where `FIELDS` is a list written
      out. `undef_method :x` and `undef x` end the lookup, `remove_method :x`
      uncovers the inherited one. `self.class.x` is a call on the class.
      `shipped`
- [x] Operators are calls on their receiver: `v + w`, `v += w`, `-v`, `v[0]`,
      `v[0] = 1` and `v != w` (`==`) hover and jump to the def in `v`'s class,
      or to nothing. On a receiver that does not type, a binary or unary
      operator lists every class's. `shipped`
- [x] References. Locals and parameters stay inside the method. `name`, `name?`,
      `name!`, and `name=` stay apart. An operator method lists its definitions
      and the syntax that calls it, started from any of them, `+=` and `&:+`
      included. `shipped`
- [x] The cursor reads the name Ruby reads: `a!=b` is `a`, `save!` and `empty?`
      keep their suffix. Hover, definition and references agree. `shipped`
- [ ] References match the word, not the resolution. Accepted until a semantic
      pass is cheaper than the false positives it removes. `partial`
- [ ] Workspace symbol search. `later` (ruby-lsp, Solargraph, Sorbet)
- [ ] Document symbols / outline. `later`
- [ ] Type hierarchy. `later` — `ancestors()` already walks it
- [ ] Rename. `out` until the rows above are solid (ruby-lsp has it;
      Solargraph's is experimental)

## Diagnostics

Warn only where the server owns the whole surface.

- [x] Syntax errors from the tree. A dot left at the end of a line is underlined
      at the dot, and an unclosed bracket or block on its own line, not across
      the code it would swallow. `shipped`
- [x] A file the parser throws on gets one error, on its first line, and no
      defs, not a stale tree. `shipped`
- [x] A file with a syntax error re-indexes in bounded time: about twice a clean
      file at 1,500 lines, however many places are broken, and about the time of
      a clean file for one bracket left open above thousands of lines. `shipped`
- [x] A file whose tree is thousands of levels deep (a generated `+` chain)
      keeps its definitions and diagnostics. `shipped`
- [x] Syntax trees are freed when a file is re-indexed or removed, so a long
      editing session does not exhaust the parser's memory. A parse that fails
      does not stop later ones. `shipped`
- [x] Unknown method, arity, keywords, and duck shapes for `Geometry` and
      `Easing` only. A method the project defines on either module is never
      warned, and completes after `Geometry.`. Nor is a name still being typed,
      until the next edit elsewhere or a save; nor are the arguments of a call
      still being written. A shape leaves out what the method only probes
      (`rect.anchor_x || 0`). `shipped`
- [x] Performance hints from the engine guide, at Information. `shipped`
- [x] `drenv.toml` keys and unknown keys. `shipped`
- [ ] Core classes (`Array`, `String`, …) never get those warnings. They have
      methods the docs do not list. `shipped` behavior, keep it
- [ ] YARD type mismatches. `out` of the next cut. Solargraph's checker and
      Steep/Sorbet diagnostics need a closed world this server does not have.
- [ ] RuboCop. `out`

## What ruby-lsp offers that waits or is out

- [ ] Formatting, format-on-type. `out` — would shell out to RuboCop or
      syntax_tree. The plan already excludes formatting.
- [ ] Semantic tokens. `later`
- [ ] Folding ranges, selection ranges. `later`
- [ ] Inlay hints. `later`
- [ ] Code actions. `later`, and never RuboCop autocorrect
- [ ] Code lens and a test runner. `out` — DragonRuby is not minitest/Rails
- [ ] Document highlight. `later`
- [ ] ERB and Rails. `out`

## Project services

- [x] Activates for `dragonruby`, `mygame`, or a root `drenv.toml`. Any other
      workspace gets an idle server. `shipped`
- [x] Indexes `mygame/` and `vendor/`. A `path:` dependency is not indexed
      twice. `shipped`
- [x] One file on disk is one index entry, however the client spells it: a
      symlinked root or file, `//`, `.` and `..`. `shipped`
- [x] Engine index cached under `~/.drenv/cache/lsp`. `shipped`
- [x] `drenv lsp doctor`. `shipped`

## Comparison, one line each

| Server      | What drenv should take from it                                                                                                                    |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| ruby-lsp    | Completion, hover, signature help, definition, references, symbols, fast index. Not RuboCop, tests, ERB, or formatting.                           |
| Solargraph  | YARD tags as types: `@param`, `@return`, `@type`, `@overload`, `@!method`, `@!attribute`. Not the type-checker levels, `@!macro`, or `yard gems`. |
| Steep       | Nothing to run. RBS does not describe mruby or GTK.                                                                                               |
| Sorbet      | Nothing to run. `sig` and `.rbi` are a different language.                                                                                        |
| TypeProf    | Nothing to run. It interprets CRuby.                                                                                                              |
| RuboCop LSP | Nothing to run.                                                                                                                                   |

## YARD as a type source

Shipped. Hover already rendered tags. The same tags now change completion and
signature help. Each tag is parsed once, when the file is indexed. Hover,
completion, and signatures read that parse.

In:

- `@param [Type] name` types that parameter until a later assignment of the same
  name.
- `@type [Type]` types the next local, `@ivar`, or `@@cvar` assignment.
- `@return [Type]` types a call. Still one hop. The result is not used to type
  the next call.
- A comma-separated union completes the union of the methods. Completion is
  generous.
- `Array<T>` and `Hash{K => V}` complete as `Array` and `Hash`. `A::B` resolves
  like any other constant.
- `@!method` and `@!attribute` become definitions: completion, hover, and
  definition.
- `@overload` supplies signature help when the keyword names or the argument
  count select one variant. A cursor past the last comma counts the argument
  being typed. When no single variant is selected, signature help stays quiet.
- A method with no `@param` or `@return` inherits them from the nearest ancestor
  method of the same name and the same singleton bit.
- `Factory.` lists singleton methods (own, inherited, `extend`). `class << self`
  methods are singletons of the enclosing class.

Out of this cut:

- `@!parse`, `@!macro`, `@!scope`, `@generic`.
- Duck types (`#x`) do not invent methods.
- No new diagnostics. A YARD type is a completion hint, not a proof.
- No generic solver. The outer class is enough.
- No yardoc database and no gem install.

Quality: correct labels and signatures first, then the cost of a completion,
then fewer lines. A smaller pipeline beats a port of Solargraph.
