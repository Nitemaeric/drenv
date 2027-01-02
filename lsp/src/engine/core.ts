// The one deliberate, documented exception to engine-derivation.
//
// The engine ships `docs/oss/mruby/dragonruby-mruby-*.patch` — DIFFS against
// upstream mruby 3.0.0 (`git checkout 3.0.0` per dragonruby-mruby.readme.txt,
// then apply). Across all 9 patches they add only FIVE `mrb_define_method`
// calls (`Kernel#rand`, `Kernel#srand`, `Random#initialize|rand|srand`); the
// full mruby core method tables (`each`/`map`/`reduce`/…) live in the UNSHIPPED
// upstream mruby source. They therefore cannot be engine-derived. This curated
// table (with OBJECT_METHODS and KERNEL_FUNCTIONS below) is plain-mruby-3.0.0
// core, and these are the only hand-maintained method lists in the index. DragonRuby's own
// core-class extensions (map_2d, lerp, …) are engine-derived from
// `docs/api/*.md` and layered on top of this baseline; see
// EngineIndex.coreMethods.
//
// Each name is in `instance_methods` of the class in the running DragonRuby
// 7.25 engine and in standard Ruby's class of that name; operators, setters
// and `__`-prefixed internals are left out. "Numeric" is Integer and Float,
// "Exception" every error.
export const CORE_BASELINE: Record<string, string[]> = {
  Array: [
    "each",
    "each_with_index",
    "map",
    "map!",
    "select",
    "reject",
    "reduce",
    "inject",
    "find",
    "include?",
    "length",
    "size",
    "count",
    "first",
    "last",
    "push",
    "pop",
    "shift",
    "unshift",
    "flatten",
    "compact",
    "uniq",
    "sort",
    "sort_by",
    "min",
    "max",
    "min_by",
    "max_by",
    "sum",
    "zip",
    "take",
    "drop",
    "empty?",
    "any?",
    "all?",
    "none?",
    "sample",
    "shuffle",
    "reverse",
    "join",
    "index",
    "delete",
    "delete_if",
    "concat",
    "each_slice",
    "group_by",
    "partition",
    "flat_map",
    "append",
    "assoc",
    "at",
    "bsearch",
    "bsearch_index",
    "chain",
    "clear",
    "collect",
    "collect!",
    "collect_concat",
    "combination",
    "compact!",
    "cycle",
    "delete_at",
    "detect",
    "difference",
    "dig",
    "drop_while",
    "each_cons",
    "each_index",
    "each_with_object",
    "entries",
    "fetch",
    "fill",
    "filter",
    "filter!",
    "filter_map",
    "find_all",
    "find_index",
    "flatten!",
    "grep",
    "insert",
    "intersection",
    "keep_if",
    "lazy",
    "member?",
    "minmax",
    "minmax_by",
    "one?",
    "pack",
    "permutation",
    "prepend",
    "product",
    "rassoc",
    "reject!",
    "replace",
    "reverse!",
    "reverse_each",
    "rindex",
    "rotate",
    "rotate!",
    "select!",
    "shuffle!",
    "slice",
    "slice!",
    "sort!",
    "take_while",
    "tally",
    "to_a",
    "to_h",
    "transpose",
    "union",
    "uniq!",
    "values_at",
  ],
  Hash: [
    "each",
    "each_pair",
    "keys",
    "values",
    "map",
    "merge",
    "merge!",
    "select",
    "reject",
    "fetch",
    "store",
    "delete",
    "key?",
    "has_key?",
    "include?",
    "value?",
    "empty?",
    "length",
    "size",
    "any?",
    "all?",
    "to_a",
    "invert",
    "dig",
    "update",
    "find",
    "count",
    "sort_by",
    "min_by",
    "max_by",
    "chain",
    "clear",
    "collect",
    "collect_concat",
    "compact",
    "compact!",
    "cycle",
    "default",
    "default_proc",
    "delete_if",
    "detect",
    "drop",
    "drop_while",
    "each_cons",
    "each_key",
    "each_slice",
    "each_value",
    "each_with_index",
    "each_with_object",
    "entries",
    "except",
    "fetch_values",
    "filter",
    "filter!",
    "filter_map",
    "find_all",
    "find_index",
    "first",
    "flat_map",
    "flatten",
    "grep",
    "group_by",
    "has_value?",
    "inject",
    "keep_if",
    "key",
    "lazy",
    "max",
    "member?",
    "min",
    "minmax",
    "minmax_by",
    "none?",
    "one?",
    "partition",
    "reduce",
    "rehash",
    "reject!",
    "replace",
    "reverse_each",
    "select!",
    "shift",
    "slice",
    "sort",
    "take",
    "take_while",
    "tally",
    "to_h",
    "to_hash",
    "to_proc",
    "transform_keys",
    "transform_keys!",
    "transform_values",
    "transform_values!",
    "uniq",
    "values_at",
    "zip",
    // DragonRuby Hash conveniences: shorthand that stamps a primitive_marker
    // so a plain hash renders as the named primitive. Not in the OSS source.
    "sprite!",
    "label!",
    "solid!",
    "border!",
    "line!",
    // From Geometry, which Hash includes. Native, so not in the source either.
    "intersect_rect?",
    "find_intersect_rect",
    "find_all_intersect_rect",
    "each_intersect_rect",
  ],
  String: [
    "length",
    "size",
    "split",
    "sub",
    "gsub",
    "strip",
    "chomp",
    "upcase",
    "downcase",
    "capitalize",
    "include?",
    "start_with?",
    "end_with?",
    "index",
    "slice",
    "chars",
    "bytes",
    "lines",
    "to_i",
    "to_f",
    "to_s",
    "to_sym",
    "empty?",
    "reverse",
    "concat",
    "ljust",
    "rjust",
    "each_char",
    "each_line",
    "between?",
    "bytesize",
    "byteslice",
    "capitalize!",
    "casecmp",
    "casecmp?",
    "chomp!",
    "chop",
    "chop!",
    "chr",
    "clamp",
    "clear",
    "codepoints",
    "count",
    "delete",
    "delete!",
    "delete_prefix",
    "delete_prefix!",
    "delete_suffix",
    "delete_suffix!",
    "downcase!",
    "dump",
    "each_byte",
    "each_codepoint",
    "getbyte",
    "gsub!",
    "hex",
    "insert",
    "intern",
    "lstrip",
    "lstrip!",
    "next",
    "next!",
    "oct",
    "ord",
    "partition",
    "prepend",
    "replace",
    "reverse!",
    "rindex",
    "rpartition",
    "rstrip",
    "rstrip!",
    "setbyte",
    "slice!",
    "squeeze",
    "squeeze!",
    "strip!",
    "sub!",
    "succ",
    "succ!",
    "swapcase",
    "swapcase!",
    "to_str",
    "tr",
    "tr!",
    "tr_s",
    "tr_s!",
    "unpack",
    "unpack1",
    "upcase!",
    "upto",
  ],
  Numeric: [
    "times",
    "upto",
    "downto",
    "step",
    "abs",
    "ceil",
    "floor",
    "round",
    "to_i",
    "to_f",
    "to_s",
    "zero?",
    "positive?",
    "negative?",
    "even?",
    "odd?",
    "clamp",
    "between?",
    "divmod",
    "succ",
    "allbits?",
    "anybits?",
    "chr",
    "div",
    "fdiv",
    "finite?",
    "infinite?",
    "nan?",
    "next",
    "nobits?",
    "nonzero?",
    "quo",
    "to_int",
    "to_r",
    "truncate",
  ],
  Symbol: [
    "between?",
    "capitalize",
    "casecmp",
    "casecmp?",
    "clamp",
    "downcase",
    "empty?",
    "end_with?",
    "id2name",
    "intern",
    "length",
    "size",
    "start_with?",
    "to_proc",
    "to_sym",
    "upcase",
  ],
  Range: [
    "all?",
    "any?",
    "begin",
    "chain",
    "collect",
    "collect_concat",
    "count",
    "cover?",
    "cycle",
    "detect",
    "drop",
    "drop_while",
    "each",
    "each_cons",
    "each_slice",
    "each_with_index",
    "each_with_object",
    "end",
    "entries",
    "exclude_end?",
    "filter",
    "filter_map",
    "find",
    "find_all",
    "find_index",
    "first",
    "flat_map",
    "grep",
    "group_by",
    "include?",
    "inject",
    "last",
    "lazy",
    "map",
    "max",
    "max_by",
    "member?",
    "min",
    "min_by",
    "minmax",
    "minmax_by",
    "none?",
    "one?",
    "partition",
    "reduce",
    "reject",
    "reverse_each",
    "select",
    "size",
    "sort",
    "sort_by",
    "take",
    "take_while",
    "tally",
    "to_a",
    "to_h",
    "uniq",
    "zip",
  ],
  Exception: [
    "backtrace",
    "exception",
    "message",
    "set_backtrace",
  ],
  // `nil`/`true`/`false` beyond what every object has (OBJECT_METHODS).
  // Operators (`&`, `|`, `^`) are left out: they are never typed after a dot.
  NilClass: ["to_a", "to_h", "to_i", "to_f"],
  TrueClass: [],
  FalseClass: [],
};

/** Methods DragonRuby gives a core class that are in neither its docs nor its
 * source. Each is answered in the running 7.25 engine. */
export const NATIVE_CORE_METHODS: Readonly<Record<string, readonly string[]>> =
  {
    Array:
      ("push_back push_front pop_back pop_front map_with_index label solid " +
        "sprite border line intersect_rect? any_intersect_rect? x y x2 y2")
        .split(" "),
    Numeric: ["each", "map", "map_with_index", "flat_map"],
  };

// What every object answers in DragonRuby's mruby (Kernel + BasicObject),
// ranked after the receiver's own class. Verified two ways: each name is in
// `Kernel.instance_methods | BasicObject.instance_methods` of the running
// DragonRuby 7.25 engine (`dragonruby probe --eval probe.rb --no-tick`, which
// reports MRUBY_VERSION 3.0.0 and `nil.format("%d", 1)` working, i.e. no
// visibility on Kernel functions), and each is defined in the mruby 3.0.0
// source (src/kernel.c, src/class.c, src/object.c, mrblib/kernel.rb and the
// mruby-{metaprog,object-ext,kernel-ext,method,sprintf,random,sleep,io,
// proc-ext} gems). Not listed: `__`-prefixed internals, `_inspect`, operators,
// and DragonRuby's runtime additions (`putz`, `log_*`, `attr_gtk`, …), which
// are not mruby. The receiverless Kernel functions (`puts`, `raise`, …) are
// split out into KERNEL_FUNCTIONS: callable on any receiver, never meant there.
export const OBJECT_METHODS: readonly string[] = [
  "nil?",
  "is_a?",
  "kind_of?",
  "instance_of?",
  "respond_to?",
  "class",
  "dup",
  "clone",
  "freeze",
  "frozen?",
  "to_s",
  "inspect",
  "hash",
  "eql?",
  "equal?",
  "object_id",
  "itself",
  "tap",
  "then",
  "yield_self",
  "send",
  "method",
  "methods",
  "public_methods",
  "private_methods",
  "protected_methods",
  "singleton_class",
  "singleton_method",
  "singleton_methods",
  "define_singleton_method",
  "extend",
  "instance_eval",
  "instance_exec",
  "instance_variables",
  "instance_variable_get",
  "instance_variable_set",
  "instance_variable_defined?",
  "remove_instance_variable",
  "enum_for",
  "to_enum",
  "method_missing",
];

// The Kernel functions: called bare (`raise`, `puts "x"`), not after a dot.
// Verified the same two ways as OBJECT_METHODS. Bare-identifier completion
// offers them after everything closer; a typed receiver does not.
export const KERNEL_FUNCTIONS: readonly string[] = [
  "puts",
  "p",
  "print",
  "printf",
  "sprintf",
  "format",
  "raise",
  "fail",
  "loop",
  "lambda",
  "proc",
  "rand",
  "srand",
  "sleep",
  "usleep",
  "caller",
  "block_given?",
  "iterator?",
  "eval",
  "exit",
  "gets",
  "open",
  "global_variables",
  "local_variables",
  "Array",
  "Float",
  "Hash",
  "Integer",
  "String",
];

/** The keywords completion offers, common ones first. Each was run in the
 * DragonRuby 7.25 engine. Left out: `defined?` (raises there), `BEGIN` and
 * `END` (syntax errors), and `redo`, which in a block goes on to the next
 * item as `next` does. */
export const KEYWORDS: readonly string[] =
  ("if unless else elsif end def do return class module case when then while " +
    "until for in begin rescue ensure retry next break yield super self nil " +
    "true false and or not alias undef __method__ __FILE__ __LINE__")
    .split(" ");

// What every class and module answers (`Factory.name`, `Geometry.constants`),
// ranked with OBJECT_METHODS after the receiver's own singleton methods.
// Verified the same two ways: each name is in `Module.instance_methods -
// Object.instance_methods` of the running DragonRuby 7.25 engine, and each is
// defined in the mruby 3.0.0 source (src/class.c, mrblib/00class.rb and the
// mruby-{metaprog,class-ext,method} gems). Not listed: operators, the hooks
// Ruby calls itself (`included`, `extended`, `inherited`, `method_removed`,
// `append_features`, `const_missing`, …), the visibility words
// (`private`/`public`/`protected`, dummies in mruby), and DragonRuby's
// additions (`attr_gtk`, `attr_dr`, `attributes`, `serialize`,
// `alias_method_once`), which are not mruby.
export const MODULE_METHODS: readonly string[] = [
  "name",
  "ancestors",
  "instance_methods",
  "instance_method",
  "method_defined?",
  "include?",
  "included_modules",
  "const_get",
  "const_set",
  "const_defined?",
  "constants",
  "remove_const",
  "class_eval",
  "class_exec",
  "module_eval",
  "module_exec",
  "class_variable_get",
  "class_variable_set",
  "class_variable_defined?",
  "class_variables",
  "remove_class_variable",
  "define_method",
  "alias_method",
  "attr_accessor",
  "attr_reader",
  "attr_writer",
  "attr",
  "include",
  "prepend",
  "remove_method",
  "undef_method",
  "singleton_class?",
];

// A class answers these as well as MODULE_METHODS (`Class.instance_methods
// (false)` in DragonRuby, src/class.c). A module answers `module_function`
// instead, which mruby undefines on Class.
export const CLASS_METHODS: readonly string[] = [
  "new",
  "allocate",
  "superclass",
];
export const MODULE_ONLY_METHODS: readonly string[] = ["module_function"];

/** What a class or module body calls, for a bare name there: before the rest
 * of MODULE_METHODS. Each was called in one in the DragonRuby 7.25 engine. */
export const BODY_METHODS: readonly string[] =
  ("attr_accessor attr_reader attr_writer attr include extend prepend " +
    "define_method alias_method private public protected").split(" ");

/** The visibility words run in DragonRuby and change nothing: a method after
 * `private`, or named to it, is still called from outside. Probed in 7.25. */
export const VISIBILITY: ReadonlySet<string> = new Set([
  "private",
  "public",
  "protected",
]);

/** DragonRuby's class macros (`docs/oss/dragon/attr_*.rb`), each called in a
 * class of the running 7.25 engine. */
export const CLASS_MACROS: readonly string[] =
  "attr_dr attr_gtk attr_sprite attr_rect attr_line attr_label".split(" ");

/** Every mruby method a module answers: what completion lists after its own
 * functions, so diagnostics must not call one unknown. */
export const MODULE_ANSWERS: ReadonlySet<string> = new Set([
  ...MODULE_METHODS,
  ...MODULE_ONLY_METHODS,
  ...OBJECT_METHODS,
]);

/** The functions of `Math`, each called in the running 7.25 engine. */
export const MATH_FUNCTIONS: readonly string[] =
  ("sqrt sin cos tan atan2 atan asin acos pow hypot exp log log2 log10 cbrt " +
    "sinh cosh tanh asinh acosh atanh erf erfc frexp ldexp").split(" ");

/** Methods of the engine's modules that are in neither its Ruby source nor its
 * docs, so the index cannot derive them: diagnostics must not call them
 * unknown. From `Geometry.methods` and `Easing.methods` of the running
 * DragonRuby 7.25 engine, less what the index has; `Easing` has none. */
export const NATIVE_MODULE_METHODS: ReadonlyMap<string, ReadonlySet<string>> =
  new Map([
    [
      "Geometry",
      new Set([
        "create_quadtree",
        "find_all_intersect_rect_quadtree",
        "find_intersect_rect_quadtree",
        "quad_tree_bounding_box",
        "quad_tree_create",
        "quad_tree_insert_rect",
        "quadtree_bounding_box",
        "quadtree_create",
        "quadtree_insert_rect",
        "rect_props_ffi",
      ]),
    ],
  ]);

/** Names the engine's docs or source give a receiver that does not answer them:
 * keys of a sprite described on the page of `args.outputs`, methods of an
 * instance, functions of the class. Each raised "method missing" in the
 * running DragonRuby 7.25 engine. Completion leaves them out. */
export const NOT_ANSWERED: ReadonlyMap<string, ReadonlySet<string>> = new Map(
  ([
    ["Geometry", "anchor_rect angle_given_point"],
    ["args.geometry", "anchor_rect angle_given_point"],
    ["Easing", "lerp"],
    ["Grid", "game_metadata"],
    ["args.grid", "game_metadata"],
    ["args.outputs", "blendmode shader_path shader_uniforms shader_tex"],
    ["Numeric", "frame compose_blendmode"],
  ] as const).map(([on, names]) => [on, new Set(names.split(" "))]),
);

// mruby's own classes and modules, for `String.` and `Kernel.`. Probed in the
// running DragonRuby 7.25 engine: each constant exists, `.class` is as listed,
// and `new` is answered except where `no-new` says mruby undefines it
// (`Integer.new` raises). `Regexp`, `Set`, `Rational` and `Complex` do not
// exist there.
export const CORE_CONSTANTS: ReadonlyMap<
  string,
  "class" | "no-new" | "module"
> = new Map([
  ...[
    "Object",
    "BasicObject",
    "Module",
    "Class",
    "Enumerator",
    "String",
    "Array",
    "Hash",
    "Numeric",
    "Proc",
    "Range",
    "Struct",
    "Time",
    "Random",
    "Fiber",
    "IO",
    "File",
    "Exception",
    "StandardError",
    "RuntimeError",
    "ArgumentError",
    "NameError",
    "NoMethodError",
    "TypeError",
    "ZeroDivisionError",
    "RangeError",
    "IndexError",
    "KeyError",
    "FrozenError",
    "StopIteration",
    "NotImplementedError",
    "ScriptError",
    "SyntaxError",
    "LocalJumpError",
    "FloatDomainError",
    "FiberError",
    "IOError",
    "EOFError",
    "RegexpError",
  ].map((name) => [name, "class"] as const),
  ...[
    "Integer",
    "Float",
    "Symbol",
    "NilClass",
    "TrueClass",
    "FalseClass",
    "Method",
    "UnboundMethod",
  ].map((name) => [name, "no-new"] as const),
  ...["Kernel", "Comparable", "Enumerable", "Math", "GC", "ObjectSpace"]
    .map((name) => [name, "module"] as const),
]);

/** When a core method returns the class listed for it. `block` and `bare`:
 * called with a block, or without one. A number: with at least that many
 * arguments. */
export type ReturnRule = "any" | "block" | "bare" | number;

// The class a core method returns, for constants computed from core values
// (`WIDTH = 16 * 4`). Every entry was called in the running DragonRuby 7.25
// engine (MRUBY_VERSION 3.0.0) and returned that class; Integer and Float are
// both "Numeric", as in CORE_BASELINE. An operator is listed when the left
// side alone decides the class: each was tried with a number, string, array,
// hash, symbol, nil and plain object on the right, and either returned that
// class or raised. Left out: whatever can return nil, an element, or a
// different class for other arguments (`first`, `max`, `sum`, `[]`,
// `upcase!`), and what the engine does not have (`Integer#pred`,
// `String#center`, `Range#step`). `Range` and `Enumerator` are only links in
// a chain (`(1..9).to_a`).
const RETURNS: [string, ReturnRule, string, string][] = [
  [
    "Numeric",
    "any",
    "Numeric",
    "+ - * / % ** & | ^ << >> -@ +@ ~ abs ceil floor round truncate to_i " +
    "to_int to_f succ next div fdiv sign half idiv greater lesser min max " +
    "add subtract mult mod to_degrees to_radians lerp clamp_wrap remap rand",
  ],
  ["Numeric", "block", "Numeric", "times each"],
  ["Numeric", "bare", "Enumerator", "times"],
  ["Numeric", "block", "Array", "map flat_map map_with_index"],
  ["Numeric", 2, "Numeric", "clamp"],
  ["Numeric", "any", "String", "chr"],
  ["Numeric", "any", "Array", "divmod"],
  [
    "String",
    "any",
    "String",
    "+ * % << upcase downcase capitalize swapcase strip lstrip rstrip chomp " +
    "chop reverse to_str dump succ next ljust rjust concat tr delete squeeze " +
    "insert prepend replace delete_prefix delete_suffix",
  ],
  ["String", "block", "String", "sub gsub"],
  ["String", 2, "String", "sub gsub"],
  [
    "String",
    "any",
    "Numeric",
    "length size bytesize to_i to_f hex oct ord count",
  ],
  ["String", "any", "Symbol", "to_sym intern"],
  ["String", "any", "Array", "split"],
  ["String", "bare", "Array", "chars bytes lines"],
  [
    "Array",
    "any",
    "Array",
    "+ - * & | << reverse compact flatten uniq shuffle rotate sort to_a " +
    "entries concat push append unshift prepend push_back push_front take drop insert fill " +
    "product values_at difference union intersection transpose replace",
  ],
  [
    "Array",
    "block",
    "Array",
    "map collect select filter reject each each_with_index flat_map " +
    "collect_concat sort_by partition take_while drop_while filter_map " +
    "map_with_index",
  ],
  ["Array", "bare", "Array", "zip"],
  ["Array", 1, "Array", "first last"],
  ["Array", "block", "Hash", "group_by"],
  ["Array", "any", "Hash", "to_h tally"],
  ["Array", "any", "Numeric", "length size count"],
  ["Array", "any", "String", "join pack"],
  [
    "Array",
    "bare",
    "Enumerator",
    "map collect select filter reject each each_with_index each_slice each_cons",
  ],
  ["Hash", "any", "Array", "keys values to_a entries sort values_at"],
  [
    "Hash",
    "block",
    "Array",
    "map collect sort_by partition flat_map filter_map",
  ],
  [
    "Hash",
    "any",
    "Hash",
    "to_h invert compact merge merge! update slice except",
  ],
  [
    "Hash",
    "block",
    "Hash",
    "select filter reject each each_pair group_by transform_values " +
    "transform_keys",
  ],
  ["Hash", "any", "Numeric", "length size count"],
  ["Symbol", "any", "String", "id2name"],
  ["Symbol", "any", "Symbol", "to_sym upcase downcase capitalize"],
  ["Symbol", "any", "Numeric", "length size"],
  ["Range", "any", "Array", "to_a entries sort"],
  [
    "Range",
    "block",
    "Array",
    "map collect select filter reject sort_by partition flat_map filter_map",
  ],
  ["Range", "block", "Hash", "group_by"],
  ["Range", "any", "Numeric", "count"],
  ["Range", 1, "Array", "first"],
  ["Range", "bare", "Enumerator", "map select each each_with_index each_slice"],
  ["Exception", "any", "String", "message"],
  ["Range", "any", "Numeric", "size"],
  ["Array", "any", "Array", "clear"],
  ["Enumerator", "any", "Array", "to_a"],
  ["Enumerator", "block", "Array", "map select"],
  // The Kernel functions, and Math's, under the name they are called on.
  ["Kernel", "any", "Numeric", "Integer Float rand"],
  ["Kernel", "any", "String", "String format sprintf"],
  ["Kernel", "any", "Array", "Array"],
  ["Kernel", "any", "Hash", "Hash"],
  [
    "Math",
    "any",
    "Numeric",
    "sqrt cbrt sin cos tan asin acos atan atan2 sinh cosh tanh asinh acosh " +
    "atanh exp log log2 log10 hypot pow erf erfc",
  ],
];

const CORE_RETURNS: ReadonlyMap<string, [ReturnRule, string][]> = (() => {
  const map = new Map<string, [ReturnRule, string][]>();
  for (const [owner, rule, cls, names] of RETURNS) {
    for (const name of names.split(" ")) {
      const key = `${owner}#${name}`;
      map.set(key, [...(map.get(key) ?? []), [rule, cls]]);
    }
  }
  return map;
})();

/** The class `name` returns when called on a core class (`Kernel` and `Math`
 * for their functions), or null when that is not certain. `args` is null when
 * a splat hides how many there are. */
export const coreReturn = (
  owner: string,
  name: string,
  call: { args: number | null; block: boolean },
): string | null => {
  for (const [rule, cls] of CORE_RETURNS.get(`${owner}#${name}`) ?? []) {
    const applies = rule === "any" ||
      (rule === "block" && call.block) ||
      (rule === "bare" && !call.block) ||
      (typeof rule === "number" && call.args !== null && call.args >= rule);
    if (applies) return cls;
  }
  return null;
};

const words = (list: string): ReadonlySet<string> => new Set(list.split(" "));

/** Methods in the "Numeric" menu that an Integer has and a Float has not.
 * Probed in the running DragonRuby 7.25 engine with `respond_to?`. */
export const INTEGER_ONLY: ReadonlySet<string> = words(
  "times upto downto even? odd? succ next chr allbits? anybits? nobits? " +
    "to_si center",
);

/** What always returns a Float, by the owner in RETURNS, and what does on a
 * Float. `3 / 2` is 1.5 there, but `4 / 2` need not be one, and `Math.pow(2,
 * 2)` is 4. */
const FLOAT_RETURNS: ReadonlySet<string> = new Set([
  ..."to_f fdiv half to_degrees to_radians".split(" ").map((name) =>
    `Numeric#${name}`
  ),
  "String#to_f",
  "Kernel#Float",
  ...("sqrt cbrt sin cos tan asin acos atan atan2 sinh cosh tanh asinh acosh " +
    "atanh exp log log2 log10 hypot erf erfc").split(" ").map((name) =>
      `Math#${name}`
    ),
]);
const KEEPS_FLOAT = words("+ - * / % ** -@ +@ abs");
const FLOAT_OPERAND = words("+ - * /");

/** Whether `owner#name`, which returns a number, returns a Float: on a Float
 * (`on`), or given one (`by`). */
export const returnsFloat = (
  owner: string,
  name: string,
  on: boolean,
  by: boolean,
): boolean =>
  FLOAT_RETURNS.has(`${owner}#${name}`) ||
  (owner === "Numeric" &&
    ((on && KEEPS_FLOAT.has(name)) || (by && FLOAT_OPERAND.has(name))));

// What happens to the elements of a list. Each was called, with a block where
// it takes one, in the running DragonRuby 7.25 engine.

/** Array and Range methods whose Array holds (some of) the same elements. */
export const KEEPS_ELEMENTS: ReadonlySet<string> = words(
  "each each_with_index reverse_each select filter find_all reject reverse " +
    "uniq compact shuffle rotate sort sort_by take take_while drop " +
    "drop_while first last to_a entries delete_if keep_if reject_nil " +
    "values_at slice [] - & * concat push append unshift prepend insert << + " +
    "| push_back push_front",
);
/** … that also hold what the arguments add: lists, or single elements. */
export const ADDS_LISTS: ReadonlySet<string> = words("+ | concat");
export const ADDS_ELEMENTS: ReadonlySet<string> = words(
  "<< push append unshift prepend push_back push_front",
);
/** … that hold what the block returns. */
export const MAPS_ELEMENTS: ReadonlySet<string> = words(
  "map collect map_with_index filter_map",
);
/** Methods that return one element (or nil): without arguments, with an index,
 * or with a block. `min` and `max` compare with a block or without. */
export const ONE_ELEMENT: ReadonlySet<string> = words(
  "first last sample pop shift min max second third pop_back pop_front",
);
export const ELEMENT_AT: ReadonlySet<string> = words(
  "[] at slice fetch dig delete_at",
);
export const ELEMENT_BY: ReadonlySet<string> = words(
  "find detect min_by max_by",
);

/** Methods that change a list in place to something the index cannot tell. */
export const REPLACES_ELEMENTS: ReadonlySet<string> = words(
  "map! collect! replace fill",
);

/** Methods that call their block with one element of the list. */
export const YIELDS_ELEMENT: ReadonlySet<string> = words(
  "each map collect select filter reject find detect find_index index " +
    "flat_map collect_concat sort_by min_by max_by group_by partition all? " +
    "any? none? one? count sum reverse_each find_all take_while drop_while " +
    "delete_if keep_if select! filter! reject! map! collect! filter_map uniq " +
    "cycle",
);
/** … with an element and its index, with two elements, or with several in an
 * Array. */
export const YIELDS_INDEXED: ReadonlySet<string> = words(
  "each_with_index map_with_index",
);
export const YIELDS_PAIR: ReadonlySet<string> = words("sort sort! min max");
export const YIELDS_SLICE: ReadonlySet<string> = words("each_slice each_cons");
/** What a number's own iterators yield: itself, or itself and its index. */
export const NUMBER_YIELDS: ReadonlySet<string> = words(
  "times each map flat_map upto downto step",
);
export const NUMBER_YIELDS_INDEXED: ReadonlySet<string> = words(
  "each_with_index map_with_index times_with_index",
);
/** `each_with_index.map { |x, i| }`: methods of an Enumerator that pass on
 * everything it yields. */
export const ENUMERATOR_YIELDS: ReadonlySet<string> = words(
  "each map collect select reject find any? flat_map sort_by",
);
/** `Array.each(list) { |x| }`. */
export const ARRAY_CLASS_YIELDS: ReadonlySet<string> = words(
  "each map select reject any? all? filter_map flat_map map_with_index " +
    "each_with_index",
);
/** Every object: the block gets the object itself. */
export const YIELDS_SELF: ReadonlySet<string> = words("tap then yield_self");

/** The class of the elements a String or number method lists. */
export const LISTS: ReadonlyMap<string, string> = new Map([
  ["String#split", "String"],
  ["String#chars", "String"],
  ["String#lines", "String"],
  ["String#bytes", "Numeric"],
]);

/** What the engine's readers return, where it is always the same class. Each
 * was called in the running DragonRuby 7.25 engine and its source read: one
 * that can also be `nil` or `true` (`keyboard.left`, `mouse.click`) is left
 * out. `GTK::SpritesOutputsArray` and the like are Arrays. */
const ENGINE_VALUES: [string, string, string][] = [
  ["Kernel", "Numeric", "tick_count global_tick_count"],
  ["args", "Numeric", "tick_count"],
  ["args.state", "Numeric", "tick_count"],
  [
    "args.grid",
    "Numeric",
    "x y w h left right top bottom center_x center_y w_half h_half " +
    "allscreen_x allscreen_y allscreen_w allscreen_h allscreen_left " +
    "allscreen_right allscreen_top allscreen_bottom allscreen_offset_x " +
    "allscreen_offset_y native_scale render_scale texture_scale",
  ],
  ["args.grid", "Hash", "rect allscreen_rect center"],
  ["args.grid", "Symbol", "orientation origin_name"],
  [
    "args.layout",
    "Numeric",
    "row_count col_count row_max_index col_max_index cell_width cell_height " +
    "gutter",
  ],
  ["args.inputs.mouse", "Numeric", "x y w h relative_x relative_y"],
  ["args.inputs.mouse", "Hash", "point rect"],
  ["args.inputs", "Numeric", "left_right up_down left_right_perc up_down_perc"],
  ["args.inputs", "Array", "text controllers"],
  ["args.inputs.keyboard", "Numeric", "left_right up_down"],
  ["args.audio", "Hash", ""],
  ["args.events", "Hash", ""],
  ["args.outputs", "Numeric", "w h width height"],
  ...["args", "args.outputs"].map((on): [string, string, string] => [
    on,
    "Array",
    "solids sprites labels lines borders primitives static_solids " +
    "static_sprites static_labels static_lines static_borders " +
    "static_primitives",
  ]),
  ["args.outputs", "Array", "debug static_debug screenshots"],
];

export const ENGINE_VALUE_CLASS: ReadonlyMap<string, string> = new Map(
  ENGINE_VALUES.flatMap(([on, cls, names]) =>
    names.split(" ").map((name) =>
      [name ? `${on}.${name}` : on, cls] as [string, string]
    )
  ),
);

/** Methods every object has that return a String, and those that return the
 * object itself or a copy. `tap` only with a block. Probed with RETURNS. */
export const TO_STRING: ReadonlySet<string> = new Set(["to_s", "inspect"]);
export const SAME_OBJECT: ReadonlySet<string> = new Set([
  "freeze",
  "dup",
  "clone",
  "itself",
  "tap",
]);

/** mruby's own constants that hold a number (`Integer::MAX` is not defined
 * in DragonRuby). Probed with RETURNS. */
export const NUMERIC_CONSTANTS: ReadonlySet<string> = new Set([
  "Math::PI",
  "Math::E",
  "Float::INFINITY",
  "Float::NAN",
  "Float::MAX",
  "Float::MIN",
  "Float::EPSILON",
  "Float::DIG",
]);
