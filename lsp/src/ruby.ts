import { Language, Parser, type Tree } from "npm:web-tree-sitter@0.25.3";

export type { Node, Tree } from "npm:web-tree-sitter@0.25.3";

import { parseWith } from "./grammar-gaps.ts";
import {
  type BudgetParse,
  collapsed,
  type Dangling,
  errorWeight,
  type Fix,
  lostHeader,
  parenthesizeEndless,
  type Repair,
  repairSegment,
  segmentsOf,
} from "./repair.ts";

export type { Repair } from "./repair.ts";

// A token that ends its line, then the first word of the next code line.
const DANGLING =
  /(?<![.:&])(&\.|\.|::)[ \t]*(?:#[^\n]*)?(?=\r?\n|$)(?:\s|#[^\n]*)*([^\s]\w*)?/g;

// After a dangling dot these words split a block. Taken as the method name
// they leave no ERROR node (`k.else` is a call), so the repair is kept when
// it is no worse. None of them is a method anyone calls.
const SPLIT_WORDS = new Set(["else", "elsif", "ensure", "rescue", "when"]);

// Other reserved words. `foo.\n  class` and `range.\n  end` are valid chains,
// so the repair is kept only when it removes an error.
const RESERVED = new Set([
  "alias",
  "and",
  "begin",
  "break",
  "case",
  "class",
  "def",
  "do",
  "end",
  "false",
  "for",
  "if",
  "in",
  "module",
  "next",
  "nil",
  "not",
  "or",
  "redo",
  "retry",
  "return",
  "self",
  "super",
  "then",
  "true",
  "undef",
  "unless",
  "until",
  "while",
  "yield",
]);

// `k.` or `def self.` above a method: the `def` becomes the method name.
const HEADER_WORDS = new Set(["class", "def", "module"]);
// A line that is only `def`: the next line's `def` becomes its name.
const BARE_DEF = /^[ \t]*def[ \t]*\r?$/m;

type Dot = Dangling & { at: number; header: boolean };

/** True when the file ends inside a heredoc whose terminator never comes.
 * That is no ERROR: everything below the `<<~ID` is its body. */
const endsInOpenHeredoc = (tree: Tree): boolean => {
  let node = tree.rootNode;
  for (;;) {
    if (node.type === "heredoc_body") {
      const end = node.lastChild;
      return end?.type !== "heredoc_end" || end.endIndex === end.startIndex;
    }
    const last = node.lastChild;
    if (!last) return node.type === "heredoc_beginning";
    node = last;
  }
};

/** Dangling dots tried one at a time in a file whose structure is whole.
 * Each try is a parse of the file. */
const MAX_ALONE = 3;
/** Segment repairs remembered between parses, in characters of key. */
const MAX_REMEMBERED = 4_000_000;

// `Parser.init` swaps the WASM module under every parser and tree made before
// it, so it runs once per process however many `Ruby`s there are.
let loaded: Promise<Language> | undefined;
let memory: WebAssembly.Memory | undefined;
let stackPointer: WebAssembly.Global | undefined;

/** Loads both wasm blobs from ../vendor as BYTES (deno compile --include
 * compatibility — never Language.load(path)). */
const load = async (): Promise<Language> => {
  const wasm = (name: string) =>
    Deno.readFile(new URL(`../vendor/${name}`, import.meta.url));
  const binary = await wasm("tree-sitter.wasm");
  await Parser.init({
    // Instantiating here is the one place the module's memory and C stack
    // pointer can be read: the heap is measured, and the stack is put back
    // after a parse that throws.
    instantiateWasm: (
      imports: WebAssembly.Imports,
      receive: (
        instance: WebAssembly.Instance,
        module: WebAssembly.Module,
      ) => unknown,
    ) => {
      const env = imports.env as Record<string, unknown> | undefined;
      if (env?.memory instanceof WebAssembly.Memory) memory = env.memory;
      if (env?.__stack_pointer instanceof WebAssembly.Global) {
        stackPointer = env.__stack_pointer;
      }
      return WebAssembly.instantiate(binary, imports).then((
        { instance, module },
      ) => receive(instance, module));
    },
  });
  return await Language.load(await wasm("tree-sitter-ruby.wasm"));
};

/** What `Ruby` needs from a tree-sitter parser. */
export type RubyParser = Pick<Parser, "parse" | "reset" | "delete">;

export class Ruby {
  #parser: RubyParser;
  #newParser: () => RubyParser;
  #repairs = new WeakMap<Tree, Repair[]>();
  /** What `repairSegment` answered for a segment's text: null when it needs
   * no repair. Typing in one method leaves every other segment as it was. */
  #fixes = new Map<string, Fix | null>();
  #fixesSize = 0;
  /** Header lines `segmentsOf` has checked. */
  #headers = new Map<string, boolean | Fix>();

  private constructor(newParser: () => RubyParser) {
    this.#newParser = newParser;
    this.#parser = newParser();
  }

  static async init(
    wrap: (parser: RubyParser) => RubyParser = (parser) => parser,
  ): Promise<Ruby> {
    const language = await (loaded ??= load());
    return new Ruby(() => {
      const parser = new Parser();
      parser.setLanguage(language);
      return wrap(parser);
    });
  }

  /** WASM heap size in bytes. Trees live there until `tree.delete()`; the
   * heap grows and never shrinks, so this is the high-water mark. */
  static heapBytes(): number {
    return memory?.buffer.byteLength ?? 0;
  }

  /** The caller owns the tree and must `delete()` it: it lives on the WASM
   * heap, which the garbage collector does not see. */
  parse(text: string): Tree {
    let tree: Tree | null;
    const stack = stackPointer?.value;
    try {
      tree = parseWith(this.#parser, text);
    } catch (error) {
      // A heredoc end longer than the scanner accepts throws, and the wasm
      // parser then rejects every later parse until reset. The throw also
      // skips the C frames that would pop the 78 KB wasm stack: left alone,
      // the 75th such parse overruns it and no parser works again.
      if (stackPointer && stack !== undefined) stackPointer.value = stack;
      this.#revive();
      throw error;
    }
    if (!tree) {
      this.#revive();
      throw new Error("the Ruby parser returned no tree");
    }
    return tree;
  }

  /** After a failed parse: reset, and if the parser still cannot parse one
   * word, replace it. A later parse must not fail because this one did. */
  #revive(): void {
    const works = (): boolean => {
      try {
        const probe = this.#parser.parse("x");
        probe?.delete();
        return probe !== null;
      } catch {
        return false;
      }
    };
    try {
      this.#parser.reset();
      if (works()) return;
    } catch {
      // replaced below
    }
    try {
      this.#parser.delete();
    } catch {
      // already gone
    }
    try {
      this.#parser = this.#newParser();
    } catch (error) {
      console.error("drenv-lsp: could not recreate the Ruby parser:", error);
    }
  }

  /** Tree for the index and the handlers. Half-typed code (`k.` before `end`,
   * an open `(`, an `if` with no `end` yet) makes tree-sitter turn every
   * enclosing `class` / `module` into ERROR. When the plain tree has such an
   * error (`collapsed`), the file is cut into segments by indentation
   * (`segmentsOf`), each is repaired by itself (`repairSegment`) and the
   * patched text is parsed. That tree is used only when it has fewer errors
   * than the plain one. Text is blanked with spaces or added at the end of a
   * line, so every row and column of real text is the same in both. `repairs`
   * lists the changes.
   *
   * Any other text is parsed once and kept, errors and all, except a
   * line-ending dot (and the grammar's own gap, `#endless`): it is blanked when that removes an error, and before
   * `else` / `when` / `rescue` and the like (`k.else` is a call) when the
   * result is no worse. */
  parseRepaired(text: string): Tree {
    let plain = this.parse(text);
    try {
      let weight = errorWeight(plain);
      if (weight > 0) {
        const whole = this.#endless(text, weight);
        if (whole) {
          plain.delete();
          ({ text, tree: plain, weight } = whole);
        }
      }
      const open = endsInOpenHeredoc(plain);
      const dangling = this.#dangling(text, plain);
      // A tree with no error can still have taken the `def` below as the
      // method name of `k.` or of a bare `def`.
      if (
        weight > 0 || open || dangling.some((d) => d.header) ||
        BARE_DEF.test(text)
      ) {
        const repaired = this.#repairSegments(
          text,
          plain,
          weight,
          open,
          dangling,
        );
        if (repaired) return repaired;
      }
      return this.#repairDots(
        text,
        plain,
        weight,
        weight === 0 ? dangling.filter((d) => d.tie) : dangling,
      );
    } catch (error) {
      // The text did parse: its own tree, unrepaired, is worth more than none.
      console.error("drenv-lsp: could not repair a file:", error);
      return plain;
    }
  }

  /** The text with the bodies of its endless methods parenthesized, when
   * that parses with fewer errors. Not a repair: the code is valid. */
  #endless(
    text: string,
    weight: number,
  ): { text: string; tree: Tree; weight: number } | null {
    let budget = 2 * text.length + 20_000;
    const written = parenthesizeEndless(text, (piece) => {
      if (piece.length > budget) return null;
      budget -= piece.length;
      return this.parse(piece);
    });
    if (written === null) return null;
    const tree = this.parse(written);
    const left = errorWeight(tree);
    if (left < weight) return { text: written, tree, weight: left };
    tree.delete();
    return null;
  }

  /** Line-ending `.` / `&.` / `::` that the next code word cannot continue. */
  #dangling(text: string, plain: Tree): Dot[] {
    const out: Dot[] = [];
    let line = 0;
    let lineStart = 0;
    for (const match of text.matchAll(DANGLING)) {
      const token = match[1];
      const next = match[2];
      // `foo.\n  bar` is a chain, and `foo.\n  (1)` is `foo.call(1)`.
      const tie = next !== undefined && SPLIT_WORDS.has(next);
      if (
        next !== undefined && !tie && !RESERVED.has(next) &&
        /^[\p{L}_(]/u.test(next)
      ) continue;
      // A dot in a comment, string or heredoc is not a token.
      const at = match.index;
      if (
        plain.rootNode.descendantForIndex(at, at + token.length)?.type !== token
      ) {
        continue;
      }
      for (
        let nl = text.indexOf("\n", lineStart);
        nl !== -1 && nl < at;
        nl = text.indexOf("\n", nl + 1)
      ) {
        line++;
        lineStart = nl + 1;
      }
      const header = next !== undefined && HEADER_WORDS.has(next);
      out.push({ at, line, character: at - lineStart, token, tie, header });
    }
    return out;
  }

  /** `plain` has no error that reaches past its line. Each dot is blanked
   * when the tree gets better, or no worse before `else` and the like: all
   * together, then one at a time. Takes over `plain`. */
  #repairDots(
    text: string,
    plain: Tree,
    weight: number,
    dots: Dot[],
  ): Tree {
    if (dots.length === 0) return plain;
    let tree = plain;
    let current = text;
    let kept: typeof dots = [];
    const attempt = (group: typeof dots): boolean => {
      let candidate = current;
      for (const { at, token } of group) {
        candidate = candidate.slice(0, at) + " ".repeat(token.length) +
          candidate.slice(at + token.length);
      }
      const repaired = this.parse(candidate);
      const repairedWeight = errorWeight(repaired);
      const better = repairedWeight < weight ||
        (repairedWeight === weight && group.every((d) => d.tie));
      if (!better) {
        repaired.delete();
        return false;
      }
      if (tree !== plain) tree.delete();
      tree = repaired;
      weight = repairedWeight;
      current = candidate;
      kept = [...kept, ...group];
      return true;
    };
    try {
      if (!attempt(dots) && dots.length > 1) {
        for (const dot of dots.slice(0, MAX_ALONE)) attempt([dot]);
      }
    } catch (error) {
      // The caller frees `plain`.
      if (tree !== plain) tree.delete();
      throw error;
    }
    if (tree === plain) return plain;
    plain.delete();
    this.#repairs.set(
      tree,
      kept.sort((a, b) => a.at - b.at).map((d) => ({
        kind: "blank" as const,
        token: d.token,
        start: { line: d.line, character: d.character },
        end: { line: d.line, character: d.character + d.token.length },
      })),
    );
    return tree;
  }

  /** Null when no error of `plain` reaches past its line and every header
   * line is still a header in the tree, or when the patched text is no
   * better: `plain` is then still the caller's. Else takes over `plain`. The
   * work beyond the plain parse and the parse of the patched text is bounded
   * by the size of the file. */
  #repairSegments(
    text: string,
    plain: Tree,
    weight: number,
    open: boolean,
    dangling: Dangling[],
  ): Tree | null {
    const lines = text.split("\n");
    let budget = 2 * text.length + 20_000;
    const parse: BudgetParse = (piece) => {
      if (piece.length > budget) return null;
      budget -= piece.length;
      return this.parse(piece);
    };
    if (this.#fixesSize > MAX_REMEMBERED) {
      this.#fixes.clear();
      this.#headers.clear();
      this.#fixesSize = 0;
    }
    const root = plain.rootNode;
    const { segments, headers, mended, trailing } = segmentsOf(
      lines,
      parse,
      this.#headers,
      (row, column) =>
        /^(?:string|heredoc)_content$/.test(
          root.descendantForPosition({ row, column })?.type ?? "",
        ),
    );
    const lost = lostHeader(plain, headers, weight === 0);
    if (!open && !lost && !(weight > 0 && collapsed(plain))) return null;
    const byLine = new Map<number, Dangling[]>();
    for (const d of dangling) {
      const list = byLine.get(d.line) ?? [];
      list.push(d);
      byLine.set(d.line, list);
    }
    const patched = lines.slice();
    const repairs: Repair[] = [];
    for (const { line, character, fix } of mended) {
      const real = lines[line];
      const code = real.slice(character).trimEnd();
      patched[line] = real.slice(0, character) + fix.lines[0] +
        real.slice(character + code.length);
      for (const r of fix.repairs) {
        if (r.start.line !== 0) continue;
        repairs.push({
          ...r,
          start: { line, character: r.start.character + character },
          end: { line, character: r.end.character + character },
        });
      }
    }
    for (const { line, start, end } of trailing) {
      const real = patched[line];
      repairs.push({
        kind: "blank",
        token: real.slice(start, end),
        start: { line, character: start },
        end: { line, character: end },
      });
      patched[line] = real.slice(0, start) + " ".repeat(end - start) +
        real.slice(end);
    }
    for (const { first, last } of segments) {
      const own = lines.slice(first, last + 1);
      const dots: Dangling[] = [];
      for (let row = first; row <= last; row++) {
        for (const d of byLine.get(row) ?? []) {
          dots.push({ ...d, line: row - first });
        }
      }
      const key = own.join("\n") +
        dots.map((d) => `\0${d.line}:${d.character}:${d.tie}`).join("");
      let fix = this.#fixes.get(key);
      if (fix === undefined) {
        const whole = first === 0 && last === lines.length - 1
          ? plain
          : undefined;
        fix = repairSegment(own, dots, parse, whole);
        if (fix === undefined) continue;
        this.#fixes.set(key, fix);
        this.#fixesSize += key.length;
      }
      if (!fix) continue;
      for (let row = 0; row < fix.lines.length; row++) {
        patched[first + row] = fix.lines[row];
      }
      for (const r of fix.repairs) {
        repairs.push({
          ...r,
          start: { line: r.start.line + first, character: r.start.character },
          end: { line: r.end.line + first, character: r.end.character },
        });
      }
    }
    if (repairs.length === 0) return null;
    repairs.sort((a, b) =>
      a.start.line - b.start.line || a.start.character - b.start.character
    );
    const repaired = this.parse(patched.join("\n"));
    const score = (tree: Tree, open: boolean, lost: boolean) =>
      errorWeight(tree) + (open ? 1 : 0) + (lost ? 1 : 0);
    let better: boolean;
    try {
      better = score(
        repaired,
        endsInOpenHeredoc(repaired),
        lostHeader(repaired, headers, weight === 0),
      ) < score(plain, open, lost);
    } catch (error) {
      repaired.delete();
      throw error;
    }
    if (!better) {
      repaired.delete();
      return null;
    }
    plain.delete();
    this.#repairs.set(repaired, repairs);
    return repaired;
  }

  /** What `parseRepaired` changed to build this tree. */
  repairs(tree: Tree): readonly Repair[] {
    return this.#repairs.get(tree) ?? [];
  }
}
