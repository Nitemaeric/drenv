import {
  ADDS_ELEMENTS,
  ADDS_LISTS,
  ARRAY_CLASS_YIELDS,
  CORE_BASELINE,
  CORE_CONSTANTS,
  coreReturn,
  ELEMENT_AT,
  ELEMENT_BY,
  ENGINE_VALUE_CLASS,
  ENUMERATOR_YIELDS,
  KEEPS_ELEMENTS,
  LISTS,
  MAPS_ELEMENTS,
  NUMBER_YIELDS,
  NUMBER_YIELDS_INDEXED,
  NUMERIC_CONSTANTS,
  OBJECT_METHODS,
  ONE_ELEMENT,
  REPLACES_ELEMENTS,
  returnsFloat,
  SAME_OBJECT,
  TO_STRING,
  YIELDS_ELEMENT,
  YIELDS_INDEXED,
  YIELDS_PAIR,
  YIELDS_SELF,
  YIELDS_SLICE,
} from "./engine/core.ts";
import { chainPath, dotEndsLine } from "./chain.ts";
import { type LocalFlow, type Reach, ScopeFlow } from "./flow.ts";
import type { Node, Tree } from "./ruby.ts";
import type { ConstResolver, Def, Pos } from "./types.ts";
import { walk } from "./walk.ts";
import type { Workspace } from "./workspace.ts";
import { armPaths, typeArms } from "./yard.ts";

export type LocalHit = {
  role: "parameter" | "block parameter" | "local variable";
  node: Node;
  method: Node;
  methodLabel: string;
};

/** One resolved receiver type and the rule that produced it. `source` gates the
 * diagnostics extension (only `"literal"` may drive a new warning). `keys` are
 * the symbol keys of a hash literal the receiver was assigned — DragonRuby
 * patches Hash so `h.foo` reads `h[:foo]`, so they complete as members. */
export type TypeGuess = {
  class: string;
  /** Two or more resolved arms. `class` is the first. */
  classes?: string[];
  source: "literal" | "new" | "ivar" | "return" | "yard" | "computed" | "field";
  /** A "Numeric" that is certainly a Float. An Integer is not told apart. */
  float?: true;
  /** A variable whose class a tag declared (`isDeclared`). */
  declared?: true;
  keys?: string[];
  /** What a list holds. Undefined when nothing says (`[]`); null when it is
   * not one known class. */
  element?: TypeGuess | null;
  /** What an Enumerator yields, when that is more than an element. */
  yields?: (TypeGuess | null)[];
};

/** One assignment of a constant or a field. `value` is null when it cannot be
 * read. */
export type ConstantWrite = {
  uri: string;
  assignment: Node;
  value: Node | null;
};

/** One assignment of a field of `args.state`. */
type FieldWrite = ConstantWrite & {
  /** The field's name where it is written. */
  name: Node;
  /** `+` for `+=`: the value is what the field held, sent this operator. */
  operator?: string;
};

/** Something put in a list: `list << value`. `list` when `value` is itself a
 * list of them (`concat`). */
type Addition = { uri: string; value: Node | null; list?: boolean };

/** What a variable can hold, each worked out when asked, and what is added to
 * the list it holds. */
type Values = { values: (() => TypeGuess | null)[]; added: Addition[] };

/** A field: where it is named, and what is stored in it. */
type FieldPlace = { places: FieldWrite[]; writes: FieldWrite[] };

/** A local variable, and where it is. */
type Local = {
  uri: string;
  scope: Node;
  name: Node;
  flow: LocalFlow;
  /** `scope` is a method or block that takes it. */
  isParam: boolean;
};

/** A number for each tree: a request may ask about one of its own, of a text
 * the workspace does not hold. */
const treeNumbers = new WeakMap<Tree, number>();
let trees = 0;
const placeIn = (uri: string, node: Node): string => {
  let tree = treeNumbers.get(node.tree);
  if (tree === undefined) treeNumbers.set(node.tree, tree = ++trees);
  return `${uri}:${tree}:${node.startIndex}:${node.endIndex}:${node.type}`;
};

const placeOf = ({ uri, scope, name }: Local): string =>
  `${uri}:${scope.startIndex}:${name.text}`;

/** What a constant names (`constantTarget`): a class or module, or the values
 * the workspace assigns it. `defined` is false for a name the workspace does
 * not define (`String`); `module` is set for `Module.new`. */
export type ConstantTarget =
  | { name: string; defined: boolean; module?: boolean }
  | { writes: ConstantWrite[] };

// Literal RHS node type -> the core class it constructs. Numeric literals both
// collapse to "Numeric" (the receiver key the engine's core tables use).
const LITERAL_CLASS: Record<string, string> = {
  array: "Array",
  hash: "Hash",
  string: "String",
  integer: "Numeric",
  float: "Numeric",
  simple_symbol: "Symbol",
  nil: "NilClass",
  true: "TrueClass",
  false: "FalseClass",
};

export const CORE_CLASSES: ReadonlySet<string> = new Set(
  [...Object.values(LITERAL_CLASS), "Range", "Exception"],
);

// Percent, quoted-symbol, command, and heredoc nodes. Kept out of
// `LITERAL_CLASS` so `Regexp` is not treated as a core completion class.
const EXTRA_LITERAL: Record<string, string> = {
  delimited_symbol: "Symbol",
  string_array: "Array",
  symbol_array: "Array",
  regex: "Regexp",
  subshell: "String",
  heredoc_beginning: "String",
};

/** What `h.x` calls even when the hash `h` has a key `x`: DragonRuby reads the
 * key only where there is no such method. */
export const HASH_METHODS: ReadonlySet<string> = new Set([
  ...CORE_BASELINE.Hash!,
  ...OBJECT_METHODS,
]);

const nodeClass = (n: Node): string | null =>
  LITERAL_CLASS[n.type] ?? EXTRA_LITERAL[n.type] ?? null;

/** The core classes a method of `cls` can be reopened on. An Integer and a
 * Float are both "Numeric" here. */
export const coreOwners = (cls: string): string[] =>
  cls === "Numeric"
    ? ["Integer", "Float", "Numeric", "Comparable"]
    : cls === "Exception"
    ? ["Exception", "StandardError"]
    : [cls, cls === "String" ? "Comparable" : "Enumerable"];

/** Methods named by a unary operator. `!` and `not` give a boolean. */
const UNARY_METHOD: Record<string, string> = { "-": "-@", "+": "+@", "~": "~" };

/** `a || b` is one of its two sides, like `c ? a : b`. */
const EITHER_SIDE = new Set(["||", "&&", "or", "and"]);

const sameGuess = (a: TypeGuess, b: TypeGuess): boolean =>
  (a.classes ?? [a.class]).join() === (b.classes ?? [b.class]).join();

/** `guess`, which others of its class stand beside: a Float only where they
 * all are. */
const beside = (
  guess: TypeGuess,
  others: readonly (TypeGuess | null | undefined)[],
): TypeGuess => {
  if (!guess.float || others.every((o) => o?.float)) return guess;
  const { float: _, ...number } = guess;
  return number;
};

/** The class is what a tag says (`@param e [Entity]`), not what was built: the
 * value may be of a subclass. */
export const isDeclared = (guess: TypeGuess | null): boolean =>
  !!guess &&
  (guess.declared || guess.source === "yard" || guess.source === "return");

/** `guess` as the class of a variable that holds it. */
const held = (guess: TypeGuess, source: "ivar" | "field"): TypeGuess => ({
  ...guess,
  ...(isDeclared(guess) ? { declared: true } : {}),
  source,
});

const NUMBER: TypeGuess = { class: "Numeric", source: "computed" };
const STRING: TypeGuess = { class: "String", source: "computed" };
const LIST: TypeGuess = { class: "Array", source: "computed" };
const NIL: TypeGuess = { class: "NilClass", source: "computed" };

/** A variable seen to hold only `nil` gets its object from a write that is not
 * seen: nobody means to call `nil.to_a` on it. */
const notNil = (guess: TypeGuess | null): TypeGuess | null =>
  guess?.class === "NilClass" ? null : guess;

/** What a list holds, given what two parts of it do. `nil` beside a class is
 * that class: the element may be missing. */
const mergeElements = (
  a: TypeGuess | null | undefined,
  b: TypeGuess | null | undefined,
): TypeGuess | null | undefined => {
  if (a === undefined) return b;
  if (b === undefined) return a;
  if (!a || !b) return null;
  if (a.class === "NilClass") return b;
  if (b.class === "NilClass") return a;
  if (!sameGuess(a, b)) return null;
  const keys = [...new Set([...a.keys ?? [], ...b.keys ?? []])];
  return {
    ...beside(a, [b]),
    ...(keys.length > 0 ? { keys } : {}),
    ...(a.class === "Array"
      ? holding(a, mergeElements(a.element, b.element))
      : {}),
  };
};

/** `guess`, a list that holds `element`. */
const holding = (
  guess: TypeGuess,
  element: TypeGuess | null | undefined,
): TypeGuess => {
  const { element: _, ...list } = guess;
  return element === undefined ? list : { ...list, element };
};

/** What decides a call's return class besides its name. `from` is there when
 * the arguments and the block can be read. */
type CallShape = {
  args: number | null;
  block: boolean;
  from?: { uri: string; args: Node[]; block: Node | null };
};

const callShape = (uri: string, call: Node): CallShape => {
  const args = (call.childForFieldName("arguments")?.namedChildren ?? [])
    .filter((a) => a && a.type !== "comment");
  const passed = args.filter((a) => a!.type !== "block_argument");
  return {
    args: passed.some((a) => a!.type === "splat_argument")
      ? null
      : passed.length,
    block: passed.length < args.length || !!call.childForFieldName("block"),
    from: {
      uri,
      args: passed as Node[],
      block: call.childForFieldName("block"),
    },
  };
};

/** `(expr)` is `expr`. `(a; b)` stays as it is: its value is not `a`. */
const soleValue = (node: Node | null): Node | null => {
  let cur = node;
  while (
    cur?.type === "parenthesized_statements" && cur.namedChildCount === 1
  ) {
    cur = cur.namedChild(0);
  }
  return cur;
};

/** `[1, 2].freeze` is the array. */
const unfrozen = (value: Node | null): Node | null => {
  let cur = soleValue(value);
  while (
    cur?.type === "call" &&
    cur.childForFieldName("method")?.text === "freeze" &&
    !cur.childForFieldName("arguments") && cur.childForFieldName("receiver")
  ) {
    cur = soleValue(cur.childForFieldName("receiver"));
  }
  return cur;
};

/** What `assignment` gives `target`, one of the names its `left` lists. Null
 * where that cannot be read: a splat on either side of `A, B = 1, 2` moves the
 * places. */
const assignedValue = (
  assignment: Node,
  left: Node,
  target: Node,
): Node | null => {
  const value = assignment.childForFieldName("right");
  if (left.id === target.id) return value;
  const splat = [left, value].some((list) =>
    list?.namedChildren.some((c) =>
      c?.type === "rest_assignment" || c?.type === "splat_argument"
    )
  );
  if (value?.type !== "right_assignment_list" || splat) return null;
  return value.namedChild(
    left.namedChildren.findIndex((c) => c?.id === target.id),
  );
};

/** The operator of `x += 1`, without its `=`. Undefined for `=`, `||=` and
 * `&&=`, which store the right side as it is. */
export const compoundOperator = (assignment: Node): string | undefined => {
  if (assignment.type !== "operator_assignment") return undefined;
  const operator = assignment.childForFieldName("operator")?.text ?? "";
  return operator === "||=" || operator === "&&="
    ? undefined
    : operator.slice(0, -1);
};

const variableWrite = (
  uri: string,
  assignment: Node,
  name: Node,
): FieldWrite => {
  const left = assignment.childForFieldName("left");
  return {
    uri,
    assignment,
    // A `for` or `rescue` names no value: `#typeBinding`.
    value: left && !isBinding(assignment)
      ? assignedValue(assignment, left, name)
      : null,
    name,
    operator: compoundOperator(assignment),
  };
};

/** `rescue => err` and `for item in list` write a local too. */
const isBinding = (n: Node): boolean =>
  n.type === "exception_variable" || n.type === "for";

/** The identifiers `n` writes: an assignment, a `for` or a `rescue`. */
export const writtenLocals = (n: Node): Node[] => {
  const target = isAssignNode(n)
    ? n.childForFieldName("left")
    : n.type === "for"
    ? n.childForFieldName("pattern")
    : n.type === "exception_variable"
    ? n.namedChild(0)
    : null;
  if (target?.type === "identifier") return [target];
  return target?.type === "left_assignment_list" ? assignedIdents(target) : [];
};

const localWrite = (n: Node, name: string): Node | null =>
  writtenLocals(n).find((id) => id.text === name) ?? null;

/** `x ||= 1` may leave what `x` held. */
const isEither = (write: Node): boolean =>
  write.type === "operator_assignment" && !compoundOperator(write);

/** Variables typed at once, each for the one before. */
const MAX_OPEN = 150;
/** With more writes of one local than this, each is typed before the next. */
const MAX_CHAIN = 40;
/** With more than this being typed, what a local needs is typed before it. */
const DEEP = 60;
/** An Enumerator is only a link in a chain: what it answers is not in the core
 * tables. */
const answersKnown = (guess: TypeGuess | null): boolean =>
  guess?.class !== "Enumerator";

/** The names a hash literal gives its values: `{ x: 1, :y => 2 }`. */
const symbolPairs = (
  hash: Node,
): { key: string; name: Node; value: Node | null }[] => {
  const out: { key: string; name: Node; value: Node | null }[] = [];
  for (const pair of hash.namedChildren) {
    if (pair?.type !== "pair") continue;
    const name = pair.childForFieldName("key");
    if (name?.type !== "hash_key_symbol" && name?.type !== "simple_symbol") {
      continue;
    }
    out.push({
      key: name.text.replace(/^:/, ""),
      name,
      value: pair.childForFieldName("value"),
    });
  }
  return out;
};

/** What makes the class or module in `Struct.new(…)`, `Data.define(…)`,
 * `Class.new(…)` and `Module.new`. Null for any other value. */
export const factoryOf = (
  value: Node | null,
): "Struct" | "Data" | "Class" | "Module" | null => {
  if (value?.type !== "call") return null;
  const made = constantPath(value.childForFieldName("receiver"))
    ?.replace(/^::/, "");
  const method = value.childForFieldName("method")?.text;
  if (made === "Data") return method === "define" ? made : null;
  return method === "new" &&
      (made === "Struct" || made === "Class" || made === "Module")
    ? made
    : null;
};

/** The constant a `do … end` is the class body of: `Point` for the block of
 * `Point = Struct.new(:x) do`. Null for any other node. */
export const madeIn = (block: Node): string | null => {
  const call = isBlockNode(block) ? block.parent : null;
  if (!factoryOf(call)) return null;
  let value = call!;
  while (value.parent?.type === "parenthesized_statements") {
    value = value.parent;
  }
  const assignment = value.parent;
  return assignment?.type === "assignment" &&
      assignment.childForFieldName("right")?.id === value.id
    ? constantPath(assignment.childForFieldName("left"))
    : null;
};

/** A literal receiver node names its core class outright. */
export const literalCoreClass = (n: Node): string | null => nodeClass(n);

// `Array.new` / `::String.new`. A workspace constant wins over this. `Foo::Array`
// is not the core class.
const coreConstructor = (path: string): string | null => {
  const match = /^(?:::)?([A-Z]\w*)$/.exec(path);
  if (!match || !CORE_CLASSES.has(match[1]!)) return null;
  return match[1]!;
};

/** The engine's constants that stand for something in `args`. */
const ENGINE_CONSTANTS: Record<string, string> = {
  Kernel: "Kernel",
  GTK: "args.gtk",
  DR: "args.gtk",
  Layout: "args.layout",
  Grid: "args.grid",
};

/** After a class's name, what runs its code: its instances, itself for
 * `def self.x`, itself for the class body. */
const SIDES = ["#", ".", "::"];

export type SelfKind = "instance" | "singleton" | "skip";

/** Whether `self` at this node is the instance or the class. Mirrors the
 * indexer's mode walk: a `class << self` inside an instance method, and
 * `def self` inside `class << self`, are not the enclosing class. */
export const selfKind = (selfNode: Node): SelfKind => {
  // Include `selfNode`. A cursor just past an identifier can land on the
  // method node itself, and that method is the scope being completed in.
  const chain: Node[] = [];
  for (let p: Node | null = selfNode; p; p = p.parent) chain.push(p);
  chain.reverse();
  let mode: "instance" | "singleton" | "body" | "skip" = "instance";
  let kind: SelfKind = "instance";
  for (const n of chain) {
    if (
      ((n.type === "class" || n.type === "module") &&
        n.childForFieldName("name")) || madeIn(n) !== null
    ) {
      mode = "instance";
      kind = "singleton";
    } else if (n.type === "singleton_class") {
      const value = unwrapParens(
        n.childForFieldName("value") ?? n.namedChild(0),
      );
      mode = value?.type === "self" && mode === "instance"
        ? "singleton"
        : "skip";
      kind = mode === "singleton" ? "singleton" : "skip";
    } else if (n.type === "method") {
      kind = mode === "singleton"
        ? "singleton"
        : mode === "instance" || mode === "body"
        ? "instance"
        : "skip";
      mode = mode === "singleton"
        ? "instance"
        : mode === "instance" || mode === "body"
        ? "body"
        : "skip";
    } else if (n.type === "singleton_method") {
      // `def ((self)).m` is the same class method as `def self.m`.
      const classMethod =
        unwrapParens(n.childForFieldName("object"))?.type === "self" &&
        mode === "instance";
      kind = classMethod ? "singleton" : "skip";
    }
  }
  return kind;
};

/** Methods without a `!` that change the hash they are called on. */
const CHANGES_HASH = new Set(
  "store update replace delete delete_if keep_if clear shift".split(" "),
);

/** Nodes whose identifier names a method and does not call it. */
export const NAMES_METHOD = new Set([
  "method",
  "singleton_method",
  "alias",
  "undef",
]);

/** `selfKind`, and what a block changes: `define_method(:x) { … }` runs on an
 * instance. `skip` in a block whose `self` is not known. */
export const sideAt = (node: Node): SelfKind => {
  for (let p: Node | null = node; p; p = p.parent) {
    if (
      p.type === "method" || p.type === "singleton_method" ||
      p.type === "singleton_class" || p.type === "class" ||
      p.type === "module" || madeIn(p) !== null
    ) break;
    const call = isBlockNode(p) && p.parent?.type === "call" ? p.parent : null;
    const name = call?.childForFieldName("method")?.text ?? "";
    if (name === "define_method" && !call!.childForFieldName("receiver")) {
      return selfKind(call!) === "singleton" ? "instance" : "skip";
    }
    if (
      /^((instance|class|module)_(eval|exec)|define_.*method|new)$/.test(name)
    ) {
      return "skip";
    }
  }
  return selfKind(node);
};

export const enclosingMethod = (node: Node): Node | null => {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "method" || p.type === "singleton_method") return p;
  }
  return null;
};

// A dangling completion dot (`h.` before `end`) makes tree-sitter eat the
// following keyword as the method name and collapse the enclosing def into an
// ERROR node, so `enclosingMethod` finds nothing. The assignment still parses
// as a sibling statement, so fall back to the nearest statement container.
const STATEMENT_SCOPES = new Set([
  "method",
  "singleton_method",
  "do_block",
  "block",
  "body_statement",
  "then",
  "else",
  "ensure",
  "begin",
  "program",
]);
const enclosingStatementScope = (node: Node): Node | null => {
  for (let p = node.parent; p; p = p.parent) {
    if (STATEMENT_SCOPES.has(p.type)) return p;
  }
  return null;
};

/** Symbol keys of a hash literal (`{ f: 1, :g => 2 }` -> ["f", "g"]). String
 * keys aren't dot-accessible in DragonRuby, so they're skipped. */
export const hashLiteralKeys = (hash: Node): string[] => {
  return symbolPairs(hash).map((p) => p.key);
};

const enclosingClass = (node: Node): Node | null => {
  for (let p = node.parent; p; p = p.parent) {
    if (p.type === "class" || p.type === "module") return p;
  }
  return null;
};

export const isAssignNode = (n: Node): boolean =>
  n.type === "assignment" || n.type === "operator_assignment";

/** The statements `additionTo` reads. */
const ADDING = ["binary", "call", "assignment", "operator_assignment"];

const isStored = (n: Node): boolean =>
  n.type === "instance_variable" || n.type === "class_variable";

export const isBlockNode = (n: Node): boolean =>
  n.type === "do_block" || n.type === "block";

const isBroadScope = (n: Node): boolean =>
  n.type === "program" || n.type === "class" || n.type === "module";

/** A class/program body must not see methods or nested classes. */
const hidesInnerScope = (scope: Node, n: Node): boolean =>
  n !== scope && isBroadScope(scope) &&
  (n.type === "class" || n.type === "module" || n.type === "method" ||
    n.type === "singleton_method");

const NUMBERED_PARAM = /^_[1-9]$/;

export const parametersOf = (n: Node): Node | null => {
  const field = n.childForFieldName("parameters");
  if (field) return field;
  for (let i = 0; i < n.namedChildCount; i++) {
    const child = n.namedChild(i)!;
    if (
      child.type === "lambda_parameters" ||
      child.type === "block_parameters" ||
      child.type === "method_parameters"
    ) return child;
  }
  return null;
};

/** Names a parameter list binds. Defaults are not bindings. */
export const paramIdents = (params: Node): Node[] => {
  const out: Node[] = [];
  const walk = (n: Node) => {
    if (n.type === "identifier") {
      out.push(n);
      return;
    }
    const name = n.childForFieldName("name");
    if (name?.type === "identifier") out.push(name);
    if (n.type === "destructured_parameter") {
      for (let i = 0; i < n.namedChildCount; i++) walk(n.namedChild(i)!);
    }
  };
  for (let i = 0; i < params.namedChildCount; i++) walk(params.namedChild(i)!);
  return out;
};

/** Locals written by an assignment LHS, including `a, *b, (c, d) =`. */
const assignedIdents = (left: Node): Node[] => {
  const out: Node[] = [];
  const walk = (n: Node) => {
    if (n.type === "identifier") {
      out.push(n);
      return;
    }
    if (
      n.type === "left_assignment_list" ||
      n.type === "destructured_left_assignment" ||
      n.type === "rest_assignment"
    ) {
      const name = n.childForFieldName("name");
      for (let i = 0; i < n.namedChildCount; i++) {
        const child = n.namedChild(i)!;
        if (child === name) {
          if (child.type === "identifier") out.push(child);
          continue;
        }
        walk(child);
      }
    }
  };
  walk(left);
  return out;
};

/** Where a block binds `name`: which of its parameters, how many it has, and
 * whether the name is `inner` to one (`|(a, b)|`). Null after a splat, and for
 * a parameter with a default. */
const paramPlace = (
  block: Node,
  name: string,
): { place: number; of: number; inner: boolean } | null => {
  const params = parametersOf(block)?.namedChildren.filter((p) =>
    p && p.type !== "comment"
  );
  if (!params && name === "it") {
    return itNode(block) ? { place: 0, of: 1, inner: false } : null;
  }
  if (!params) {
    const numbered = NUMBERED_PARAM.test(name)
      ? [9, 8, 7, 6, 5, 4, 3, 2, 1].find((n) => numberedNode(block, `_${n}`))
      : undefined;
    return numbered
      ? { place: Number(name.slice(1)) - 1, of: numbered, inner: false }
      : null;
  }
  for (const [place, param] of params.entries()) {
    if (param!.type === "identifier") {
      if (param!.text === name) {
        return { place, of: params.length, inner: false };
      }
    } else if (param!.type === "destructured_parameter") {
      if (
        param!.namedChildren.some((p) =>
          p?.type === "identifier" && p.text === name
        )
      ) return { place, of: params.length, inner: true };
    } else return null;
  }
  return null;
};

/** `_1`..`_9` written directly in this block, not in a nested block or lambda. */
const numberedNode = (block: Node, name: string): Node | null => {
  if (name === "it") return itNode(block);
  if (!NUMBERED_PARAM.test(name)) return null;
  let found: Node | null = null;
  const scan = (n: Node) => {
    if (found || (n !== block && (isBlockNode(n) || n.type === "lambda"))) {
      return false;
    }
    if (n.type === "identifier" && n.text === name) found = n;
  };
  walk(block, scan);
  return found;
};

/** `it` written directly in this block, where that is what the block is given:
 * the block has no parameters, and the method no local `it`. */
const itNode = (block: Node): Node | null => {
  if (
    parametersOf(block) || (block.parent && parametersOf(block.parent))
  ) return null;
  let found: Node | null = null;
  walk(block, (n) => {
    if (found || (n !== block && (isBlockNode(n) || n.type === "lambda"))) {
      return false;
    }
    // `it "works" do` is a call.
    if (
      n.type === "identifier" && n.text === "it" &&
      n.parent?.childForFieldName("method")?.id !== n.id
    ) found = n;
  });
  if (!found) return null;
  let top: Node = block;
  while (top.parent && !isBroadScope(top) && !top.type.endsWith("method")) {
    top = top.parent;
  }
  let isLocal = (top.type.endsWith("method") && parametersOf(top)?.namedChildren
    .some((p) =>
      p && paramIdents(p).concat(p).some((id) => id.text === "it")
    )) ??
    false;
  walk(top, (n) => {
    if (isLocal || hidesInnerScope(top, n)) return false;
    isLocal = !!localWrite(n, "it");
  });
  return isLocal ? null : found;
};

const lambdaBinds = (lambda: Node, name: string): boolean => {
  const params = parametersOf(lambda);
  return !!params && paramIdents(params).some((id) => id.text === name);
};

const blockBinds = (block: Node, name: string): boolean => {
  const params = parametersOf(block);
  if (params && paramIdents(params).some((id) => id.text === name)) return true;
  if (numberedNode(block, name)) return true;
  // `->(x) { }` stores `x` on the lambda, not on the block.
  const parent = block.parent;
  return parent?.type === "lambda" && lambdaBinds(parent, name);
};

const containsNode = (container: Node, cursor: Node): boolean => {
  for (let p: Node | null = cursor; p; p = p.parent) {
    if (p.id === container.id) return true;
  }
  return false;
};

/** The identifier `n` writes, when `n` assigns the local `name`. */
const assignmentWrites = (n: Node, name: string): Node | null => {
  if (!isAssignNode(n)) return null;
  const left = n.childForFieldName("left");
  if (!left) return null;
  if (left.type === "identifier") return left.text === name ? left : null;
  if (left.type === "left_assignment_list") {
    return assignedIdents(left).find((id) => id.text === name) ?? null;
  }
  return null;
};

/** A list, where something is added to it, and what. */
type AddedTo = { on: Node; added: Addition[] };

/** What one file writes to and adds to, before any of it is resolved. */
type Sites = {
  tree: Tree;
  /** Calls with arguments, by the method's name. */
  calls: Map<string, Node[]>;
  additions: AddedTo[];
  stored: Map<string, FieldWrite[]>;
  fields: {
    target: Node;
    at: NonNullable<ReturnType<typeof fieldTarget>>;
    write: FieldWrite;
  }[];
};

/** The receiver and name of a field an assignment writes: `on.name = 1` or
 * `on[:name] = 1` (`index`). */
const fieldTarget = (
  target: Node,
): { on: Node; name: Node; field: string; index: boolean } | null => {
  if (target.type === "call") {
    const on = target.childForFieldName("receiver");
    const name = target.childForFieldName("method");
    // `args.state.` typed above `score = 1` is not a write to the state.
    return on && name?.type === "identifier" && !dotEndsLine(target)
      ? { on, name, field: name.text, index: false }
      : null;
  }
  if (target.type !== "element_reference") return null;
  const on = target.childForFieldName("object");
  const name = target.namedChildCount === 2 ? target.namedChild(1) : null;
  return on && name?.type === "simple_symbol"
    ? { on, name, field: name.text.slice(1), index: true }
    : null;
};

/** The list a statement adds to, and what it adds: `list << a << b`,
 * `list.push a, b`, `list[0] = a`. */
const additionTo = (
  n: Node,
  uri: string,
): { on: Node; added: Addition[] } | null => {
  if (n.type === "binary") {
    if (n.childForFieldName("operator")?.text !== "<<") return null;
    let on = n.childForFieldName("left");
    const right = n.childForFieldName("right");
    // The inner `list << a` is a node of its own.
    while (
      on?.type === "binary" && on.childForFieldName("operator")?.text === "<<"
    ) on = on.childForFieldName("left");
    return on && right ? { on, added: [{ uri, value: right }] } : null;
  }
  if (isAssignNode(n)) {
    const left = n.childForFieldName("left");
    const on = left?.type === "element_reference"
      ? left.childForFieldName("object")
      : null;
    const value = compoundOperator(n) ? null : n.childForFieldName("right");
    return on ? { on, added: [{ uri, value }] } : null;
  }
  const on = n.childForFieldName("receiver");
  const name = n.childForFieldName("method")?.text ?? "";
  if (!on) return null;
  if (REPLACES_ELEMENTS.has(name)) return { on, added: [{ uri, value: null }] };
  const args = callShape(uri, n).from!.args;
  if (ADDS_ELEMENTS.has(name) || name === "insert") {
    const values = name === "insert" ? args.slice(1) : args;
    return { on, added: values.map((value) => ({ uri, value })) };
  }
  return name === "concat"
    ? { on, added: args.map((value) => ({ uri, value, list: true })) }
    : null;
};

/** `name[:x] = 1` or `name.x = 1`. */
const elementMutates = (n: Node, name: string): boolean => {
  if (!isAssignNode(n)) return false;
  const left = n.childForFieldName("left");
  const obj = left?.type === "element_reference"
    ? left.childForFieldName("object") ?? left.namedChild(0)
    : left?.type === "call"
    ? left.childForFieldName("receiver")
    : null;
  return obj?.type === "identifier" && obj.text === name;
};

/** Nearest block or lambda whose parameters bind `name`, else the enclosing
 * method, else the class/module/program body. A block that does not bind
 * `name` is transparent. `then` / `else` are not scopes when a real body
 * encloses them; they are only the fallback for a dangling-dot ERROR tree. */
export const localScope = (node: Node, name: string): Node | null => {
  let fallback: Node | null = null;
  for (let p = node.parent; p; p = p.parent) {
    if (isBlockNode(p) && blockBinds(p, name)) return p;
    if (p.type === "lambda" && lambdaBinds(p, name)) return p;
    if (p.type === "method" || p.type === "singleton_method") return p;
    if (isBroadScope(p)) return p;
    if (!fallback && STATEMENT_SCOPES.has(p.type)) fallback = p;
  }
  return fallback;
};

/** Method, or the class/module/program that owns locals outside a method.
 * Broken trees (a dangling dot ate `def`) fall back to the statement scope.
 * A cursor on the method node itself is that method — `enclosingMethod`
 * only looks at parents. */
const bodyScope = (node: Node): Node | null => {
  const method = node.type === "method" || node.type === "singleton_method"
    ? node
    : enclosingMethod(node);
  if (method) return method;
  if (isBroadScope(node)) return node;
  for (let p = node.parent; p; p = p.parent) {
    if (isBroadScope(p)) return p;
  }
  return enclosingStatementScope(node);
};

export const unwrapParens = (node: Node | null | undefined): Node | null => {
  let cur = node ?? null;
  while (cur?.type === "parenthesized_statements") {
    cur = cur.namedChild(0) ?? null;
  }
  return cur;
};

/** The `x` of `x.class`, out of its parentheses. */
export const classCall = (node: Node): Node | null =>
  node.type === "call" && node.childForFieldName("method")?.text === "class" &&
    !node.childForFieldName("arguments")
    ? unwrapParens(node.childForFieldName("receiver"))
    : null;

/** Constant path text, or null when a segment is a call.
 * `(Game)::Host` is `Game::Host`. `Game::(Host)` is a call, not that path.
 * `(((Foo::Bar)) ::Baz)` keeps the `::Baz` that shares those parentheses.
 * `((Foo); ::Baz)` is a statement list, so the value is `::Baz`. */
export const constantPath = (node: Node | null | undefined): string | null => {
  if (node?.type === "parenthesized_statements" && node.namedChildCount > 1) {
    // A third child is another statement (`(Foo) ::Bar; ::Baz`), not more path.
    if (node.namedChildCount === 2) {
      const joined = joinSpaced(node.namedChild(0), node.namedChild(1));
      if (joined) return joined;
    }
    return constantPath(node.namedChild(node.namedChildCount - 1));
  }
  const cur = unwrapParens(node);
  if (!cur) return null;
  if (cur.type === "constant") return cur.text;
  if (cur.type !== "scope_resolution") return null;
  const name = cur.childForFieldName("name");
  if (name?.type !== "constant") return null;
  const scope = cur.childForFieldName("scope");
  if (!scope) return cur.text.startsWith("::") ? `::${name.text}` : name.text;
  const left = constantPath(scope);
  if (!left) return null;
  return `${left}::${name.text}`;
};

/** Source between two nodes on one line, or null when a newline separates them.
 * Columns are UTF-16, matching `node.text`. */
const sameLineGap = (left: Node, right: Node): string | null => {
  if (left.endPosition.row !== right.startPosition.row) return null;
  let parent: Node | null = left.parent;
  while (
    parent &&
    (right.startIndex < parent.startIndex || right.endIndex > parent.endIndex)
  ) {
    parent = parent.parent;
  }
  if (!parent) return null;
  const lineIndex = left.endPosition.row - parent.startPosition.row;
  const line = parent.text.split("\n")[lineIndex] ?? "";
  const origin = lineIndex === 0 ? parent.startPosition.column : 0;
  return line.slice(
    left.endPosition.column - origin,
    right.startPosition.column - origin,
  );
};

/** `(Bar) ::Baz` on one line is `Bar::Baz`. A semicolon, comma, or newline
 * is a separate constant, so those stay apart. */
export const joinSpaced = (
  left: Node | null | undefined,
  right: Node | null | undefined,
): string | null => {
  if (!left || !right) return null;
  const gap = sameLineGap(left, right);
  if (!gap || !/^\s+$/.test(gap)) return null;
  const rightPath = constantPath(right);
  if (!rightPath?.startsWith("::")) return null;
  const leftPath = constantPath(left) ??
    (left.type === "ERROR" ? constantPath(left.namedChild(0)) : null);
  if (!leftPath) return null;
  return `${leftPath}::${rightPath.slice(2)}`;
};

/** Class or module path a `class` / `module` opens.
 * A space before `::` makes tree-sitter keep the left constant in an ERROR
 * and parse the name as absolute: `((Bar)) ::Baz` is name `::Baz`. Ruby
 * joins them, so that opens `Bar::Baz`, and `((::Out)) ::Item` stays
 * `::Out::Item`. A tight path and a real `class ::Baz` are unchanged. */
export const openedPath = (owner: Node): string | null => {
  const name = owner.childForFieldName("name");
  if (!name) return null;
  const direct = constantPath(name);
  const prev = name.previousNamedSibling;
  if (prev?.type !== "ERROR" || !direct?.startsWith("::")) return direct;
  return joinSpaced(prev, name) ?? direct;
};

/** Superclass expression. `(Bar) ::Baz` and `(Foo::Bar) ::Baz` are those
 * paths. The `::` inside `(Foo::Bar)` is not the spaced separator.
 * `(Bar); ::Baz` keeps the superclass `Bar`. */
export const superclassPath = (classNode: Node): string | null => {
  const superNode = classNode.childForFieldName("superclass");
  const left = superNode?.namedChild(0);
  if (!superNode || !left) return null;
  const inside = joinSpaced(left, superNode.namedChild(1));
  if (inside) return inside;
  const direct = constantPath(left);
  if (!direct) return null;
  const body = classNode.childForFieldName("body")?.namedChild(0);
  const right = body?.type === "scope_resolution" ? body : null;
  return joinSpaced(left, right) ?? direct;
};

/** An `include` / `extend` name, the cref of the body that wrote it, and that
 * body's opening. */
type Mixin = { name: string; scopes: string[]; at: Def };

type Mixins = {
  includes: Mixin[];
  extends: Mixin[];
  prepends: Mixin[];
  singletonPrepends: Mixin[];
};

const NO_MIXINS: Mixins = {
  includes: [],
  extends: [],
  prepends: [],
  singletonPrepends: [],
};

/** Ruby's ancestor chain for `head`, given the ancestors of each module it
 * `prepend`s and `include`s (in call order, `include A, B` already split into
 * `include B; include A`) and of its superclass. Each call inserts the module's
 * ancestors next to `head` (before it for `prepend`), so a later call is
 * nearer. A module already in the chain is not added again: a repeated
 * `include` does nothing, and an `include` skips a module the superclass
 * already has. Where one is already there, the next module goes after it.
 * Names only: a duplicate Ruby would keep is listed once, at the nearer. */
const linearize = (
  head: string,
  prepends: readonly (readonly string[])[],
  includes: readonly (readonly string[])[],
  above: readonly string[],
): string[] => {
  const own = [head];
  let at = 0; // index of `head`
  for (const mods of prepends) {
    let c = 0;
    for (const m of mods) {
      const i = own.indexOf(m);
      if (i !== -1 && i < at) {
        c = i + 1;
        continue;
      }
      if (m === head) continue;
      own.splice(c++, 0, m);
      at++;
    }
  }
  for (const mods of includes) {
    let c = at + 1;
    for (const m of mods) {
      const i = own.indexOf(m, at + 1);
      if (i !== -1) {
        c = i + 1;
        continue;
      }
      if (m === head || above.includes(m)) continue;
      own.splice(c++, 0, m);
    }
  }
  // `include M; prepend M` puts `M` on both sides. The nearer one answers.
  return [...new Set([...own, ...above])];
};

/** `A::B::C` read as block-form nesting: `A::B::C`, `A::B`, `A`. */
const nestedScopes = (container: string): string[] => {
  const parts = container ? container.split("::") : [];
  return parts.map((_, i) => parts.slice(0, parts.length - i).join("::"));
};

export class Resolver implements ConstResolver {
  #ws: Workspace;
  #nsIndex = new Map<string, Def>();
  #nsGeneration = -1;
  #methodsByContainer = new Map<string, Def[]>();
  #removals = new Map<
    string,
    (NonNullable<Def["removed"]>[number] & { uri: string })[]
  >();
  #methodsGeneration = -1;
  #mixinIndex = new Map<string, Mixins>();
  #mixinGeneration = -1;

  constructor(ws: Workspace) {
    this.#ws = ws;
  }

  wordAt(uri: string, pos: Pos): string | null {
    const text = this.#ws.fileText(uri) ?? "";
    const line = text.split("\n")[pos.line] ?? "";
    const node = this.#ws.fileTree(uri)?.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    // `$!` / `$@` are globals. `[]` `[]=` `+` `<=>` are operator methods.
    // The `=` of `unit.mp=(1)` is an assignment token and stays on the
    // identifier path below (`mp`, or `mp=` when the cursor is on the name).
    const op = this.#operatorAt(node);
    if (op) return op;
    const before = line.slice(0, pos.character).match(/[\w?!]*$/)?.[0] ?? "";
    const after = line.slice(pos.character).match(/^[\w?!]*/)?.[0] ?? "";
    let word = before + after;
    if (!word) return null;
    // `?` and `!` end a name only where the tree says so: `a!=b` is `a`.
    if (/[?!]$/.test(word)) {
      const start = pos.character - before.length;
      const leaf = this.#ws.fileTree(uri)?.rootNode.descendantForPosition({
        row: pos.line,
        column: start,
      });
      if (
        leaf?.isNamed && leaf.childCount === 0 &&
        leaf.startPosition.row === pos.line &&
        leaf.startPosition.column === start &&
        leaf.text.length < word.length && word.startsWith(leaf.text) &&
        /^\w+$/.test(leaf.text)
      ) {
        word = leaf.text;
      }
    }
    // Tree-sitter parses `obj.mp=(1)` as an assignment of the call `obj.mp`,
    // so the setter's name `mp=` is not a single token.
    const call = node?.parent?.type === "call" &&
        node.parent.childForFieldName("method")?.id === node.id
      ? node.parent
      : null;
    const method = call?.childForFieldName("method");
    if (method?.text === word && call && this.#setterAssign(call)) {
      return `${word}=`;
    }
    return word;
  }

  /** Global or operator under the cursor, else null. Not assignment `=`. */
  #operatorAt(node: Node | null | undefined): string | null {
    if (!node) return null;
    const global = node.type === "global_variable"
      ? node
      : node.parent?.type === "global_variable"
      ? node.parent
      : null;
    if (global) return global.text;
    const operator = node.type === "operator"
      ? node
      : node.parent?.type === "operator"
      ? node.parent
      : null;
    if (operator) return operator.text;
    if (
      !node.isNamed &&
      (node.parent?.type === "binary" || node.parent?.type === "unary") &&
      node.text !== "=" && /^[^\w\s]+$/.test(node.text)
    ) {
      return node.text;
    }
    return null;
  }

  /** `recv.name = …` is the setter `name=`, including `recv.name=(…)`. */
  #setterAssign(call: Node): boolean {
    const parent = call.parent;
    if (parent?.type !== "assignment") return false;
    if (parent.childForFieldName("left")?.id !== call.id) return false;
    for (let i = 0; i < parent.childCount; i++) {
      if (parent.child(i)!.text === "=") return true;
    }
    return false;
  }

  enclosingNamespace(n: Node): string {
    const parts: string[] = [];
    for (let p = n.parent; p; p = p.parent) {
      // `class ((Bar))::Baz` and `class ((Bar)) ::Baz` are Bar::Baz.
      // `class :: Foo` is top-level Foo. A leading `::` stops the walk.
      const raw = p.type === "class" || p.type === "module"
        ? openedPath(p) ?? p.childForFieldName("name")?.text
        : madeIn(p);
      if (!raw) continue;
      const absolute = raw.startsWith("::");
      const written = absolute ? raw.replace(/^::+/, "") : raw;
      if (!written) continue;
      parts.unshift(written);
      if (absolute) break;
    }
    return parts.join("::");
  }

  /** When the identifier at `pos` is a parameter, block parameter, or local
   * variable of its enclosing method, workspace-wide name matches are noise —
   * resolve it locally instead. */
  resolveLocal(uri: string, pos: Pos, word: string): LocalHit | null {
    const tree = this.#ws.fileTree(uri);
    if (!tree) return null;
    const node = tree.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    if (!node || node.type !== "identifier" || node.text !== word) return null;
    if (
      node.parent?.type === "call" &&
      node.parent.childForFieldName("method")?.id === node.id
    ) {
      return null;
    }

    let method: Node | null = null;
    for (let p = node.parent; p; p = p.parent) {
      if (p.type === "method" || p.type === "singleton_method") {
        method = p;
        break;
      }
    }
    if (!method) return null;

    const methodName = method.childForFieldName("name")?.text ?? "?";
    const ns = this.enclosingNamespace(method);
    const methodLabel = ns ? `${ns}#${methodName}` : methodName;

    // Nearest scope that binds the name. A block parameter hides the method
    // parameter and any outer assignment; the walk stops there. Lambda
    // parameters and numbered `_1` are block parameters of that block.
    for (let p = node.parent; p; p = p.parent) {
      const bound = this.#boundParam(p, word);
      if (bound) {
        return {
          role: "block parameter",
          node: bound,
          method,
          methodLabel,
        };
      }
      if (p === method) break;
    }

    const params = method.childForFieldName("parameters");
    const param = params &&
      paramIdents(params).find((id) => id.text === word);
    if (param) return { role: "parameter", node: param, method, methodLabel };

    let local: Node | null = null;
    const scan = (n: Node) => {
      if (local) return false;
      if (n !== method && isBlockNode(n) && blockBinds(n, word)) return false;
      if (n !== method && n.type === "lambda" && lambdaBinds(n, word)) {
        return false;
      }
      local = localWrite(n, word);
    };
    walk(method, scan);
    return local
      ? { role: "local variable", node: local, method, methodLabel }
      : null;
  }

  /** Parameter, block-parameter, and local-variable names visible at `pos`.
   * Block parameters (including `->` and `_1`) exist only inside that block.
   * Outside a method, a program or class-body assignment is visible in a
   * later `if` / `else` / `each`. */
  localsInScope(uri: string, pos: Pos): string[] {
    const tree = this.#ws.fileTree(uri);
    if (!tree) return [];
    const node = tree.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    const scope = node && bodyScope(node);
    if (!node || !scope) return [];

    const names = new Set<string>();
    const params = parametersOf(scope);
    if (
      params &&
      (scope.type === "method" || scope.type === "singleton_method")
    ) {
      for (const id of paramIdents(params)) names.add(id.text);
    }
    for (let p: Node | null = node; p && p !== scope.parent; p = p.parent) {
      for (const id of this.#directBindings(p)) names.add(id);
      if (p === scope) break;
    }
    const scan = (n: Node) => {
      if (hidesInnerScope(scope, n)) return false;
      for (const id of writtenLocals(n)) {
        // Ruby has a local from where it is first written, read top to bottom.
        if (
          id.startPosition.row > pos.line ||
          (id.startPosition.row === pos.line &&
            id.startPosition.column > pos.character)
        ) continue;
        if (!this.#hiddenBinding(n, id.text, scope, node)) names.add(id.text);
      }
    };
    walk(scope, scan);
    return [...names];
  }

  /** Parameter name this block or lambda binds, when `node` is that scope. */
  #boundParam(node: Node, word: string): Node | null {
    if (node.type === "lambda" && lambdaBinds(node, word)) {
      return paramIdents(parametersOf(node)!).find((id) => id.text === word) ??
        null;
    }
    if (!isBlockNode(node) || !blockBinds(node, word)) return null;
    const params = parametersOf(node);
    const own = params && paramIdents(params).find((id) => id.text === word);
    if (own) return own;
    const parent = node.parent;
    if (parent?.type === "lambda" && lambdaBinds(parent, word)) {
      return paramIdents(parametersOf(parent)!).find((id) =>
        id.text === word
      ) ?? null;
    }
    return numberedNode(node, word);
  }

  /** Names bound by this block or lambda itself, not by a nested one. */
  #directBindings(node: Node): string[] {
    const names: string[] = [];
    if (node.type === "lambda") {
      const params = parametersOf(node);
      if (params) { for (const id of paramIdents(params)) names.push(id.text); }
      return names;
    }
    if (!isBlockNode(node)) return names;
    const params = parametersOf(node);
    if (params) { for (const id of paramIdents(params)) names.push(id.text); }
    const numbered = (n: Node) => {
      if (n !== node && (isBlockNode(n) || n.type === "lambda")) return false;
      if (n.type === "identifier" && NUMBERED_PARAM.test(n.text)) {
        names.push(n.text);
      }
    };
    walk(node, numbered);
    const parent = node.parent;
    if (parent?.type === "lambda") {
      const lp = parametersOf(parent);
      if (lp) { for (const id of paramIdents(lp)) names.push(id.text); }
    }
    return names;
  }

  /** An assignment inside a block that binds `name` is not an outer local. */
  #hiddenBinding(
    assign: Node,
    name: string,
    scope: Node,
    cursor: Node,
  ): boolean {
    for (let p = assign.parent; p && p !== scope; p = p.parent) {
      const binds = (isBlockNode(p) && blockBinds(p, name)) ||
        (p.type === "lambda" && lambdaBinds(p, name));
      if (binds && !containsNode(p, cursor)) return true;
    }
    return false;
  }

  /** Instance (`@x`) or class (`@@x`) variable names reachable at `pos`: every
   * one written or read in a body of the enclosing class/module or its
   * ancestors, across all workspace files (classes reopen). Top-level code
   * shares the `main` object, so it sees every top-level variable. The node
   * under the cursor (the partially typed name) is skipped. */
  variablesInScope(
    uri: string,
    pos: Pos,
    kind: "instance_variable" | "class_variable",
  ): string[] {
    const tree = this.#ws.fileTree(uri);
    if (!tree) return [];
    const here = tree.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    const ns = here ? this.enclosingNamespace(here) : "";
    const visible = new Set(ns ? this.ancestors(ns) : [""]);

    const names = new Set<string>();
    for (const fileUri of this.#ws.fileUris()) {
      const root = this.#ws.fileTree(fileUri)?.rootNode;
      if (!root) continue;
      for (const n of root.descendantsOfType(kind)) {
        if (!n) continue;
        const typing = fileUri === uri &&
          n.startPosition.row === pos.line &&
          n.startPosition.column <= pos.character &&
          n.endPosition.column >= pos.character;
        if (typing) continue;
        if (visible.has(this.enclosingNamespace(n))) names.add(n.text);
      }
    }
    return [...names];
  }

  /** Each global variable (`$score`) the project names, but not the one being
   * typed at `pos`. */
  globalsInProject(uri: string, pos: Pos): string[] {
    const names = new Set<string>();
    for (const at of this.#ws.fileUris()) {
      if (!this.#ws.fileText(at)?.includes("$")) continue;
      for (
        const n of this.#ws.fileTree(at)?.rootNode
          .descendantsOfType("global_variable") ?? []
      ) {
        const typing = at === uri && n?.startPosition.row === pos.line &&
          n.startPosition.column <= pos.character &&
          n.endPosition.column >= pos.character;
        if (n && !typing && /^\$\w/.test(n.text)) names.add(n.text);
      }
    }
    return [...names];
  }

  /** Qualified class/module name -> Def, rebuilt when the def index moves. */
  namespaceIndex(): Map<string, Def> {
    if (this.#nsGeneration === this.#ws.generation) return this.#nsIndex;
    this.#nsIndex = new Map();
    for (const [name, locs] of this.#ws.defs) {
      for (const loc of locs) {
        if (loc.kind === "method" || !loc.kind) continue;
        const qualified = loc.container ? `${loc.container}::${name}` : name;
        if (!this.#nsIndex.has(qualified)) this.#nsIndex.set(qualified, loc);
      }
    }
    this.#nsGeneration = this.#ws.generation;
    return this.#nsIndex;
  }

  /** Ruby's cref at `n`: the qualified name of each enclosing `class` /
   * `module` body, innermost first. `class Game::Enemy` opens one scope
   * (`Game::Enemy`), not two; `module Game; class Enemy` opens two. The name
   * and superclass of a `class` are evaluated outside its body. In `class <<
   * self` top level (`""`) is the last scope: it comes before what the class
   * inherits. (Ruby does not look there at all; DragonRuby 7.25 does.) */
  lexicalScopes(n: Node): string[] {
    const openings: { written: string; absolute: boolean }[] = [];
    let eigen = false;
    for (let c = n, p = n.parent; p; c = p, p = p.parent) {
      if (
        p.type === "singleton_class" && openings.length === 0 &&
        p.childForFieldName("value")?.id !== c.id
      ) eigen = true;
      if (p.type !== "class" && p.type !== "module") continue;
      const name = p.childForFieldName("name");
      if (!name) continue;
      if (
        c.id === name.id || c.id === p.childForFieldName("superclass")?.id
      ) {
        continue;
      }
      const raw = openedPath(p) ?? name.text;
      const absolute = raw.startsWith("::");
      const written = absolute ? raw.replace(/^::+/, "") : raw;
      if (!written) continue;
      openings.unshift({ written, absolute });
    }
    const out: string[] = [];
    let q = "";
    for (const { written, absolute } of openings) {
      q = absolute || !q ? written : `${q}::${written}`;
      out.unshift(q);
    }
    if (eigen) out.push("");
    return out;
  }

  /** Resolves a constant path the way Ruby would. `container` is either a
   * cref from `lexicalScopes` (each scope, then the ancestors of the
   * innermost, then top-level) or a namespace string, read as if every `::`
   * segment were its own block-form scope (YARD and indexed containers, where
   * the nesting is not known). */
  resolveConstName(
    path: string,
    container: string | readonly string[],
  ): string | null {
    const scopes = typeof container === "string"
      ? nestedScopes(container)
      : container;
    return this.#lookupConst(
      path,
      scopes,
      typeof container === "string" ? null : scopes[0] ?? null,
    );
  }

  /** Lexical scopes, then `ancestorsOf`'s ancestors (skipped when null, which
   * is how `ancestors` itself resolves mixins without recursing), then
   * top-level. A path `A::B` the index does not hold as written is `A`, then
   * `B` in `A` or its ancestors (`#member`). */
  #lookupConst(
    path: string,
    scopes: readonly string[],
    ancestorsOf: string | null,
  ): string | null {
    const ns = this.namespaceIndex();
    // A leading `::` is absolute. It must not be concatenated onto the
    // container (`Z::` + `::Game::Player`).
    if (path.startsWith("::")) {
      const abs = path.replace(/^::+/, "");
      if (!abs) return null;
      return this.#topLevel(abs) ?? this.#qualified(abs, [""], null);
    }
    for (const scope of scopes) {
      const key = scope ? `${scope}::${path}` : this.#topLevel(path);
      if (key && ns.has(key)) return key;
    }
    if (ancestorsOf) {
      // A prepended module comes before the class itself.
      for (const anc of this.ancestors(ancestorsOf)) {
        if (anc === ancestorsOf) continue;
        const key = `${anc}::${path}`;
        if (ns.has(key)) return key;
      }
    }
    return this.#topLevel(path) ?? this.#qualified(path, scopes, ancestorsOf);
  }

  /** A top-level constant. One written in `class Object` is the same. */
  #topLevel(path: string): string | null {
    const ns = this.namespaceIndex();
    return ns.has(path)
      ? path
      : ns.has(`Object::${path}`)
      ? `Object::${path}`
      : null;
  }

  /** Guards `#member` while it walks ancestors: building those can resolve a
   * qualified mixin name, which must not walk them again. */
  #inMember = false;

  /** `A::B::C` segment by segment: `A` as a bare constant from here, then each
   * next name in the one before it (`#member`). Null for a bare name. */
  #qualified(
    path: string,
    scopes: readonly string[],
    ancestorsOf: string | null,
  ): string | null {
    const parts = path.split("::");
    if (parts.length < 2 || parts.some((p) => !p)) return null;
    let cur = this.#lookupConst(parts[0]!, scopes, ancestorsOf);
    for (let i = 1; cur && i < parts.length; i++) {
      cur = this.#member(cur, parts[i]!);
    }
    return cur;
  }

  /** `scope::name`: defined in `scope`, else in its ancestors (a superclass
   * or a mixin). Never top level: Ruby does not search `Object` (or what it
   * mixes in) for a qualified constant, so `Foo::String` is a NameError. */
  #member(scope: string, name: string): string | null {
    const ns = this.namespaceIndex();
    const direct = `${scope}::${name}`;
    if (ns.has(direct)) return direct;
    if (this.#inMember) return null;
    this.#inMember = true;
    try {
      for (const anc of this.ancestors(scope)) {
        if (anc === "Object") break;
        const key = `${anc}::${name}`;
        if (ns.has(key)) return key;
      }
    } finally {
      this.#inMember = false;
    }
    return null;
  }

  resolveConst(
    path: string,
    container: string | readonly string[],
  ): Def | null {
    const key = this.resolveConstName(path, container);
    return key ? this.namespaceIndex().get(key) ?? null : null;
  }

  /** Nearest instance (or singleton) method of `name` on `qualified`. */
  nearestMethod(
    qualified: string,
    name: string,
    singleton = false,
  ): Def | undefined {
    // A later `def` replaces an earlier `attr_reader` of the same name.
    return this.nearestMethods(qualified, name, singleton).at(-1);
  }

  /** Every copy of `name` in the nearest owner of Ruby's method resolution
   * order on `qualified` (a class reopened across files has several), in
   * index order. Singleton: the class's own `def self.x`, then the modules it
   * `extend`s, then up the superclass chain. Instance: `ancestors`. */
  nearestMethods(qualified: string, name: string, singleton = false): Def[] {
    // methodsOf is nearest class first, and within a class index order.
    let nearest: Def | undefined;
    const out: Def[] = [];
    for (
      const method of this.methodsOf(
        qualified,
        singleton ? { singleton: true } : {},
      )
    ) {
      if (method.name !== name) continue;
      nearest ??= method;
      // `extend self` puts a module's `def m` behind its own `def self.m`.
      if (
        method.container !== nearest.container ||
        !method.singleton !== !nearest.singleton
      ) break;
      out.push(method);
    }
    return out;
  }

  /** The class a call's receiver is, and whether the call is on the class
   * itself. A literal is its core class; a typed receiver is an instance, a
   * constant holding a value included; any other constant is the class, and so
   * is `x.class`. */
  receiverClass(
    uri: string,
    recv: Node,
  ): { cls: string; singleton: boolean } | null {
    const bare = unwrapParens(recv) ?? recv;
    const constant = bare.type === "constant" ||
      bare.type === "scope_resolution";
    const typed = literalCoreClass(recv) ?? this.receiverType(uri, recv)?.class;
    if (typed) return { cls: typed, singleton: false };
    const of = classCall(bare);
    if (of?.type === "self") {
      const cls = sideAt(of) === "instance" ? this.enclosingNamespace(of) : "";
      return cls ? { cls, singleton: true } : null;
    }
    if (of) {
      const at = this.receiverClass(uri, of);
      return at && !at.singleton && !CORE_CLASSES.has(at.cls)
        ? { cls: at.cls, singleton: true }
        : null;
    }
    const cls = constant ? this.#classNamed(bare) : null;
    return cls ? { cls, singleton: true } : null;
  }

  /** The defs a call of `name` on `recv` dispatches to — hover and definition
   * share this. The nearest owner by Ruby's method resolution order
   * (`nearestMethods`), on the side the receiver is: an instance method is not
   * there on the class, nor a class method on an instance. Empty when the
   * receiver does not type. */
  callTargets(uri: string, recv: Node, name: string): Def[] {
    const at = this.receiverClass(uri, recv);
    if (!at) return [];
    return this.nearestMethods(at.cls, name, at.singleton);
  }

  /** A module's `def self.x` is answered only by that module: `extend` and
   * `include` hand on its instance methods, never these. And a bare `x` or
   * `self.x` reaches only the side of its class that `self` is on. True when
   * the call of `def` at `node` (`recv.x`, `self.x` or a bare `x`) cannot
   * reach it, so a word match must not stand in for dispatch. The same goes for
   * the other side of a receiver's class. A receiver that does not type keeps
   * it. */
  outOfReach(uri: string, node: Node | null | undefined, def: Def): boolean {
    if (node?.type !== "identifier" || !def.container) return false;
    const call = node.parent?.type === "call" &&
        node.parent.childForFieldName("method")?.id === node.id
      ? node.parent
      : null;
    const recv = unwrapParens(call?.childForFieldName("receiver") ?? null);
    if (
      (!recv || recv.type === "self") && !NAMES_METHOD.has(node.parent!.type) &&
      this.#onOtherSide(node, def)
    ) return true;
    if (recv && recv.type !== "self") {
      const at = this.receiverClass(uri, recv);
      const on = (singleton: boolean) =>
        this.methodsOf(at!.cls, { singleton }).includes(def);
      if (at && on(!at.singleton) && !on(at.singleton)) return true;
    }
    if (!def.singleton) return false;
    if (this.namespaceIndex().get(def.container)?.kind !== "module") {
      return false;
    }
    if (call && recv && recv.type !== "self") {
      const at = this.receiverClass(uri, recv);
      return !!at && !(at.singleton && at.cls === def.container);
    }
    // `x` or `self.x`: only code in the module itself has it as `self`.
    return this.enclosingNamespace(node) !== def.container;
  }

  /** `@param` type for `param`, and the namespace of the method that wrote it.
   * The def's own tag wins, even with no type. Otherwise the nearest ancestor
   * method of the same name and singleton bit. Match is by parameter name. */
  paramType(
    def: Def,
    param: string,
  ): { type: string; container: string } | undefined {
    const own = def.tags?.params.find((p) => p.name === param);
    if (own) {
      return own.type
        ? { type: own.type, container: def.container ?? "" }
        : undefined;
    }
    return this.#inherited(def, (other) => {
      const hit = other.tags?.params.find((p) => p.name === param);
      return hit?.type
        ? { type: hit.type, container: other.container ?? "" }
        : undefined;
    });
  }

  /** `@return` type and the namespace of the method that wrote it. */
  returnType(def: Def): { type: string; container: string } | undefined {
    if (def.tags?.returns) {
      return { type: def.tags.returns, container: def.container ?? "" };
    }
    return this.#inherited(
      def,
      (other) =>
        other.tags?.returns
          ? { type: other.tags.returns, container: other.container ?? "" }
          : undefined,
    );
  }

  #inherited<T>(def: Def, pick: (other: Def) => T | undefined): T | undefined {
    if (!def.container || !def.name) return undefined;
    for (
      const other of this.methodsOf(def.container, {
        singleton: !!def.singleton,
      })
    ) {
      if (other === def || other.name !== def.name) continue;
      // An earlier def in this class is overridden, not an ancestor.
      if ((other.container ?? "") === (def.container ?? "")) continue;
      const hit = pick(other);
      if (hit) return hit;
    }
    return undefined;
  }

  #resolveArms(type: string, container: string): string[] {
    const out: string[] = [];
    for (const path of armPaths(type)) {
      // `[Integer, Float]` is one class in the core tables.
      const core = /^(?:::)?(?:Integer|Float)$/.test(path) ? "Numeric" : path;
      if (CORE_CLASSES.has(core)) {
        if (!out.includes(core)) out.push(core);
        continue;
      }
      const q = this.resolveConstName(path, container);
      if (q) out.push(q);
    }
    return out;
  }

  #yardGuess(type: string, container: string): TypeGuess {
    const classes = this.#resolveArms(type, container);
    if (classes.length > 1) {
      return { class: classes[0]!, classes, source: "yard" };
    }
    return {
      class: classes[0] ?? "",
      source: "yard",
      ...(classes[0] === "Array"
        ? { element: this.#yardElement(type, container) }
        : {}),
    };
  }

  /** The `Player` of `Array<Player>`. */
  #yardElement(type: string, container: string): TypeGuess | null {
    const arms = typeArms(type).filter((arm) => arm !== "nil");
    const inner = arms.length === 1
      ? arms[0]!.match(/^(?:::)?Array<(.+)>$/)?.[1]
      : undefined;
    const guess = inner ? this.#yardGuess(inner, container) : null;
    return guess?.class ? guess : null;
  }

  #defAt(uri: string, name: Node): Def | undefined {
    return (this.#ws.defs.get(name.text) ?? []).find((d) =>
      d.uri === uri && d.range.start.line === name.startPosition.row &&
      d.range.start.character === name.startPosition.column
    );
  }

  /** The definitions a call of `x` or `self.x` reaches from its class: those
   * of the nearest owner in Ruby's lookup order on the side `self` is on (the
   * class in `def self.y`, an instance in `def y`), else those in the same
   * file. */
  contextCandidates(uri: string, pos: Pos, found: Def[]): Def[] | null {
    const tree = this.#ws.fileTree(uri);
    const node = tree?.rootNode.descendantForPosition({
      row: pos.line,
      column: pos.character,
    });
    if (!node) return null;

    const ns = this.enclosingNamespace(node);
    const side = sideAt(node);
    if (side === "skip") {
      for (const owner of this.ancestors(ns)) {
        const hits = found.filter((f) => f.container === owner);
        if (hits.length > 0) return hits;
      }
    } else if (ns) {
      const own = this.methodsOf(ns, { singleton: side === "singleton" })
        .filter((m) => found.includes(m));
      if (own.length > 0) {
        return own.filter((m) => m.container === own[0]!.container);
      }
    }

    const inFile = found.filter((f) => f.uri === uri);
    return inFile.length > 0 ? inFile : null;
  }

  /** Whether `def` is on the side of its class that `self` at `node` is not:
   * `def self.x` for a bare `x` in an instance method. */
  #onOtherSide(node: Node, def: Def): boolean {
    const ns = this.enclosingNamespace(node);
    const side = sideAt(node);
    if (!ns || side === "skip") return false;
    const singleton = side === "singleton";
    return this.methodsOf(ns, { singleton: !singleton }).includes(def) &&
      !this.methodsOf(ns, { singleton }).includes(def);
  }

  /** Instance (default) or singleton method Defs reachable on `qualifiedClass`,
   * nearest first. The walk is class hierarchy (superclass chain + `include`d /
   * `extend`ed modules), not an inference hop, so it's always permitted. Cached
   * against `ws.generation`; cycle-guarded. */
  methodsOf(qualifiedClass: string, opts: { singleton?: boolean } = {}): Def[] {
    this.#ensureMethodIndex();
    const out: Def[] = [];
    const gone = new Set<string>();
    const take = (ns: string, singleton: boolean) => {
      const removed = (this.#removals.get(ns) ?? []).filter((r) =>
        r.singleton === singleton
      );
      for (const m of this.#methodsByContainer.get(ns) ?? []) {
        if (!!m.singleton !== singleton || gone.has(m.name!)) continue;
        // Between files the order is not known: the method stays.
        const taken = removed.some((r) =>
          r.name === m.name && r.uri === m.uri && r.line >= m.range.start.line
        );
        if (!taken) out.push(m);
      }
      for (const r of removed) if (r.chain) gone.add(r.name);
    };
    if (opts.singleton === true) {
      // `Class.x`: the singleton class's ancestors. Each class in the
      // superclass chain contributes its own singleton methods, preceded by
      // the *instance* methods of the modules it `extend`s (extend adds a
      // module's instance methods, including those it `include`s, as class
      // methods).
      for (
        const { ns, singleton } of this.#singletonAncestors(qualifiedClass)
      ) take(ns, singleton);
    } else {
      for (const ns of this.ancestors(qualifiedClass)) take(ns, false);
    }
    return out;
  }

  /** Whether `undef_method :name` in `qualified` or above it ends the lookup:
   * then no object of it has the method, whoever else defines it. */
  undefines(qualified: string, name: string, singleton = false): boolean {
    this.#ensureMethodIndex();
    const owners = singleton
      ? this.#singletonAncestors(qualified)
      : this.ancestors(qualified).map((ns) => ({ ns, singleton: false }));
    return owners.some((o) =>
      this.#removals.get(o.ns)?.some((r) =>
        r.chain && r.name === name && r.singleton === o.singleton
      )
    ) && this.nearestMethods(qualified, name, singleton).length === 0;
  }

  /** Qualified names whose instance methods are reachable on an instance of
   * `qualified`, nearest first: Ruby's `ancestors`, workspace names only. The
   * modules it `prepend`s, itself, the modules it `include`s (each expanded to
   * its own ancestors), then its superclass's ancestors. `extend` mixes in
   * singleton methods, not instance methods, so it's excluded here.
   * Cycle-guarded — reopened classes and mutual includes both terminate. */
  ancestors(qualified: string): string[] {
    return this.#ancestors(qualified, new Map(), new Set());
  }

  #ancestors(
    ns: string,
    memo: Map<string, string[]>,
    open: Set<string>,
  ): string[] {
    if (!ns) return [];
    const done = memo.get(ns);
    if (done) return done;
    if (open.has(ns)) return [];
    open.add(ns);
    const mixins = this.#mixins(ns);
    const superclass = this.#superclassOf(ns);
    const above = superclass ? this.#ancestors(superclass, memo, open) : [];
    const modules = (list: Mixin[]) =>
      list.map((mod) => {
        const q = this.#lookupConst(mod.name, mod.scopes, null);
        return q ? this.#ancestors(q, memo, open) : [];
      });
    const included = modules(mixins.includes);
    // A module the superclass took after this class did is on both: Ruby does
    // not take this class's copy away.
    const late = new Set(
      above.length > 0
        ? mixins.includes.flatMap(({ at }, i) =>
          included[i].filter((m) =>
            above.includes(m) && this.#after(at, m, ns, memo, open)
          )
        )
        : [],
    );
    const out = linearize(
      ns,
      modules(mixins.prepends),
      included,
      above.filter((m) => !late.has(m)),
    );
    open.delete(ns);
    memo.set(ns, out);
    return out;
  }

  /** Whether every class above `ns` that mixes in `module` does so in an
   * opening below `opening`, in the same file. Between files the order is not
   * known. */
  #after(
    opening: Def,
    module: string,
    ns: string,
    memo: Map<string, string[]>,
    open: Set<string>,
  ): boolean {
    const sites = this.#classChain(ns).slice(1).flatMap((cls) => {
      const { includes, prepends } = this.#mixins(cls);
      return [...includes, ...prepends].filter((mod) => {
        const q = this.#lookupConst(mod.name, mod.scopes, null);
        return q &&
          (q === module || this.#ancestors(q, memo, open).includes(module));
      });
    });
    return sites.length > 0 && sites.every(({ at }) =>
      at.uri === opening.uri &&
      at.range.start.line > opening.range.start.line
    );
  }

  /** The singleton class's ancestors of `qualified`, nearest first: for each
   * class in the superclass chain, the modules `class << self` `prepend`s, its
   * own singleton methods (`singleton`), then the modules it `extend`s, whose
   * instance methods are class methods here. A module `extend`ed lower in the chain is not repeated higher. */
  #singletonAncestors(
    qualified: string,
  ): { ns: string; singleton: boolean }[] {
    const memo = new Map<string, string[]>();
    const open = new Set<string>();
    // A singleton class is a key no constant can spell.
    const meta = (ns: string) => `#<${ns}>`;
    let chain: string[] = [];
    const classes = this.#classChain(qualified);
    for (let i = classes.length - 1; i >= 0; i--) {
      const ns = classes[i]!;
      const modules = (list: Mixin[]) =>
        list.map((mod) => {
          const q = this.#lookupConst(mod.name, mod.scopes, null);
          return q ? this.#ancestors(q, memo, open) : [];
        });
      const mixins = this.#mixins(ns);
      chain = linearize(
        meta(ns),
        modules(mixins.singletonPrepends),
        modules(mixins.extends),
        chain,
      );
    }
    return chain.map((key) =>
      key.startsWith("#<")
        ? { ns: key.slice(2, -1), singleton: true }
        : { ns: key, singleton: false }
    );
  }

  /** `include` / `extend` / `prepend` module names declared on a namespace,
   * unioned across every file that reopens it, each in the order Ruby mixes
   * them in. Cached against `ws.generation`. */
  #mixins(qualified: string): Mixins {
    if (this.#mixinGeneration !== this.#ws.generation) {
      this.#mixinIndex = new Map();
      for (const [name, locs] of this.#ws.defs) {
        for (const loc of locs) {
          // A constant too: `Point = Struct.new do include M end`.
          if (
            !loc.includes && !loc.extends && !loc.prepends &&
            !loc.singletonPrepends
          ) continue;
          const q = loc.container ? `${loc.container}::${name}` : name;
          // The body that wrote the mixin is the innermost scope, then the
          // bodies around that opening: `module A::B; class C` is `A::B::C`,
          // `A::B`, never `A`.
          const scopes = [
            q,
            ...(loc.cref ?? nestedScopes(loc.container ?? "")),
          ];
          const bag = this.#mixinIndex.get(q) ?? structuredClone(NO_MIXINS);
          for (const kind of Object.keys(bag) as (keyof Mixins)[]) {
            for (const name of loc[kind] ?? []) {
              bag[kind].push({ name, scopes, at: loc });
            }
          }
          this.#mixinIndex.set(q, bag);
        }
      }
      this.#mixinGeneration = this.#ws.generation;
    }
    return this.#mixinIndex.get(qualified) ?? NO_MIXINS;
  }

  /** What the constant at `node` names, by Ruby's lookup from there. Aliases
   * (`Hero = Game::Player`) are followed. Null when `node` is not a constant
   * path, or the aliases go in a circle. */
  constantTarget(node: Node): ConstantTarget | null {
    const seen = new Set<string>();
    let cur = node;
    while (true) {
      const path = constantPath(cur);
      if (!path) return null;
      const q = this.resolveConstName(path, this.lexicalScopes(cur));
      if (!q) return { name: path.replace(/^::/, ""), defined: false };
      if (seen.has(q)) return null;
      seen.add(q);
      const writes = this.#constantWrites(q);
      if (!writes) return { name: q, defined: true };
      const made = writes.map((w) => factoryOf(w.value)).find(Boolean);
      if (made) return { name: q, defined: true, module: made === "Module" };
      const value = writes.length === 1 ? writes[0]!.value : null;
      if (!value || !constantPath(value)) return { writes };
      cur = value;
    }
  }

  /** The workspace class or module the constant at `node` names. */
  #classNamed(node: Node): string | null {
    const target = this.constantTarget(node);
    return target && "name" in target && target.defined ? target.name : null;
  }

  /** Every assignment of the constant `qualified`; null when a `class` or
   * `module` opens it. */
  #constantWrites(qualified: string): ConstantWrite[] | null {
    const at = qualified.lastIndexOf("::");
    const container = at < 0 ? "" : qualified.slice(0, at);
    const name = at < 0 ? qualified : qualified.slice(at + 2);
    const defs = (this.#ws.defs.get(name) ?? []).filter((d) =>
      d.kind && d.kind !== "method" && (d.container ?? "") === container
    );
    if (defs.some((d) => d.kind !== "constant")) return null;
    const writes: ConstantWrite[] = [];
    for (const def of defs) {
      let target = this.#ws.fileTree(def.uri)?.rootNode.descendantForPosition({
        row: def.range.start.line,
        column: def.range.start.character,
      }) ?? null;
      if (target?.parent?.type === "scope_resolution") target = target.parent;
      const left = target?.parent?.type === "left_assignment_list"
        ? target.parent
        : target;
      const assignment = left?.parent;
      if (!target || !left || !assignment || !isAssignNode(assignment)) {
        continue;
      }
      const value = assignment.type === "operator_assignment" &&
          assignment.childForFieldName("operator")?.text !== "||="
        ? null
        : assignedValue(assignment, left, target);
      writes.push({ uri: def.uri, assignment, value: unfrozen(value) });
    }
    return writes;
  }

  /** `MAX = 3`, `HERO = Player.new`: the type of the value the constant holds,
   * when every assignment of it agrees. Null for a class or module. */
  #typeConstant(node: Node): TypeGuess | null {
    const target = this.constantTarget(node);
    if (!target) return null;
    if ("name" in target) {
      return !target.defined && NUMERIC_CONSTANTS.has(target.name)
        ? {
          class: "Numeric",
          source: "computed",
          ...(target.name === "Float::DIG" ? {} : { float: true }),
        }
        : null;
    }
    const guesses = target.writes.map((w) => this.#typeWrite(w));
    const first = guesses[0];
    if (!first || guesses.some((g) => !g || !sameGuess(g, first))) return null;
    return guesses.length === 1
      ? first
      : { ...beside(first, guesses), keys: undefined };
  }

  /** `node` as a path from `args.state` (`args.state.player.x`), or null. */
  statePath(uri: string, node: Node): string | null {
    const path = this.#enginePath(uri, node);
    return path === "args.state" || path?.startsWith("args.state.")
      ? path
      : null;
  }

  /** What `chainPath` said of each node, until the next edit. */
  #pathsOf(): Map<string, string | null> {
    if (this.#pathsGeneration !== this.#ws.generation) {
      this.#paths.clear();
      this.#pathsGeneration = this.#ws.generation;
    }
    return this.#paths;
  }
  #paths = new Map<string, string | null>();
  #pathsGeneration = -1;

  /** `statePath`, where that reads what is stored: `args.state.h.size` of a
   * hash is its size, whatever its key `:size` holds. */
  fieldPath(uri: string, node: Node): string | null {
    const path = this.statePath(uri, node);
    return path && this.#isHashMethod(path) ? null : path;
  }

  /** The last name of `path` is a method of the hash stored before it. An
   * entity of `args.state` gives the field instead. */
  #isHashMethod(path: string): boolean {
    const at = path.lastIndexOf(".");
    return HASH_METHODS.has(path.slice(at + 1)) &&
      this.#typeField(path.slice(0, at))?.class === "Hash";
  }

  /** `node` as a path from `args` or `Kernel`: `Grid.w` is `args.grid.w`. */
  #enginePath(uri: string, node: Node): string | null {
    const path = chainPath(
      { ws: this.#ws, resolver: this },
      uri,
      node,
      (name) => name in ENGINE_CONSTANTS,
      (link, at) => this.#pathsOf().get(placeIn(at, link)),
    );
    this.#pathsOf().set(placeIn(uri, unwrapParens(node) ?? node), path);
    const root = path?.match(/^[A-Z]\w*/)?.[0];
    return root && root in ENGINE_CONSTANTS
      ? ENGINE_CONSTANTS[root] + path!.slice(root.length)
      : path;
  }

  /** What the project adds to the lists in `args.state` (by path) and in
   * instance and class variables (by name). */
  #additions = {
    fields: new Map<string, Addition[]>(),
    variables: new Map<string, { at: Node; added: Addition[] }[]>(),
  };
  /** Every write to an instance or class variable, by its name. */
  #stored = new Map<string, FieldWrite[]>();
  /** Every `on.name = value` and `on.name << value` that is not on `args.state`
   * itself, by `name`: where that is an `attr_accessor`, it is `@name`. */
  #sent = new Map<string, { on: Node; write?: FieldWrite; to?: AddedTo }[]>();

  #fieldIndex = new Map<string, Map<string, FieldPlace>>();
  #fieldGeneration = -1;

  #sites = new Map<string, Sites>();

  /** What a file writes and adds to, read again only after it is edited. */
  #sitesOf(uri: string): Sites | null {
    const tree = this.#ws.fileTree(uri);
    if (!tree) return null;
    const known = this.#sites.get(uri);
    if (known?.tree === tree) return known;
    const sites: Sites = {
      tree,
      calls: new Map(),
      additions: [],
      stored: new Map(),
      fields: [],
    };
    this.#sites.set(uri, sites);
    for (const n of tree.rootNode.descendantsOfType(ADDING)) {
      if (n?.type === "call" && n.childForFieldName("arguments")) {
        const name = n.childForFieldName("method")?.text ?? "";
        const calls = sites.calls.get(name) ?? [];
        sites.calls.set(name, calls);
        calls.push(n);
      }
      const found = n && additionTo(n, uri);
      const on = found && unwrapParens(found.on);
      if (found && on) sites.additions.push({ on, added: found.added });
    }
    for (
      const assignment of tree.rootNode.descendantsOfType([
        "assignment",
        "operator_assignment",
      ])
    ) {
      const left = assignment?.childForFieldName("left");
      if (!assignment || !left) continue;
      const targets = left.type === "left_assignment_list"
        ? left.namedChildren
        : [left];
      for (const target of targets) {
        if (!target) continue;
        if (isStored(target)) {
          const writes = sites.stored.get(target.text) ?? [];
          sites.stored.set(target.text, writes);
          writes.push(variableWrite(uri, assignment, target));
          continue;
        }
        const at = fieldTarget(target);
        if (!at) continue;
        const write = {
          ...variableWrite(uri, assignment, target),
          name: at.name,
        };
        sites.fields.push({ target, at, write });
      }
    }
    return sites;
  }

  /** Every field the project assigns under `args.state`, by the path it is on:
   * `args.state.player.x = 1` files `x` under `args.state.player`. So do
   * `args.state.player[:x] = 1` and the keys of a hash literal. */
  #fields(): Map<string, Map<string, FieldPlace>> {
    if (this.#fieldGeneration === this.#ws.generation) return this.#fieldIndex;
    // Set first: a path is read while the index is built, never a field.
    this.#fieldGeneration = this.#ws.generation;
    const index = this.#fieldIndex = new Map<string, Map<string, FieldPlace>>();
    /** The fields on `path`. A field is one of its parent's too, with no write
     * of its own: `args.state.player.x = 1` makes the entity `player`. */
    const on = (path: string, from: FieldWrite): Map<string, FieldPlace> => {
      const known = index.get(path);
      if (known) return known;
      const fields = new Map<string, FieldPlace>();
      index.set(path, fields);
      const at = path.lastIndexOf(".");
      if (path !== "args.state") {
        place(on(path.slice(0, at), from), path.slice(at + 1), from);
      }
      return fields;
    };
    const place = (
      fields: Map<string, FieldPlace>,
      field: string,
      from: FieldWrite,
    ) => {
      const known = fields.get(field) ?? { places: [], writes: [] };
      fields.set(field, known);
      known.places.push(from);
      return known;
    };
    const add = (path: string, field: string, write: FieldWrite) => {
      place(on(path, write), field, write).writes.push(write);
      expand(`${path}.${field}`, write);
    };
    const expand = (path: string, write: FieldWrite) => {
      const hash = write.operator ? null : unfrozen(write.value);
      if (hash?.type !== "hash") return;
      for (const { key, name, value } of symbolPairs(hash)) {
        add(path, key, { ...write, name, value });
      }
    };
    const additions = this.#additions = {
      fields: new Map(),
      variables: new Map(),
    };
    const stored = this.#stored = new Map<string, FieldWrite[]>();
    const sent = this.#sent = new Map();
    const send = (name: string, found: ReturnType<typeof sent.get>) => {
      const known = sent.get(name) ?? [];
      sent.set(name, known);
      known.push(found);
    };
    const uris = new Set(this.#ws.fileUris());
    for (const uri of this.#sites.keys()) {
      if (!uris.has(uri)) this.#sites.delete(uri);
    }
    // First: what `@args` is decides which paths are the engine's.
    for (const uri of uris) {
      for (const [name, writes] of this.#sitesOf(uri)?.stored ?? []) {
        const known = stored.get(name) ?? [];
        stored.set(name, known);
        known.push(...writes);
      }
    }
    for (const uri of uris) {
      const sites = this.#sitesOf(uri);
      if (!sites) continue;
      for (const { on, added } of sites.additions) {
        if (isStored(on)) {
          const known = additions.variables.get(on.text) ?? [];
          additions.variables.set(on.text, known);
          known.push({ at: on, added });
          continue;
        }
        const path = this.statePath(uri, on);
        const read = on.type === "identifier"
          ? on
          : on.type === "call" && !on.childForFieldName("arguments") &&
              !on.childForFieldName("block")
          ? on.childForFieldName("method")
          : null;
        if (path !== "args.state" && read) {
          send(read.text, { on, to: { on, added } });
        }
        if (!path || path === "args.state") continue;
        const known = additions.fields.get(path) ?? [];
        additions.fields.set(path, known);
        known.push(...added);
      }
      for (const { target, at, write } of sites.fields) {
        const path = this.statePath(uri, at.on);
        // `args.state[:x]` is not a field of the entity.
        const isState = !path && target.type === "call" &&
          this.statePath(uri, target) === "args.state";
        if (path !== "args.state" && !isState && !at.index) {
          send(at.field, { on: at.on, write });
        }
        if (!isState && (!path || (at.index && path === "args.state"))) {
          continue;
        }
        if (isState) expand("args.state", write);
        else add(path!, at.field, write);
      }
    }
    return index;
  }

  /** The fields the project assigns on `path` (`args.state.player`). One only
   * written at `typing`, the name under the cursor, is not listed. */
  fieldsOf(path: string, typing?: { uri: string; pos: Pos }): string[] {
    const here = (w: FieldWrite) =>
      w.uri === typing?.uri &&
      w.name.startPosition.row === typing.pos.line &&
      w.name.startPosition.column <= typing.pos.character &&
      w.name.endPosition.column >= typing.pos.character;
    return [...this.#fields().get(path) ?? []]
      .filter(([, { places }]) => !places.every(here))
      .map(([field]) => field);
  }

  /** The class of what the project stores in the field at `path`. */
  #typeField(path: string): TypeGuess | null {
    const at = path.lastIndexOf(".");
    const writes = this.#fields().get(path.slice(0, at))?.get(
      path.slice(at + 1),
    )?.writes;
    if (!writes?.length) return null;
    return this.#agreed(path, () => ({
      values: writes.map((w) => () => this.#typeFieldWrite(path, w)),
      added: this.#additions.fields.get(path) ?? [],
    }));
  }

  /** What is being typed, and what each is taken to be meanwhile. */
  #assumed = new Map<string, TypeGuess | null>();
  /** The assumptions read since the innermost `#once` began. */
  #leans = new Map<string, TypeGuess | null>();
  /** Answers of this generation, with the assumptions each rests on. */
  #known = new Map<
    string,
    { guess: TypeGuess | null; leans: Map<string, TypeGuess | null> }
  >();
  #knownGeneration = -1;

  /** `type()`, worked out once per edit. Asked again while it is being worked
   * out, it is what `#assumed` says, null at first, so values that name each
   * other end. An answer that rests on such an assumption is used again only
   * where that still holds. With `assume` false nothing is assumed of `key`:
   * asked again meanwhile, it is worked out again. */
  #once(
    key: string,
    type: () => TypeGuess | null,
    assume = true,
  ): TypeGuess | null {
    const open = this.#assumed.get(key);
    if (open !== undefined) {
      this.#leans.set(key, open);
      return open;
    }
    if (this.#knownGeneration !== this.#ws.generation) {
      this.#known.clear();
      this.#knownGeneration = this.#ws.generation;
    }
    const outer = this.#leans;
    let known = this.#known.get(key);
    if (
      !known || [...known.leans].some(([k, v]) => this.#assumed.get(k) !== v)
    ) {
      const leans = this.#leans = new Map();
      if (assume) this.#assumed.set(key, null);
      try {
        // A longer chain than anyone writes: do not run out of stack.
        const guess = this.#assumed.size > MAX_OPEN ? null : type();
        if (assume) leans.delete(key);
        known = { guess, leans };
        this.#known.set(key, known);
      } finally {
        if (assume) this.#assumed.delete(key);
        this.#leans = outer;
      }
    }
    for (const [k, v] of known.leans) outer.set(k, v);
    return known.guess;
  }

  /** `type(node)`. In a chain of calls each link is typed once per edit, the
   * first one first: typed from the last one, a chain of `n` links is `n`
   * function calls deep, and each asks for the ones before it again. */
  #alongChain(
    what: string,
    uri: string,
    node: Node,
    type: (link: Node) => TypeGuess | null,
  ): TypeGuess | null {
    if (node.type !== "call") return type(node);
    const keyOf = (link: Node) => `${what}:${placeIn(uri, link)}`;
    const current = this.#knownGeneration === this.#ws.generation;
    const links = [node];
    for (
      let on = node.childForFieldName("receiver");
      on?.type === "call" && !(current && this.#known.has(keyOf(on)));
      on = on.childForFieldName("receiver")
    ) links.push(on);
    let guess: TypeGuess | null = null;
    for (const link of links.reverse()) {
      // An expression in a circle of variables is not null for that.
      guess = this.#once(keyOf(link), () => type(link), false);
    }
    return guess;
  }

  /** The class every one of the values gives the variable `key`, or null when
   * one is unknown or they differ. `nil` is where a variable starts, so it
   * counts only on its own. `list = list.reject { … }` is typed with what the
   * other writes give. */
  #agreed(key: string, held: () => Values): TypeGuess | null {
    return this.#once(key, () => this.#agree(key, held()));
  }

  #agree(key: string, { values, added }: Values): TypeGuess | null {
    let guesses = values.map((value) => value());
    const base = guesses.find((g) => g && g.class !== "NilClass");
    if (!base) return guesses.every(Boolean) ? guesses[0] ?? null : null;
    if (guesses.includes(null)) {
      this.#assumed.set(key, base);
      guesses = guesses.map((g, i) => g ?? values[i]!());
    }
    const held = guesses.filter((g) => g?.class !== "NilClass");
    if (held.some((g) => !g || !sameGuess(g, base))) return null;
    // Only the keys every one of the hashes has.
    const keys = base.keys?.filter((k) =>
      held.every((g) => g!.keys?.includes(k))
    );
    const { keys: _, ...one } = beside(base, held);
    const whole = keys?.length ? { ...one, keys } : one;
    if (base.class !== "Array") return whole;
    let element = held.map((g) => g!.element).reduce(mergeElements);
    this.#assumed.set(key, holding(base, element));
    element = mergeElements(element, this.#typeAdded(added));
    return holding(whole, element);
  }

  /** What `added` puts in a list. Undefined when it is empty. */
  #typeAdded(added: Addition[]): TypeGuess | null | undefined {
    let element: TypeGuess | null | undefined;
    for (const { uri, value, list } of added) {
      const guess = value && this.#typeValue(uri, value);
      const one = list
        ? guess?.class === "Array" ? guess.element : null
        : guess ?? null;
      element = mergeElements(element, one);
      if (element === null) return null;
    }
    return element;
  }

  #typeFieldWrite(key: string, write: FieldWrite): TypeGuess | null {
    if (isBinding(write.assignment)) return this.#typeBinding(write);
    if (!write.operator) {
      const left = write.assignment.childForFieldName("left");
      const tag = left?.type === "left_assignment_list" &&
        this.#ws.typeTag(write.uri, write.assignment.startPosition.row);
      // `a, b = …`: a tag types the one it names.
      return tag && tag.name !== write.name.text
        ? null
        : tag
        ? this.#yardGuess(tag.type, this.enclosingNamespace(write.name))
        : this.#typeWrite(write);
    }
    const on = this.#assumed.get(key);
    return on ? this.#operated(on, write) : null;
  }

  /** What `rescue Boom => err` and `for item in list` put in `name`. */
  #typeBinding({ uri, assignment, name }: FieldWrite): TypeGuess | null {
    if (assignment.type === "exception_variable") {
      const listed = assignment.parent?.childForFieldName("exceptions")
        ?.namedChildren ?? [];
      const only = listed.length === 1 && listed[0] &&
          constantPath(listed[0])
        ? this.constantTarget(listed[0])
        : null;
      const own = only && "name" in only && only.defined && !only.module;
      return { class: own ? only.name : "Exception", source: "computed" };
    }
    const list = assignment.childForFieldName("value")?.namedChild(0);
    const on = list && this.#typeValue(uri, list);
    if (on?.class !== "Array" && on?.class !== "Range") return null;
    const pattern = assignment.childForFieldName("pattern");
    if (pattern?.id === name.id) return on.element ?? null;
    // `for a, b in pairs` takes each Array apart.
    return on.element?.class === "Array" &&
        !pattern?.descendantsOfType("rest_assignment").length
      ? on.element.element ?? null
      : null;
  }

  /** Whether the project's class `qualified` is an error of Ruby's. */
  isException(qualified: string): boolean {
    const root = this.#classChain(qualified).at(-1) ?? "";
    const parent = this.namespaceIndex().get(root)?.superclass ?? "";
    return /^(::)?(Exception|StopIteration|\w+Error)$/.test(parent) &&
      CORE_CONSTANTS.has(parent.replace(/^::/, ""));
  }

  /** What `x += 1` stores when `x` holds `on`. */
  #operated(on: TypeGuess, { uri, operator, value }: FieldWrite) {
    return this.#returned(on, operator!, {
      args: 1,
      block: false,
      from: { uri, args: value ? [value] : [], block: null },
    });
  }

  #typeWrite({ uri, assignment, value }: ConstantWrite): TypeGuess | null {
    const tag = this.#ws.typeTag(uri, assignment.startPosition.row);
    if (tag) {
      const left = assignment.childForFieldName("left");
      return !tag.name || tag.name === left?.text
        ? this.#yardGuess(tag.type, this.enclosingNamespace(assignment))
        : null;
    }
    if (!value) return null;
    return this.#once(
      `write:${uri}:${value.startIndex}:${value.endIndex}`,
      () => {
        const guess = this.#typeValue(uri, value);
        return answersKnown(guess) ? guess : null;
      },
    );
  }

  /** The class of an expression a variable is assigned, or null unless it is
   * certain: literals, `Klass.new`, other constants, operators and calls whose
   * return class is known (`coreReturn`, probed in the engine) or documented
   * (`@return`). A method without `@return` is not read. */
  #typeValue(uri: string, value: Node): TypeGuess | null {
    const node = soleValue(value);
    return node &&
      this.#alongChain("value", uri, node, (n) => this.#typeNode(uri, n));
  }

  #typeNode(uri: string, node: Node): TypeGuess | null {
    if (node.type === "array") {
      const element = this.#typeAdded(
        node.namedChildren.filter((n) => n && n.type !== "comment").map((n) =>
          n!.type === "splat_argument"
            ? { uri, value: n!.namedChild(0), list: true }
            : { uri, value: n! }
        ),
      );
      return holding({ class: "Array", source: "literal" }, element);
    }
    const core = nodeClass(node);
    if (core) {
      const keys = node.type === "hash" ? hashLiteralKeys(node) : [];
      return {
        class: core,
        source: "literal",
        ...(node.type === "float" ? { float: true } : {}),
        ...(keys.length ? { keys } : {}),
        ...(node.type === "string_array" ? { element: STRING } : {}),
        ...(node.type === "symbol_array"
          ? { element: { class: "Symbol", source: "computed" } }
          : {}),
      };
    }
    const computed = (cls: string): TypeGuess => ({
      class: cls,
      source: "computed",
    });
    const agree = (a: Node | null, b: Node | null): TypeGuess | null => {
      const left = a && this.#typeValue(uri, a);
      const right = left && b && this.#typeValue(uri, b);
      return left && right && sameGuess(left, right)
        ? { ...beside(left, [right]), keys: undefined }
        : null;
    };
    switch (node.type) {
      case "chained_string":
      case "character":
        return computed("String");
      // `A = 1, 2` and `A = *list`.
      case "right_assignment_list":
      case "splat_argument":
        return computed("Array");
      case "instance_variable":
      case "class_variable":
        return this.#typeIvar(uri, node);
      case "range": {
        const ends = ["begin", "end"].map((end) => {
          const at = node.childForFieldName(end);
          return at && this.#typeValue(uri, at);
        });
        return { ...computed("Range"), element: ends[0] ?? ends[1] ?? null };
      }
      // `[a: 1]` holds a hash.
      case "pair":
        return computed("Hash");
      case "element_reference": {
        const on = node.childForFieldName("object");
        return on && this.#sentTo(uri, on, "[]", {
          args: node.namedChildCount - 1,
          block: false,
          from: {
            uri,
            args: node.namedChildren.slice(1) as Node[],
            block: null,
          },
        });
      }
      case "constant":
      case "scope_resolution":
        return this.#typeConstant(node);
      // `A = B = 3`
      case "assignment": {
        const right = node.childForFieldName("right");
        return right && this.#typeValue(uri, right);
      }
      case "conditional":
        return agree(
          node.childForFieldName("consequence"),
          node.childForFieldName("alternative"),
        );
      case "unary": {
        const method = UNARY_METHOD[node.child(0)?.type ?? ""];
        const operand = node.childForFieldName("operand");
        return method && operand
          ? this.#sentTo(uri, operand, method, { args: 0, block: false })
          : null;
      }
      case "binary": {
        const left = node.childForFieldName("left");
        const operator = node.childForFieldName("operator")?.text;
        if (!left || !operator) return null;
        return EITHER_SIDE.has(operator)
          ? agree(left, node.childForFieldName("right"))
          : this.#sentTo(uri, left, operator, {
            args: 1,
            block: false,
            from: {
              uri,
              args: [node.childForFieldName("right")!],
              block: null,
            },
          });
      }
      case "identifier": {
        const field = this.#typePath(uri, node);
        if (field) return field.guess;
        const scope = localScope(node, node.text);
        const local = scope && this.#localGuess(uri, node, scope);
        if (local) return local.guess?.class ? local.guess : null;
        if (scope && (isBlockNode(scope) || scope.type === "lambda")) {
          return this.#typeBlockParam(uri, node, scope);
        }
        return this.#isMethodParam(node)
          ? this.#paramGuess(uri, node)
          : this.#sentToSelf(node, node.text, { args: 0, block: false });
      }
      case "call": {
        const built = this.#newClass(node);
        if (built) {
          return built === "untyped" ? null : {
            class: built,
            source: "new",
            ...(built === "Array"
              ? holding(
                { class: built, source: "new" },
                this.#filled(uri, node),
              )
              : {}),
          };
        }
        const method = node.childForFieldName("method")?.text;
        // `break` in a block ends the call with a value of its own.
        if (
          !method ||
          ["arguments", "block"].some((part) =>
            node.childForFieldName(part)?.descendantsOfType("break").length
          )
        ) return null;
        const field = this.#typePath(uri, node);
        if (field) return field.guess;
        const recv = node.childForFieldName("receiver");
        return !recv || unwrapParens(recv)?.type === "self"
          ? this.#sentToSelf(node, method, callShape(uri, node))
          : this.#sentTo(uri, recv, method, callShape(uri, node));
      }
      default:
        return null;
    }
  }

  /** The class of `node` when it is a value of the engine's (`Grid.w`) or a
   * field of `args.state`; `guess` is null when the project's writes do not
   * agree on one. Null when `node` is neither, or is a method of what its
   * parent holds (`player.equip`). */
  #typePath(uri: string, node: Node): { guess: TypeGuess | null } | null {
    const path = this.#enginePath(uri, node);
    if (!path) return null;
    const value = ENGINE_VALUE_CLASS.get(path);
    if (value) return { guess: { class: value, source: "field" } };
    if (!path.startsWith("args.state.")) return null;
    const field = this.#typeField(path);
    const parent = path.slice(0, path.lastIndexOf("."));
    if (parent === "args.state") return { guess: field };
    const on = this.#typeField(parent);
    if (on && !CORE_CLASSES.has(on.class)) return null;
    if (this.#isHashMethod(path)) return null;
    const written = this.#fields().get(parent)?.has(
      path.slice(parent.length + 1),
    );
    return written || !on ? { guess: field } : null;
  }

  /** What `recv.name` returns (operators too), when that is certain. The
   * project's own method decides over mruby's, with or without `@return`. */
  #sentTo(
    uri: string,
    recv: Node,
    name: string,
    call: CallShape,
  ): TypeGuess | null {
    const on = this.#typeValue(uri, recv);
    if (!on) {
      // `Player.build`, `Math.sqrt(2)`: a call on the class or module itself.
      const path = unwrapParens(recv);
      const target = path && constantPath(path)
        ? this.constantTarget(path)
        : null;
      if (!target || "writes" in target) return null;
      const own = this.nearestMethod(target.name, name, true);
      if (own) return this.#guessReturn(own);
      if (
        target.name === "Array" && YIELDS_ELEMENT.has(name) &&
        ARRAY_CLASS_YIELDS.has(name) && name !== "any?" && name !== "all?" &&
        name !== "each" && call.block
      ) {
        // `Array.map(list) { … }` is `list.map { … }`.
        const list = call.from?.args[0];
        const on = list && this.#typeValue(uri, list);
        return on?.class === "Array" ? this.#returned(on, name, call) : null;
      }
      const cls = target.name === "Math"
        ? coreReturn("Math", name, call)
        : null;
      return cls ? this.#computed("Math", name, cls, call) : null;
    }
    return this.#returned(on, name, call);
  }

  /** What an `on` answers to `name`. */
  #returned(on: TypeGuess, name: string, call: CallShape): TypeGuess | null {
    if (on.classes && on.classes.length > 1) return null;
    const core = CORE_CLASSES.has(on.class) || on.class === "Enumerator";
    for (const owner of core ? coreOwners(on.class) : [on.class]) {
      const own = this.nearestMethod(owner, name);
      if (own) return this.#guessReturn(own) ?? this.#typeReader(own, on.class);
    }
    if (SAME_OBJECT.has(name) && (name !== "tap" || call.block)) return on;
    const cls = TO_STRING.has(name)
      ? "String"
      : core
      ? coreReturn(on.class, name, call)
      : null;
    if (on.class === "Array" && name === "sum" && call.args === 0) {
      const one = call.block ? this.#blockValue(call) : on.element;
      return one?.class === "Numeric"
        ? { ...NUMBER, ...(one.float ? { float: true } : {}) }
        : null;
    }
    if (on.class === "Array" || on.class === "Range") {
      const one = this.#oneElement(on, name, call);
      if (one) return one.guess;
    }
    if (!cls) return null;
    // `("a".."c").size` is nil.
    if (
      on.class === "Range" && name === "size" &&
      on.element?.class !== "Numeric"
    ) return null;
    const guess = this.#computed(on.class, name, cls, call, on.float);
    if (cls === "Array") return holding(guess, this.#listed(on, name, call));
    if (cls === "Enumerator") {
      guess.yields = this.#yieldedBy(on, name, call) ?? undefined;
    }
    return guess;
  }

  /** `list[0]`, `list.first`, `list.find { … }`: the element, when `name` is
   * such a call. */
  #oneElement(
    on: TypeGuess,
    name: string,
    call: CallShape,
  ): { guess: TypeGuess | null } | null {
    const one = { guess: on.element ?? null };
    if (ONE_ELEMENT.has(name) && call.args === 0) return one;
    if (ELEMENT_BY.has(name) && call.block) return one;
    if (on.class !== "Array" || !ELEMENT_AT.has(name)) return null;
    const [at] = call.from?.args ?? [];
    if (call.args === 1 && at) {
      const index = this.#typeValue(call.from!.uri, at);
      if (index?.class === "Numeric") return one;
      if (index?.class !== "Range") return { guess: null };
    } else if (call.args !== 2 || name === "dig" || name === "fetch") {
      return { guess: null };
    }
    return { guess: { ...on, keys: undefined } };
  }

  /** What the Array that `on.name` returns holds. */
  #listed(
    on: TypeGuess,
    name: string,
    call: CallShape,
  ): TypeGuess | null | undefined {
    const uri = call.from?.uri ?? "";
    // `insert(0, a)` puts `a` at 0.
    const args = (call.from?.args ?? []).slice(name === "insert" ? 1 : 0);
    const lists = LISTS.get(`${on.class}#${name}`);
    if (lists) return { class: lists, source: "computed" };
    if (MAPS_ELEMENTS.has(name)) return this.#blockValue(call);
    if (name === "flat_map" || name === "collect_concat") {
      const each = this.#blockValue(call);
      return each?.class === "Array" ? each.element : null;
    }
    if (on.class !== "Array" && on.class !== "Range") return null;
    if (name === "partition") {
      return holding({ class: "Array", source: "computed" }, on.element);
    }
    if (!KEEPS_ELEMENTS.has(name)) return null;
    const list = ADDS_LISTS.has(name);
    if (!list && !ADDS_ELEMENTS.has(name) && name !== "insert") {
      return on.element;
    }
    return mergeElements(
      on.element,
      this.#typeAdded(args.map((value) => ({ uri, value, list }))),
    );
  }

  /** What `call`'s block returns: its last statement, unless a `next` leaves
   * it earlier. */
  #blockValue(call: CallShape): TypeGuess | null {
    const block = call.from?.block;
    const body = block?.childForFieldName("body");
    if (!block || !body || block.descendantsOfType("next").length > 0) {
      return null;
    }
    const last = body.namedChildren.filter((n) => n?.type !== "comment").at(-1);
    return last ? this.#typeValue(call.from!.uri, last) : null;
  }

  /** What `Array.new(3) { … }` or `Array.new(3, 0)` holds. */
  #filled(uri: string, node: Node): TypeGuess | null | undefined {
    const call = callShape(uri, node);
    if (call.block) return this.#blockValue(call);
    if (call.args === 0) return undefined;
    const value = call.args === 2 ? call.from!.args[1]! : null;
    return value && this.#typeValue(uri, value);
  }

  /** `guess`, with what `scope` adds to the list the local `node` holds. */
  #withAdded(
    uri: string,
    scope: Node,
    node: Node,
    guess: TypeGuess | null,
  ): TypeGuess | null {
    if (guess?.class !== "Array") return guess;
    const key = `added:${uri}:${scope.id}:${node.text}`;
    // `list << list.first` says nothing new.
    const open = this.#assumed.get(key);
    if (open !== undefined) {
      this.#leans.set(key, open);
      return guess;
    }
    const more = this.#once(key, () => {
      const added = (this.#addedIn(uri, scope).get(node.text) ?? [])
        .filter(({ on }) => localScope(on, on.text)?.id === scope.id)
        .flatMap(({ added }) => added);
      return holding(LIST, this.#typeAdded(added));
    });
    return holding(guess, mergeElements(guess.element, (more ?? LIST).element));
  }

  /** What is added to lists in `scope`, by the local that holds the list. */
  #addedIn(uri: string, scope: Node): Map<string, AddedTo[]> {
    const flow = this.#flowOf(uri, scope);
    let found = this.#addedTo.get(flow);
    if (!found) {
      this.#addedTo.set(flow, found = new Map());
      for (const n of scope.descendantsOfType(ADDING)) {
        const to = n && additionTo(n, uri);
        const on = to && unwrapParens(to.on);
        if (on?.type !== "identifier") continue;
        const known = found.get(on.text) ?? [];
        found.set(on.text, known);
        known.push({ on, added: to!.added });
      }
    }
    return found;
  }

  /** The class of a block parameter, by what the method the block is given to
   * yields. */
  #typeBlockParam(uri: string, node: Node, block: Node): TypeGuess | null {
    const call = block.parent;
    if (
      call?.type !== "call" ||
      call.childForFieldName("block")?.id !== block.id
    ) return null;
    const at = paramPlace(block, node.text);
    if (!at) return null;
    const yields = this.#yielded(uri, call);
    if (!yields) return null;
    // `|a, b|` takes one Array apart.
    const spread = at.of > 1 && yields.length === 1;
    const whole = spread ? yields[0] : yields[at.place];
    if (!spread && !at.inner) return whole ?? null;
    return whole?.class === "Array" && !(spread && at.inner)
      ? whole.element ?? null
      : null;
  }

  /** What `call` passes its block. Null when that is not known. */
  #yielded(uri: string, call: Node): (TypeGuess | null)[] | null {
    const name = call.childForFieldName("method")?.text;
    const recv = call.childForFieldName("receiver");
    if (!name || !recv) return null;
    const shape = callShape(uri, call);
    const path = constantPath(unwrapParens(recv));
    if (path?.replace(/^::/, "") === "Array") {
      if (this.#classNamed(unwrapParens(recv)!)) return null;
      if (name === "new") return [NUMBER];
      const list = shape.from!.args[0];
      const on = ARRAY_CLASS_YIELDS.has(name) && list
        ? this.#typeValue(uri, list)
        : null;
      return on?.class === "Array" ? this.#yieldedBy(on, name, shape) : null;
    }
    const on = this.#typeValue(uri, recv);
    if (!on || (on.classes?.length ?? 1) > 1) return null;
    return this.#yieldedBy(on, name, shape);
  }

  #yieldedBy(
    on: TypeGuess,
    name: string,
    call: CallShape,
  ): (TypeGuess | null)[] | null {
    const core = CORE_CLASSES.has(on.class) || on.class === "Enumerator";
    for (const owner of core ? coreOwners(on.class) : [on.class]) {
      if (this.nearestMethod(owner, name)) return null;
    }
    if (YIELDS_SELF.has(name)) return [on];
    if (name === "each_with_object") {
      const memo = call.from?.args[0];
      return [
        on.class === "Array" || on.class === "Range"
          ? on.element ?? null
          : null,
        memo ? this.#typeValue(call.from!.uri, memo) : null,
      ];
    }
    switch (on.class) {
      case "Numeric":
        return NUMBER_YIELDS.has(name)
          ? [NUMBER]
          : NUMBER_YIELDS_INDEXED.has(name)
          ? [NUMBER, NUMBER]
          : null;
      case "String":
        return name === "each_char" || name === "each_line"
          ? [STRING]
          : name === "each_byte"
          ? [NUMBER]
          : null;
      case "Enumerator": {
        if (!on.yields) return null;
        if (name === "with_index" || name === "each_with_index") {
          return [on.yields[0] ?? null, NUMBER];
        }
        return ENUMERATOR_YIELDS.has(name) ? on.yields : null;
      }
      case "Array":
      case "Range": {
        const one = on.element ?? null;
        if (YIELDS_ELEMENT.has(name)) return [one];
        if (YIELDS_INDEXED.has(name)) return [one, NUMBER];
        if (YIELDS_PAIR.has(name)) return [one, one];
        if (name === "each_index") return [NUMBER];
        return YIELDS_SLICE.has(name)
          ? [holding({ class: "Array", source: "computed" }, on.element)]
          : null;
      }
      default:
        return null;
    }
  }

  /** What a call with no receiver, or on `self`, returns: a method of the
   * class it is in (a class method in the class body and in `def self.x`),
   * else a top-level method, else a Kernel function. */
  #sentToSelf(node: Node, name: string, call: CallShape): TypeGuess | null {
    const ns = this.enclosingNamespace(node);
    const kind = selfKind(node);
    if (ns && kind === "skip") return null;
    const own = ns
      ? this.nearestMethod(ns, name, kind === "singleton")
      : undefined;
    if (own) return this.#guessReturn(own);
    const top = (this.#ws.defs.get(name) ?? []).filter((d) =>
      d.kind === "method" && !d.singleton &&
      ["", "Object", "Kernel"].includes(d.container ?? "")
    );
    if (top.length > 0) {
      // Which file loads last is not known, so every copy has to agree.
      const guesses = top.map((d) => this.#guessReturn(d));
      const first = guesses[0];
      return first && guesses.every((g) => g && sameGuess(g, first))
        ? first
        : null;
    }
    const cls = coreReturn("Kernel", name, call);
    return cls ? this.#computed("Kernel", name, cls, call) : null;
  }

  /** The `cls` that `owner#name` returns, on a Float when `float`. */
  #computed(
    owner: string,
    name: string,
    cls: string,
    call: CallShape,
    float = false,
  ): TypeGuess {
    const guess: TypeGuess = { class: cls, source: "computed" };
    if (cls !== "Numeric") return guess;
    const [by] = call.from?.args ?? [];
    const given = !float && owner === "Numeric" && !!by &&
      !!this.#typeValue(call.from!.uri, by)?.float;
    return returnsFloat(owner, name, float, given)
      ? { ...guess, float: true }
      : guess;
  }

  /** One explicit hop of receiver typing (§3.2). Returns a core class or a
   * workspace-qualified class plus the rule that fired, or null when nothing is
   * certain. The `return`-dispatch rule may type the immediately-prior receiver,
   * but that result is never re-fed to type a further one — the chain stops. */
  receiverType(uri: string, receiver: Node): TypeGuess | null {
    return this.#alongChain("on", uri, receiver, (node) => {
      const guess = this.#receiverType(uri, node);
      return answersKnown(guess) ? guess : null;
    });
  }

  #receiverType(uri: string, receiver: Node): TypeGuess | null {
    // Completion after `(expr).` lands on the closing `)` token, whose parent
    // is the parenthesized receiver. One unwrap is not a hop: `(camera.ui)` is
    // still the call `camera.ui`.
    let node: Node | null = receiver;
    if (!node.isNamed && node.parent?.type === "parenthesized_statements") {
      node = node.parent;
    }
    node = unwrapParens(node);
    if (!node) return null;
    if (
      node.type === "identifier" || node.type === "call" ||
      node.type === "global_variable"
    ) {
      const field = this.#typePath(uri, node);
      if (field) {
        return field.guess && notNil(held(field.guess, "field"));
      }
    }
    if (node.type === "identifier") return notNil(this.#typeLocal(uri, node));
    if (
      node.type === "instance_variable" ||
      node.type === "class_variable"
    ) {
      return notNil(this.#typeIvar(uri, node));
    }
    if (node.type === "call") {
      return this.#typeReturn(uri, node) ?? this.#typeExpression(uri, node);
    }
    if (node.type === "constant" || node.type === "scope_resolution") {
      return this.#typeConstant(node);
    }
    return this.#typeExpression(uri, node);
  }

  /** `(1..5)`, `'a b'.split`, `list[0]`: typed as if assigned. A `@return` is
   * `#typeReturn`'s to follow: one hop, not two. */
  #typeExpression(uri: string, node: Node): TypeGuess | null {
    const guess = this.#typeValue(uri, node);
    return guess?.source === "return" ? null : guess;
  }

  /** The single literal RHS a local was assigned in `method`, if assigned
   * exactly once, never reassigned, and never mutated in place — element
   * assignment (`p[:y] = 0`) or a bang/`store` call changes the shape at
   * runtime, so the type is no longer certain and this returns null (the
   * diagnostics shape-check must never fire on an uncertain type — principle 2).
   */
  sameMethodLiteral(method: Node, name: string): Node | null {
    const assignments: Node[] = [];
    let mutated = false;

    const scan = (n: Node) => {
      // A block parameter shadows the method local; writes inside it do not
      // reassign or mutate the outer name.
      if (n !== method && isBlockNode(n) && blockBinds(n, name)) return false;
      if (assignmentWrites(n, name)) assignments.push(n);
      else if (elementMutates(n, name)) mutated = true;
      if (n.type === "call") {
        const recv = n.childForFieldName("receiver");
        const m = n.childForFieldName("method")?.text ?? "";
        if (
          recv?.type === "identifier" && recv.text === name &&
          (m.endsWith("!") || CHANGES_HASH.has(m))
        ) {
          mutated = true;
        }
      }
    };
    walk(method, scan);

    if (assignments.length !== 1 || mutated) return null;
    const only = assignments[0];
    const left = only.childForFieldName("left");
    // `+=` / mass assignment reassign the name but are not a single literal RHS.
    if (only.type !== "assignment" || left?.type !== "identifier") return null;
    // `p = ({ y: 1 })` is the hash. The parentheses are not a different value.
    const rhs = unwrapParens(only.childForFieldName("right"));
    return rhs && rhs.type in LITERAL_CLASS ? rhs : null;
  }

  /** The values the local `receiver` can hold: the right side of each write
   * that can have run last, less `nil`. `param` when it can also still be the
   * argument it began as. Null when it is not a local, or one of the writes
   * gives no value to read (`+=`, `a, b =`) or has a YARD `@type`. */
  localValues(
    uri: string,
    receiver: Node,
  ): { values: Node[]; param: boolean } | null {
    const scope = localScope(receiver, receiver.text);
    if (!scope) return null;
    const { flow, reach, isParam } = this.#reaching(uri, scope, receiver);
    if (!isParam && flow.writes.length === 0) return null;
    const values: Node[] = [];
    let param = false;
    const seen = new Set<Node>();
    const read = ({ writes, entry }: Reach): boolean => {
      param ||= entry && isParam;
      return writes.every((write) => {
        if (seen.has(write)) return true;
        seen.add(write);
        const operator = write.childForFieldName("operator")?.text;
        if (
          !isAssignNode(write) || (operator && operator !== "||=") ||
          write.childForFieldName("left")?.type !== "identifier" ||
          this.#ws.typeTag(uri, write.startPosition.row)
        ) return false;
        const value = unwrapParens(write.childForFieldName("right"));
        if (!value) return false;
        if (value.type !== "nil") values.push(value);
        const before = operator && flow.before.get(write);
        return !before || read(before);
      });
    };
    return read(reach) ? { values, param } : null;
  }

  /** The keys of the hashes the local `receiver` can hold, where what else it
   * can hold is not known: `min = { x: 0 }`, then `min = p` in a loop. Those
   * every such hash has. Empty when one of its values is no hash. */
  possibleKeys(uri: string, receiver: Node): string[] {
    const scope = receiver.type === "identifier"
      ? localScope(receiver, receiver.text)
      : null;
    if (!scope) return [];
    const { flow, reach, isParam } = this.#reaching(uri, scope, receiver);
    const local = { uri, scope, name: receiver, flow, isParam };
    const guesses = reach.writes.map((w) => this.#typeLocalWrite(local, w))
      .filter((g) => g && g.class !== "NilClass");
    if (guesses.some((g) => g!.class !== "Hash")) return [];
    return (guesses[0]?.keys ?? []).filter((key) =>
      guesses.every((g) => g!.keys?.includes(key))
    );
  }

  /** Whether `name` is a local of the scope it is in. */
  isLocal(uri: string, name: Node): boolean {
    const scope = localScope(name, name.text);
    if (!scope) return false;
    const { flow, isParam } = this.#reaching(uri, scope, name);
    return isParam || flow.writes.length > 0;
  }

  /** The class the `@param` of the parameter `param` names, if the project or
   * mruby has it. */
  paramClass(uri: string, param: Node): string | null {
    const name = param.childForFieldName("name") ?? param;
    return this.#paramGuess(uri, name)?.class || null;
  }

  /** Every call of `name` with arguments, in the project. */
  callsOf(name: string): { uri: string; call: Node }[] {
    return [...this.#ws.fileUris()].flatMap((uri) =>
      (this.#sitesOf(uri)?.calls.get(name) ?? []).map((call) => ({ uri, call }))
    );
  }

  /** What is written to the locals of each scope asked about, until the next
   * edit. */
  #flows = new Map<string, ScopeFlow>();
  #flowGeneration = -1;
  #addedTo = new WeakMap<ScopeFlow, Map<string, AddedTo[]>>();

  /** How many writes of a long-written local are typed already. */
  #typedTo = new WeakMap<LocalFlow, number>();

  #flowOf(uri: string, scope: Node): ScopeFlow {
    if (this.#flowGeneration !== this.#ws.generation) {
      this.#flows.clear();
      this.#needed.clear();
      this.#flowGeneration = this.#ws.generation;
    }
    const key = `${uri}:${scope.id}`;
    let scoped = this.#flows.get(key);
    if (!scoped) this.#flows.set(key, scoped = new ScopeFlow(scope));
    return scoped;
  }

  /** The local `name` of `scope`, and the writes of it that can be the last
   * when `name` is read. */
  #reaching(
    uri: string,
    scope: Node,
    name: Node,
  ): { flow: LocalFlow; reach: Reach; isParam: boolean } {
    const scoped = this.#flowOf(uri, scope);
    const isParam = isBlockNode(scope) || scope.type === "lambda" ||
      this.#isMethodParam(name);
    const flow = scoped.local(name.text, isParam);
    const reach = flow.reads.get(name.startIndex) ??
      { writes: flow.writes, entry: true };
    return { flow, reach, isParam };
  }

  /** The class the local `name` holds where it stands, when that is certain:
   * what every write that can have run last agrees on. Null when it is not a
   * local that is written, or is still the parameter it began as. */
  #localGuess(
    uri: string,
    name: Node,
    scope: Node,
  ): { guess: TypeGuess | null } | null {
    const { flow, reach, isParam } = this.#reaching(uri, scope, name);
    if (flow.writes.length === 0) return null;
    if (reach.writes.length === 0) return isParam ? null : { guess: null };
    const local = { uri, scope, name, flow, isParam };
    if (flow.writes.length > MAX_CHAIN) {
      // `x = x + 1` on line after line: each in turn, not one inside the next.
      let next = this.#typedTo.get(flow) ?? 0;
      while (next < flow.writes.length) {
        const write = flow.writes[next]!;
        if (write.startIndex >= name.startIndex) break;
        this.#typedTo.set(flow, ++next);
        this.#typeLocalWrite(local, write);
      }
    }
    if (this.#assumed.size > DEEP) this.#typeNeeded(uri, name, scope);
    const guess = this.#held(local, reach);
    return {
      guess: guess?.class === "Array"
        ? this.#withAdded(uri, scope, name, guess)
        : guess,
    };
  }

  /** Writes `#typeNeeded` has been at, until the next edit. */
  #needed = new Set<Node>();

  /** Types the locals that `name` is worked out from, each after those it needs
   * itself: `b = a.sort`, `c = b.uniq`, … goes as deep as it is long. */
  #typeNeeded(uri: string, name: Node, scope: Node): void {
    /** Each write, and then, `ready`, again when all it needs are typed. */
    const pending: { name: Node; scope: Node; write: Node; ready: boolean }[] =
      [];
    const add = (name: Node, scope: Node) => {
      for (const write of this.#reaching(uri, scope, name).reach.writes) {
        if (this.#needed.has(write)) continue;
        this.#needed.add(write);
        pending.push({ name, scope, write, ready: false });
      }
    };
    add(name, scope);
    for (let at = pending.pop(); at; at = pending.pop()) {
      if (at.ready) {
        const { flow, isParam } = this.#reaching(uri, at.scope, at.name);
        this.#typeLocalWrite({ uri, ...at, flow, isParam }, at.write);
        continue;
      }
      pending.push({ ...at, ready: true });
      const value = at.write.childForFieldName("right");
      for (const id of value?.descendantsOfType("identifier") ?? []) {
        const scope = id && localScope(id, id.text);
        if (scope) add(id, scope);
      }
    }
  }

  /** What `local` holds where `reach` says what it was last given. */
  #held(local: Local, reach: Reach): TypeGuess | null {
    const entry = reach.entry && local.isParam;
    const { writes } = reach;
    if (writes.length === 1 && !entry) {
      return this.#typeLocalWrite(local, writes[0]!);
    }
    const at = writes === local.flow.writes
      ? "all"
      : writes.map((w) => w.startIndex).join();
    const known = (guess: TypeGuess | null) => guess?.class ? guess : null;
    return this.#agreed(
      `local:${placeOf(local)}:${entry ? "param," : ""}${at}`,
      () => ({
        values: [
          ...(entry ? [() => known(this.#typeParam(local))] : []),
          ...writes.map((w) => () => known(this.#typeLocalWrite(local, w))),
        ],
        added: [],
      }),
    );
  }

  /** The argument `local` begins as. */
  #typeParam({ uri, scope, name }: Local): TypeGuess | null {
    return isBlockNode(scope) || scope.type === "lambda"
      ? this.#typeBlockParam(uri, name, scope)
      : this.#paramGuess(uri, name);
  }

  /** What `local` holds after `assignment`. The class is "" where a YARD tag
   * names one the project does not have. */
  #typeLocalWrite(local: Local, assignment: Node): TypeGuess | null {
    const { uri, name, flow } = local;
    const write = variableWrite(
      uri,
      assignment,
      localWrite(assignment, name.text)!,
    );
    if (isBinding(assignment)) return this.#typeBinding(write);
    const tag = this.#ws.typeTag(uri, assignment.startPosition.row);
    if (tag) {
      if (tag.name === name.text) {
        return this.#yardGuess(tag.type, this.enclosingNamespace(name));
      }
      if (tag.name) return { class: "", source: "yard" };
      // An unnamed tag does not cover `a, b =`.
      return assignment.childForFieldName("left")?.type ===
          "left_assignment_list"
        ? null
        : this.#yardGuess(tag.type, this.enclosingNamespace(name));
    }
    const before = flow.before.get(assignment);
    const either = isEither(assignment);
    if (!before || (!either && !write.operator)) return this.#typeWrite(write);
    return this.#once(
      `after:${placeOf(local)}:${assignment.startIndex}`,
      () => {
        if (either) return this.#typeEither(local, write, before);
        const on = before.writes.length > 0
          ? this.#held(local, before)
          : local.isParam
          ? this.#typeParam(local)
          : null;
        // A type that has no such operator is taken to be out of date.
        const sum = on && this.#operated(on, write);
        if (sum || (on && this.nearestMethod(on.class, write.operator!))) {
          return sum;
        }
        // Of the core classes, only a number takes a number after `+` or `-`.
        const value = write.value && nodeClass(write.value);
        return value === "Numeric" && /^[+-]$/.test(write.operator!)
          ? { class: value, source: "literal" }
          : null;
      },
    );
  }

  /** What `x ||= value` and `x &&= value` leave in `x`. */
  #typeEither(
    local: Local,
    write: FieldWrite,
    before: Reach,
  ): TypeGuess | null {
    const isOr = write.assignment.childForFieldName("operator")?.text === "||=";
    const value = this.#typeWrite(write);
    let out: TypeGuess | null | undefined;
    /** Adds what is left where `x` held `on`. `made` by a literal or `new`, it
     * is not nil; a `@return [Player]` or `list.first` can be. */
    const add = (on: TypeGuess | null, made: boolean) => {
      const isFalse = on?.class === "NilClass" || on?.class === "FalseClass";
      const held = !on?.class ? null : isFalse || made
        // `x ||= 1` keeps what is true, `x &&= 1` what is not.
        ? isFalse === isOr ? value : on
        : mergeElements(on, value);
      out = mergeElements(out, held);
    };
    if (before.entry) add(local.isParam ? this.#typeParam(local) : NIL, false);
    for (const w of before.writes) {
      // In a loop it finds what it left itself.
      if (w === write.assignment) continue;
      const given = w.type === "assignment" || isEither(w)
        ? soleValue(w.childForFieldName("right"))
        : null;
      const made = !!given && w.childForFieldName("operator")?.text !== "&&=" &&
        (!!nodeClass(given) || !!this.#newClass(given));
      add(this.#typeLocalWrite(local, w), made);
    }
    return out ?? null;
  }

  // Rule 1 (literal) + rule 2 (`Klass.new`): what the assignments of this
  // local that can have run last agree on. `+=` / `||=` / `&&=` and `a, b =`
  // count. Before any of them, a parameter is its `@param`.
  #typeLocal(uri: string, receiver: Node): TypeGuess | null {
    const scope = localScope(receiver, receiver.text);
    if (!scope) return null;
    const local = this.#localGuess(uri, receiver, scope);
    if (local) return local.guess;
    // A block parameter is not the method's `@param`.
    if (isBlockNode(scope) || scope.type === "lambda") {
      return this.#typeBlockParam(uri, receiver, scope);
    }
    return this.#isMethodParam(receiver)
      ? this.#paramGuess(uri, receiver)
      : this.#bareMethodReturn(receiver.text);
  }

  #isMethodParam(receiver: Node): boolean {
    const method = enclosingMethod(receiver);
    const params = method && parametersOf(method);
    if (!method || !params) return false;
    return paramIdents(params).some((id) => id.text === receiver.text);
  }

  /** Paren-less `helper.draw`: no local, so the unique instance method's
   * `@return` types it. One hop — the caller does not re-feed the result. */
  #bareMethodReturn(name: string): TypeGuess | null {
    const candidates = (this.#ws.defs.get(name) ?? []).filter((d) =>
      d.kind === "method" && !d.singleton
    );
    if (new Set(candidates.map((c) => c.container ?? "")).size !== 1) {
      return null;
    }
    return this.#guessReturn(candidates[0]!);
  }

  #guessReturn(target: Def): TypeGuess | null {
    const owned = this.returnType(target);
    if (!owned) return null;
    const classes = this.#resolveArms(owned.type, owned.container);
    if (classes.length === 0) return null;
    if (classes.length === 1) {
      return {
        class: classes[0]!,
        source: "return",
        ...(classes[0] === "Array"
          ? { element: this.#yardElement(owned.type, owned.container) }
          : {}),
      };
    }
    return { class: classes[0]!, classes, source: "return" };
  }

  #paramGuess(uri: string, receiver: Node): TypeGuess | null {
    const method = enclosingMethod(receiver);
    const nameNode = method?.childForFieldName("name");
    const params = method?.childForFieldName("parameters");
    if (!method || !nameNode || !params) return null;
    if (!paramIdents(params).some((id) => id.text === receiver.text)) {
      return null;
    }
    const def = this.#defAt(uri, nameNode);
    if (!def) return null;
    const owned = this.paramType(def, receiver.text);
    if (!owned) return null;
    return this.#yardGuess(owned.type, owned.container);
  }

  // Rule 3: every `@ivar = …` (or `@@cvar = …`) in the enclosing class body
  // must agree on one literal/`new` type; any untypeable or conflicting
  // assignment -> null. Nested class and module bodies are a different
  // object. With no enclosing class (a top-level `def tick`, or a class a
  // dangling dot collapsed into an ERROR node) the writes are read from the
  // whole file, outside any class body. In a class they are those of all the
  // code that runs on the same objects (`#sharing`).
  #typeIvar(uri: string, receiver: Node): TypeGuess | null {
    const { owner, isSame, shared } = this.#variable(uri, receiver);
    return this.#agreeIvar(uri, receiver, owner, isSame, shared);
  }

  /** Which variable `receiver` is: `owner` tells it from others of the name,
   * `isSame` whether another node is the same one, and `shared` is the code
   * that has it, where that is a class's. */
  #variable(uri: string, receiver: Node): {
    owner: string;
    isSame: (uri: string, variable: Node) => boolean;
    shared: ReadonlySet<string> | null;
  } {
    if (!enclosingClass(receiver)) {
      // No class: the ivar belongs to the top-level object (`def tick args`
      // in main.rb), or its class collapsed. Either way every write in this
      // file outside a class body is a write to it, so the scope is the
      // whole file, not the `if` or block the receiver sits in.
      return {
        owner: uri,
        isSame: (at, on) => at === uri && !enclosingClass(on),
        shared: null,
      };
    }
    const owner = this.#ownerOf(receiver);
    const shared = this.#sharing(owner);
    return {
      owner: `in ${owner}`,
      isSame: (_, on) => this.#isIn(shared, on),
      shared: receiver.type === "instance_variable" ? shared : null,
    };
  }

  /** The values the project assigns the instance variable at `receiver`, where
   * each can be read. */
  ivarValues(uri: string, receiver: Node): { uri: string; value: Node }[] {
    this.#fields();
    const { isSame } = this.#variable(uri, receiver);
    return (this.#stored.get(receiver.text) ?? []).flatMap((w) =>
      w.value && isSame(w.uri, w.name) ? [{ uri: w.uri, value: w.value }] : []
    );
  }

  #owners = new WeakMap<Node, string>();

  /** What `self` is where the variable, a node of the index, is: the class and
   * a side of `SIDES`. `?` where the side is not known. All of a class's code
   * shares its `@@x`. */
  #ownerOf(variable: Node): string {
    let owner = this.#owners.get(variable);
    if (owner === undefined) {
      const side = variable.type === "class_variable" ? "instance" : sideAt(
        variable,
      );
      owner = this.enclosingNamespace(variable) + (
        variable.type === "class_variable"
          ? "@@"
          : side === "skip"
          ? "?"
          : side === "instance"
          ? "#"
          : enclosingMethod(variable)
          ? "."
          : "::"
      );
      this.#owners.set(variable, owner);
    }
    return owner;
  }

  /** Whether the code `variable` is in can be one of `shared`. */
  #isIn(shared: ReadonlySet<string>, variable: Node): boolean {
    const at = this.#ownerOf(variable);
    return at.endsWith("?")
      ? SIDES.some((side) => shared.has(at.slice(0, -1) + side))
      : shared.has(at);
  }

  /** For each object there can be, the code that runs with it as `self`. */
  #selves: Set<string>[] = [];
  #shared = new Map<string, Set<string>>();
  #selvesGeneration = -1;

  /** The places whose `@x` can be the `@x` at `owner`: a method shares it with
   * the methods of the superclass, the subclasses and the modules mixed in to
   * either. An instance and its class are two objects, and so are a class and
   * its subclass. */
  #sharing(owner: string): Set<string> {
    if (this.#selvesGeneration !== this.#ws.generation) {
      this.#selvesGeneration = this.#ws.generation;
      this.#shared.clear();
      this.#selves = [];
      this.#ensureMethodIndex();
      const memo = new Map<string, string[]>();
      for (const [ns, def] of this.namespaceIndex()) {
        const chain = this.#classChain(ns);
        const itself = this.#singletonAncestors(ns).map((a) =>
          a.ns + (a.singleton ? "." : "#")
        );
        // `module_function :go` copies `go` to the module.
        if (
          def.kind === "module" &&
          this.#methodsByContainer.get(ns)?.some((m, _, all) =>
            m.singleton &&
            all.some((o) => !o.singleton && o.range === m.range)
          )
        ) itself.push(`${ns}#`);
        this.#selves.push(
          new Set(this.#ancestors(ns, memo, new Set()).map((a) => `${a}#`)),
          new Set([...itself, `${ns}::`]),
          new Set(chain.map((a) => `${a}@@`)),
        );
      }
    }
    let shared = this.#shared.get(owner);
    if (!shared) {
      const ns = owner.replace(/(#|\.|::|@@|\?)$/, "");
      const at = owner.endsWith("?") ? SIDES.map((side) => ns + side) : [owner];
      shared = new Set(at);
      for (const self of this.#selves) {
        if (at.some((a) => self.has(a))) {
          for (const a of self) shared.add(a);
        }
      }
      this.#shared.set(owner, shared);
    }
    return shared;
  }

  /** The class of the variable, from the writes that `isSame` says are to it.
   * `owner` tells it from others of the name, and `shared` is the code that has
   * it, where methods of others can write it (`#written`). */
  #agreeIvar(
    uri: string,
    receiver: Node,
    owner: string,
    isSame: (uri: string, variable: Node) => boolean,
    shared: ReadonlySet<string> | null,
  ): TypeGuess | null {
    const name = receiver.text;
    this.#fields();
    const tagOf = (site: FieldWrite) => {
      const tag = this.#ws.typeTag(site.uri, site.assignment.startPosition.row);
      const isList = site.assignment.childForFieldName("left")?.type ===
        "left_assignment_list";
      return isList && !tag?.name ? null : tag;
    };
    const assigned = (this.#stored.get(name) ?? []).filter((site) =>
      isSame(site.uri, site.name)
    );
    const nearest = assigned.findLast((site) =>
      site.uri === uri && site.assignment.startIndex < receiver.startIndex
    );
    const tag = nearest && tagOf(nearest);
    if (tag) {
      return !tag.name || tag.name === name
        ? this.#yardGuess(tag.type, this.enclosingNamespace(nearest.name))
        : { class: "", source: "yard" };
    }
    const key = `stored:${owner}:${name}`;
    const guess = this.#agreed(key, () => {
      const sent = shared ? this.#sentIn(name.slice(1), shared) : null;
      return {
        values: [...assigned, ...sent?.writes ?? []].filter((site) => {
          const own = tagOf(site);
          return !own || (own.name && own.name !== name);
        }).map((site) => () => this.#typeFieldWrite(key, site)),
        added: [
          ...(this.#additions.variables.get(name) ?? [])
            .filter(({ at, added }) => isSame(added[0]?.uri ?? "", at))
            .flatMap(({ added }) => added),
          ...sent?.added ?? [],
        ],
      };
    });
    return guess && held(guess, "ivar");
  }

  /** What `attr_reader :hp` on an instance of `cls` returns: what `@hp` holds,
   * when `def` was made by one. */
  #typeReader(def: Def, cls: string): TypeGuess | null {
    const name = def.name ?? "";
    if (def.singleton || name.endsWith("=") || !this.#isAttr(def)) return null;
    const shared = this.#sharing(`${cls}#`);
    // The first write stands in for a place where `@hp` is read.
    this.#fields();
    const at = this.#stored.get(`@${name}`)?.find((w) =>
      this.#isIn(shared, w.name)
    );
    return at
      ? notNil(
        this.#agreeIvar(
          at.uri,
          at.name,
          `in ${cls}#`,
          (_, on) => this.#isIn(shared, on),
          shared,
        ),
      )
      : null;
  }

  /** What is put in `@name` through its `attr_accessor`: `player.name = 1`,
   * `self.name = 1` and `player.names << 1`. `shared` is the code that has the
   * variable. Where `player` does not type it can be one of these objects, so
   * that counts when its value has a class. */
  #sentIn(
    name: string,
    shared: ReadonlySet<string>,
  ): { writes: FieldWrite[]; added: Addition[] } {
    const out = { writes: [] as FieldWrite[], added: [] as Addition[] };
    const has = (method: string) =>
      (this.#ws.defs.get(method) ?? []).some((d) =>
        d.kind === "method" && this.#isAttr(d) &&
        shared.has((d.container ?? "") + (d.singleton ? "." : "#"))
      );
    const writes = has(`${name}=`);
    const reads = has(name);
    if (!writes && !reads) return out;
    for (const { on, write, to } of this.#sent.get(name) ?? []) {
      if (!(write ? writes : reads)) continue;
      const uri = write?.uri ?? to!.added[0]?.uri;
      // `names << 1` in the class itself.
      const recv = on.type === "call" && to
        ? on.childForFieldName("receiver")
        : write
        ? on
        : null;
      if (!uri) continue;
      const method = write ? `${name}=` : name;
      const reaches = this.#reaches(uri, recv, on, method, shared);
      if (reaches === false) continue;
      if (write) {
        if (reaches || this.#typeWrite(write)) out.writes.push(write);
      } else {
        out.added.push(
          ...to!.added.filter(({ value }) =>
            reaches || (value && this.#typeValue(uri, value))
          ),
        );
      }
    }
    return out;
  }

  /** Whether `recv.method` runs an `attr_accessor`'s method on one of the
   * objects that run the code `shared`. `recv` is null for a bare name, at
   * `node`. Null when that is not known. */
  #reaches(
    uri: string,
    recv: Node | null,
    node: Node,
    method: string,
    shared: ReadonlySet<string>,
  ): boolean | null {
    let on: { cls: string; singleton: boolean } | null;
    if (!recv || unwrapParens(recv)?.type === "self") {
      if (!recv && this.isLocal(uri, node)) return false;
      const side = sideAt(node);
      if (side === "skip") return false;
      on = {
        cls: this.enclosingNamespace(node),
        singleton: side === "singleton",
      };
    } else on = this.receiverClass(uri, recv);
    if (!on) {
      // `args.outputs`, or an entity nothing is assigned to, is not one.
      const path = recv && this.#enginePath(uri, recv);
      const at = path?.lastIndexOf(".") ?? 0;
      return !path ||
          this.#fields().get(path.slice(0, at))?.get(path.slice(at + 1))
            ?.writes.length
        ? null
        : false;
    }
    const def = this.nearestMethod(on.cls, method, on.singleton);
    return !!def && this.#isAttr(def) &&
      shared.has(on.cls + (on.singleton ? "." : "#"));
  }

  /** Made by `attr_accessor` and the like, not by a `def`. */
  #isAttr(def: Def): boolean {
    let node = this.#ws.fileTree(def.uri)?.rootNode.descendantForPosition({
      row: def.range.start.line,
      column: def.range.start.character,
    }) ?? null;
    while (
      node && node.type !== "argument_list" && !node.type.endsWith("method")
    ) node = node.parent;
    return node?.type === "argument_list";
  }

  /** Class of a `*.new` call. `"untyped"` means the call is a constructor
   * (`Const.new` or `self.new`) that must not fall through to `@return`.
   * null means this node is not that form. */
  #newClass(node: Node): string | "untyped" | null {
    const call = unwrapParens(node);
    if (call?.type !== "call") return null;
    if (call.childForFieldName("method")?.text !== "new") return null;
    const recv = unwrapParens(call.childForFieldName("receiver"));
    if (!recv) return null;
    if (recv.type === "self") {
      if (selfKind(recv) !== "singleton") return "untyped";
      return this.enclosingNamespace(recv) || "untyped";
    }
    if (recv.type !== "constant" && recv.type !== "scope_resolution") {
      return null;
    }
    // `A::(B)::C` is a call in the path. Stripping the parentheses would
    // invent the constant `A::B::C`.
    const path = constantPath(recv);
    if (!path) return "untyped";
    const target = this.constantTarget(recv);
    if (!target || "writes" in target) return "untyped";
    return target.defined
      ? target.name
      : coreConstructor(target.name) ?? "untyped";
  }

  // `@return` types this call. A receiver already typed by `@return` is a
  // second hop and contributes nothing. A constant receiver reads the
  // singleton method of that class. An untyped call does not fall through to
  // "the method name is unique".
  #typeReturn(uri: string, receiver: Node): TypeGuess | null {
    const nameNode = receiver.childForFieldName("method");
    if (!nameNode) return null;
    // `Factory.new` is an instance of Factory, including when nothing is
    // assigned. A custom `@return` on `new` is not consulted. `Array.new`
    // and class-side `self.new` are the same rule. Instance `self.new` stops.
    if (nameNode.text === "new") {
      const built = this.#newClass(receiver);
      if (built === "untyped") return null;
      if (built) return { class: built, source: "new" };
    }
    let recv = receiver.childForFieldName("receiver");
    while (recv?.type === "parenthesized_statements") recv = recv.namedChild(0);
    const recvType = recv ? this.receiverType(uri, recv) : null;
    // A constant is the class, unless it holds a value.
    const singletonRecv = !recvType &&
      (recv?.type === "constant" || recv?.type === "scope_resolution");
    if (recvType?.source === "return") return null;
    if (recv?.type === "call" && !recvType) return null;
    if (recvType && !recvType.class) return null;

    let arms = recvType?.classes ?? (recvType?.class ? [recvType.class] : null);
    if (singletonRecv && recv) {
      const constant = this.constantTarget(recv);
      if (constant && "writes" in constant) return null;
      arms = constant?.defined ? [constant.name] : null;
    }

    let target: Def | null = null;
    if (arms) {
      const found: Def[] = [];
      for (const cls of arms) {
        if (!cls || CORE_CLASSES.has(cls)) continue;
        const hit = this.nearestMethod(cls, nameNode.text, singletonRecv);
        if (hit) found.push(hit);
      }
      if (new Set(found).size === 1) target = found[0]!;
    } else {
      const candidates = (this.#ws.defs.get(nameNode.text) ?? []).filter((d) =>
        d.kind === "method" && (singletonRecv ? !!d.singleton : !d.singleton)
      );
      if (new Set(candidates.map((c) => c.container ?? "")).size === 1) {
        target = candidates[candidates.length - 1] ?? null;
      }
    }
    if (!target) return null;
    return this.#guessReturn(target) ??
      // Not for a name that is only unique: what it is called on is not known.
      (recvType?.class && arms?.length === 1
        ? this.#typeReader(target, recvType.class)
        : null);
  }

  #classChain(qualified: string): string[] {
    const chain: string[] = [];
    const seen = new Set<string>();
    let ns = qualified;
    while (ns && !seen.has(ns)) {
      seen.add(ns);
      chain.push(ns);
      ns = this.#superclassOf(ns);
    }
    return chain;
  }

  /** The qualified name of `ns`'s direct superclass, resolved from `ns`'s own
   * enclosing namespace, or "" when it has none / can't be resolved. */
  #superclassOf(ns: string): string {
    const cls = this.namespaceIndex().get(ns);
    if (!cls?.superclass) return "";
    // Ruby reads the superclass outside the class body, in the cref where it
    // was written: `class Game::Enemy < Player` is at top level, and
    // `module A::B; class C < X` searches `A::B`, not `A`.
    return this.#lookupConst(
      cls.superclass,
      cls.superclassCref ?? nestedScopes(cls.container ?? ""),
      null,
    ) ?? "";
  }

  #ensureMethodIndex(): void {
    if (this.#methodsGeneration === this.#ws.generation) return;
    this.#methodsByContainer = new Map();
    this.#removals = new Map();
    for (const [name, locs] of this.#ws.defs) {
      for (const loc of locs) {
        if (loc.removed) {
          const ns = loc.container ? `${loc.container}::${name}` : name;
          const list = this.#removals.get(ns) ?? [];
          list.push(...loc.removed.map((r) => ({ ...r, uri: loc.uri })));
          this.#removals.set(ns, list);
        }
        if (loc.kind !== "method" || !loc.container) continue;
        const list = this.#methodsByContainer.get(loc.container) ?? [];
        list.push(loc);
        this.#methodsByContainer.set(loc.container, list);
      }
    }
    this.#methodsGeneration = this.#ws.generation;
  }
}
