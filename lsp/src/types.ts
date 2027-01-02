export type Pos = { line: number; character: number };
export type Range = { start: Pos; end: Pos };
export type Loc = { uri: string; range: Range };

/** One `@overload`, or the parameter list of an `@!method`. */
export type YardSig = {
  params: {
    name: string;
    label: string;
    optional: boolean;
    rest: boolean;
    type?: string;
  }[];
  returns?: string;
};

/** Tags that change completion or signature help. Hover still renders `doc`. */
export type YardTags = {
  params: { name: string; type?: string }[];
  returns?: string;
  overloads: YardSig[];
};

/** A workspace definition. */
export type Def = Loc & {
  container?: string; // enclosing namespace, "Conjuration::Animation"
  kind?: "method" | "class" | "module" | "constant"; // `constant`: `MAX = 3`
  doc?: string; // raw comment block, rendered lazily
  /** Method name. Set on method defs so inheritance can match without the map key. */
  name?: string;
  /** Every parameter as written on the def (`&blk` and `...` too) or on an
   * `@!method` signature. */
  rubyParams?: { name: string; label: string }[];
  /** YARD tags parsed once at index time. Absent when the comment has none. */
  tags?: YardTags;
  superclass?: string; // as written at the class site
  /** Ruby's cref where `superclass` was written: the bodies around that class
   * opening, innermost first. Empty at top level. */
  superclassCref?: string[];
  /** Class or module: the bodies around this opening, innermost first. Its
   * body's `include` / `extend` names resolve from itself, then these. */
  cref?: string[];
  singleton?: boolean; // P3: `def self.x` — display `Class.x`, not `Class#x`
  /** Module names from `include X` in this body, as written, in the order
   * Ruby mixes them in: `include A, B` is stored as `B`, `A`. */
  includes?: string[];
  extends?: string[]; // `extend X`, ordered like `includes`
  prepends?: string[]; // `prepend X`, ordered like `includes`
  /** Names that `undef_method` (`chain`: inherited ones go as well) or
   * `remove_method` in this body takes away, with the 0-based line. */
  removed?: {
    name: string;
    line: number;
    singleton: boolean;
    chain: boolean;
  }[];
  /** A method in a block that runs in a class the index cannot name for
   * certain (`thing.class_eval do def x`): it has no `container`, and is no
   * top-level method either. */
  elsewhere?: boolean;
  /** `prepend X` inside `class << self`: before the class's own methods. */
  singletonPrepends?: string[];
  /** A constant that `Struct.new` and the like made a class or module, when all
   * it takes from there is written out: not for `Struct.new(*FIELDS)`. */
  made?: "Struct" | "Data" | "Class" | "Module";
};

export type Param = {
  label: string;
  name: string;
  kind: "required" | "optional" | "rest" | "keyword" | "keyword_optional";
  /** Geometric attrs the engine's own body reads off this parameter. */
  shape?: string[];
};

export type ApiEntry = {
  label: string;
  doc: string;
  params?: Param[];
  signature?: string;
  /** `def self.` or a `class << self` def. Constant calls prefer this over an instance wrapper of the same name. */
  singleton?: boolean;
};

export interface ConstResolver {
  resolveConst(path: string, container: string): Def | null;
  resolveConstName(path: string, container: string): string | null;
}
