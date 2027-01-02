// Which writes of a local can have set the value a read of it sees: reaching
// definitions, over the syntax of one scope. Knows nothing of types.
import {
  compoundOperator,
  isBlockNode,
  parametersOf,
  paramIdents,
  writtenLocals,
} from "./resolve.ts";
import type { Node } from "./ruby.ts";

/** What a read sees. `entry` when the variable can still be as the scope began:
 * the argument of a parameter, else unset. */
export type Reach = { writes: readonly Node[]; entry: boolean };

/** One local of a scope. */
export type LocalFlow = {
  /** Every write of it, in source order. */
  writes: readonly Node[];
  /** What each identifier of its name sees, by where it starts. */
  reads: ReadonlyMap<number, Reach>;
  /** What each write finds: the `x` of `x += 1`. */
  before: ReadonlyMap<Node, Reach>;
};

/** The parts of a scope that decide the order its locals are written in. */
type Step =
  | { kind: "seq"; steps: Step[] }
  | { kind: "read"; name: string; at: number }
  | { kind: "write"; name: string; node: Node }
  | { kind: "branch"; arms: Step[] }
  /** `once`: the body runs before the condition (`begin … end while x`). */
  | { kind: "loop"; condition: Step; body: Step; once: boolean }
  /** `late`: a lambda, called who knows when. */
  | {
    kind: "block";
    at: number;
    binds: Set<string>;
    body: Step;
    late: boolean;
  }
  | {
    kind: "try";
    body: Step;
    rescues: Step[];
    otherwise: Step;
    ensure: Step | null;
    retries: boolean;
  }
  /** `leaves`: to the end of the loop or block, not out of the method. */
  | { kind: "exit"; leaves: boolean };

const NOTHING: Step = { kind: "seq", steps: [] };
const MAYBE = new Set(["&&", "||", "and", "or"]);
const OPENS_SCOPE = new Set(["method", "singleton_method", "class", "module"]);
const EXITS = new Set(["return", "break", "next", "redo", "retry"]);
/** In an ERROR node, what follows one of these may not run. */
const CONDITIONAL = new Set(
  "if unless elsif else case when while until for do { rescue ->".split(" "),
);

const field = (n: Node, name: string): Step => {
  const child = n.childForFieldName(name);
  return child ? stepOf(child) : NOTHING;
};

const named = (n: Node): Node[] => n.namedChildren.filter((c) => !!c) as Node[];

const seq = (steps: Step[]): Step => {
  const some = steps.filter((s) => s !== NOTHING);
  return some.length === 0
    ? NOTHING
    : some.length === 1
    ? some[0]!
    : { kind: "seq", steps: some };
};

const maybe = (step: Step): Step =>
  step === NOTHING ? step : { kind: "branch", arms: [step, NOTHING] };

const writesOf = (n: Node): Step[] =>
  writtenLocals(n).map((id) => ({ kind: "write", name: id.text, node: n }));

/** The statements of a body, with its `rescue`, `else` and `ensure`. */
const bodyOf = (n: Node): Step => {
  const children = named(n);
  const first = children.findIndex((c) =>
    c.type === "rescue" || c.type === "ensure"
  );
  if (first < 0) return seq(children.map(stepOf));
  const parts = (type: string) => children.filter((c) => c.type === type);
  const ensure = parts("ensure")[0];
  return {
    kind: "try",
    body: seq(children.slice(0, first).map(stepOf)),
    rescues: parts("rescue").map((r) => seq([...writesIn(r), ...inside(r)])),
    otherwise: seq(
      children.slice(first).filter((c) => c.type === "else").map(stepOf),
    ),
    ensure: ensure ? seq(named(ensure).map(stepOf)) : null,
    retries: parts("rescue").some((r) =>
      r.descendantsOfType("retry").length > 0
    ),
  };
};

/** `rescue => err` writes `err` before its body runs. */
const writesIn = (rescue: Node): Step[] => {
  const variable = rescue.childForFieldName("variable");
  return variable ? writesOf(variable) : [];
};
const inside = (rescue: Node): Step[] =>
  named(rescue).filter((c) => c.type !== "exception_variable").map(stepOf);

const blockOf = (n: Node, late: boolean): Step => {
  const binds = new Set<string>();
  const bind = (on: Node) => {
    const params = parametersOf(on);
    if (params) { for (const id of paramIdents(params)) binds.add(id.text); }
  };
  bind(n);
  // `->(x) { }`: the block is in the lambda.
  const body = n.type === "lambda" ? n.childForFieldName("body") ?? n : n;
  if (body !== n) bind(body);
  return {
    kind: "block",
    at: n.startIndex,
    binds,
    body: seq(named(body).map(stepOf)),
    late,
  };
};

/** `proc { }`, `lambda { }`, `Proc.new { }` and `define_method(:x) { }` keep
 * the block for later. */
const keepsBlock = (call: Node, name: string): boolean => {
  const recv = call.childForFieldName("receiver")?.text;
  return recv === undefined
    ? name === "proc" || name === "lambda" || name === "define_method"
    : recv === "Proc" && name === "new";
};

const stepOf = (n: Node): Step => {
  if (OPENS_SCOPE.has(n.type)) return NOTHING;
  if (isBlockNode(n) || n.type === "lambda") {
    return blockOf(n, n.type === "lambda");
  }
  if (EXITS.has(n.type)) {
    return seq([...named(n).map(stepOf), {
      kind: "exit",
      leaves: n.type === "break" || n.type === "next",
    }]);
  }
  switch (n.type) {
    case "identifier": {
      const read: Step = { kind: "read", name: n.text, at: n.startIndex };
      return n.text === "raise"
        ? seq([read, { kind: "exit", leaves: false }])
        : read;
    }
    case "assignment":
      return seq([field(n, "right"), field(n, "left"), ...writesOf(n)]);
    case "operator_assignment": {
      const value = field(n, "right");
      return seq([
        field(n, "left"),
        // `x ||= y` may not read `y`.
        compoundOperator(n) ? value : maybe(value),
        ...writesOf(n),
      ]);
    }
    case "if":
    case "unless":
    case "elsif":
    case "conditional":
      return seq([field(n, "condition"), {
        kind: "branch",
        arms: [field(n, "consequence"), field(n, "alternative")],
      }]);
    case "if_modifier":
    case "unless_modifier":
      return seq([field(n, "condition"), maybe(field(n, "body"))]);
    case "while":
    case "until":
    case "while_modifier":
    case "until_modifier":
      return {
        kind: "loop",
        condition: field(n, "condition"),
        body: field(n, "body"),
        once: n.childForFieldName("body")?.type === "begin",
      };
    case "for":
      return seq([field(n, "value"), {
        kind: "loop",
        condition: NOTHING,
        body: seq([...writesOf(n), field(n, "body")]),
        once: false,
      }]);
    case "case":
    case "case_match": {
      const value = n.childForFieldName("value");
      const arms = named(n).filter((c) =>
        c.id !== value?.id && c.type !== "comment"
      );
      return seq([value ? stepOf(value) : NOTHING, {
        kind: "branch",
        arms: [
          ...arms.map(stepOf),
          ...(arms.some((c) => c.type === "else") ? [] : [NOTHING]),
        ],
      }]);
    }
    case "binary":
      return MAYBE.has(n.childForFieldName("operator")?.type ?? "")
        ? seq([field(n, "left"), maybe(field(n, "right"))])
        : seq([field(n, "left"), field(n, "right")]);
    case "rescue_modifier":
      return {
        kind: "try",
        body: field(n, "body"),
        rescues: [field(n, "handler")],
        otherwise: NOTHING,
        ensure: null,
        retries: false,
      };
    case "call":
    case "element_reference": {
      // A loop, not a call per link: a chain is as long as the text makes it.
      const links: Step[] = [];
      let on: Node | null = n;
      for (;;) {
        if (on?.type === "call") {
          const name = on.childForFieldName("method")?.text ?? "";
          const block = on.childForFieldName("block");
          const recv: Node | null = on.childForFieldName("receiver");
          if (name === "raise" && !recv) {
            links.push({ kind: "exit", leaves: false });
          }
          if (block) links.push(blockOf(block, keepsBlock(on, name)));
          links.push(field(on, "arguments"));
          on = recv;
        } else if (on?.type === "element_reference") {
          const [list, ...at] = named(on);
          links.push(seq(at.map(stepOf)));
          on = list ?? null;
        } else break;
      }
      if (on) links.push(stepOf(on));
      return seq(links.reverse());
    }
    case "ERROR": {
      const steps: Step[] = [];
      let sure = true;
      for (const child of n.children) {
        if (!child) continue;
        if (!child.isNamed) sure &&= !CONDITIONAL.has(child.type);
        else steps.push(sure ? stepOf(child) : maybe(stepOf(child)));
      }
      return seq(steps);
    }
    default:
      return n.namedChildCount > 0 ? bodyOf(n) : NOTHING;
  }
};

/** `dead`: after a `return`. Only other dead code sees it. */
type State = Reach & { dead: boolean };

/** More writes than this at once: taken to be any of them. */
const MAX_REACHING = 40;

/** One pass over the steps for one name. A loop is walked once, its start
 * taken to see every write in it. */
class Walk implements LocalFlow {
  writes: Node[];
  reads = new Map<number, State>();
  before = new Map<Node, State>();
  /** What `break` and `next` leave each open loop with. */
  #left: State[][] = [];
  /** Writes in lambdas so far: they can run after any later write. */
  #late: Node[] = [];
  /** A write or parameter is above. A block's own locals do not outlive it. */
  #declared: boolean;

  constructor(readonly name: string, scope: Step, isParam: boolean) {
    this.writes = this.#writesIn(scope);
    this.#declared = isParam;
    this.#walk(scope, { writes: [], entry: true, dead: false });
  }

  #writesIn(...steps: Step[]): Node[] {
    const out: Node[] = [];
    const visit = (s: Step) => {
      switch (s.kind) {
        case "write":
          if (s.name === this.name) out.push(s.node);
          break;
        case "seq":
          s.steps.forEach(visit);
          break;
        case "branch":
          s.arms.forEach(visit);
          break;
        case "loop":
          visit(s.condition);
          visit(s.body);
          break;
        case "block":
          if (!s.binds.has(this.name)) visit(s.body);
          break;
        case "try":
          [s.body, ...s.rescues, s.otherwise].forEach(visit);
          if (s.ensure) visit(s.ensure);
      }
    };
    steps.forEach(visit);
    return out.sort((a, b) => a.startIndex - b.startIndex);
  }

  #join(a: State, b: State): State {
    if (a === b || (b.dead && !a.dead)) return a;
    if (a.dead && !b.dead) return b;
    const entry = a.entry || b.entry;
    const more = b.writes.filter((w) => !a.writes.includes(w));
    if (more.length === 0) return entry === a.entry ? a : { ...a, entry };
    const writes = a.writes.length + more.length > MAX_REACHING
      ? this.writes
      : [...a.writes, ...more].sort((x, y) => x.startIndex - y.startIndex);
    return { writes, entry, dead: a.dead };
  }

  #plus(a: State, writes: readonly Node[]): State {
    return writes.length === 0
      ? a
      : this.#join(a, { writes, entry: false, dead: a.dead });
  }

  /** `body` in a loop: what it ends with, and each `break` and `next`. */
  #inLoop(body: () => State): { end: State; left: State[] } {
    const left: State[] = [];
    this.#left.push(left);
    const end = body();
    this.#left.pop();
    return { end, left };
  }

  #walk(step: Step, state: State): State {
    switch (step.kind) {
      case "seq":
        for (const s of step.steps) state = this.#walk(s, state);
        return state;
      case "read": {
        if (step.name !== this.name) return state;
        const known = this.reads.get(step.at);
        this.reads.set(step.at, known ? this.#join(known, state) : state);
        return state;
      }
      case "write": {
        if (step.name !== this.name) return state;
        const known = this.before.get(step.node);
        this.before.set(step.node, known ? this.#join(known, state) : state);
        this.#declared = true;
        return this.#plus(
          { writes: [step.node], entry: false, dead: state.dead },
          this.#late,
        );
      }
      case "branch":
        return step.arms.map((arm) => this.#walk(arm, state))
          .reduce((a, b) => this.#join(a, b));
      case "exit":
        if (step.leaves) this.#left.at(-1)?.push(state);
        return { ...state, dead: true };
      case "loop": {
        const head = this.#plus(state, this.#writesIn(step));
        let tested = head;
        const { end, left } = this.#inLoop(() => {
          if (!step.once) tested = this.#walk(step.condition, head);
          const end = this.#walk(step.body, tested);
          return step.once ? this.#walk(step.condition, end) : end;
        });
        // A loop that never runs leaves what was there.
        const skipped = step.once
          ? end
          : this.#writesIn(step.condition).length > 0
          ? tested
          : this.#join(state, end);
        return left.reduce((a, b) => this.#join(a, b), skipped);
      }
      case "block": {
        if (step.binds.has(this.name)) return state;
        const own = this.#writesIn(step.body);
        if (!this.#declared) {
          this.#inLoop(() => this.#walk(step.body, state));
          this.#declared = false;
          return state;
        }
        if (step.late) {
          const later = this.writes.filter((w) => w.startIndex > step.at);
          const seen = this.#plus(this.#plus(state, own), later);
          this.#inLoop(() => this.#walk(step.body, seen));
          this.#late.push(...own);
          return this.#plus(state, own);
        }
        const head = this.#plus(state, own);
        const { end, left } = this.#inLoop(() => this.#walk(step.body, head));
        return [end, ...left].reduce((a, b) => this.#join(a, b), state);
      }
      case "try": {
        const parts = [step.body, step.otherwise, ...step.rescues];
        if (step.retries) state = this.#plus(state, this.#writesIn(...parts));
        // Any statement of the body can be the one that raises.
        const raised = this.#plus(state, this.#writesIn(step.body));
        const ends = [
          this.#walk(step.otherwise, this.#walk(step.body, state)),
          ...step.rescues.map((r) => this.#walk(r, raised)),
        ];
        const end = ends.reduce((a, b) => this.#join(a, b));
        if (!step.ensure) return end;
        this.#walk(step.ensure, this.#plus(state, this.#writesIn(...parts)));
        return this.#walk(step.ensure, end);
      }
    }
  }
}

/** The locals of one scope: a method, a class or program body, or a block for
 * the names it binds. */
export class ScopeFlow {
  #steps: Step;
  #locals = new Map<string, LocalFlow>();

  constructor(scope: Node) {
    this.#steps = bodyOf(scope);
  }

  /** `isParam`: the scope binds `name` itself. */
  local(name: string, isParam: boolean): LocalFlow {
    let flow = this.#locals.get(name);
    if (!flow) {
      flow = new Walk(name, this.#steps, isParam);
      this.#locals.set(name, flow);
    }
    return flow;
  }
}
