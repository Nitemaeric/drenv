import {
  Language,
  type Node,
  Parser,
  type Tree,
} from "npm:web-tree-sitter@0.25.3";

export type { Node, Tree } from "npm:web-tree-sitter@0.25.3";

/** A dangling `.`, `&.` or `::` that `parseRepaired` blanked. Positions are
 * in the original text; the tree holds spaces there. */
export type Repair = {
  token: "." | "&." | "::";
  start: { line: number; character: number };
  end: { line: number; character: number };
};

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

const MAX_REPAIRS = 8;

/** Characters under ERROR nodes, plus one per ERROR and per missing node. An
 * `end` with nothing left to close is not an ERROR: tree-sitter reads it as
 * an identifier at the top level. It counts too. */
const errorWeight = (tree: Tree): number => {
  let weight = 0;
  const visit = (node: Node) => {
    if (node.isMissing) {
      weight++;
      return;
    }
    if (node.type === "ERROR") {
      weight += node.endIndex - node.startIndex + 1;
      return;
    }
    if (!node.hasError) return;
    for (let i = 0; i < node.childCount; i++) visit(node.child(i)!);
  };
  const root = tree.rootNode;
  visit(root);
  for (let i = 0; i < root.namedChildCount; i++) {
    const child = root.namedChild(i)!;
    if (child.type === "identifier" && child.text === "end") weight++;
  }
  return weight;
};

const positionAt = (text: string, index: number) => {
  let line = 0;
  let lineStart = 0;
  for (
    let nl = text.indexOf("\n");
    nl !== -1 && nl < index;
    nl = text.indexOf("\n", nl + 1)
  ) {
    line++;
    lineStart = nl + 1;
  }
  return { line, character: index - lineStart };
};

export class Ruby {
  #parser: Parser;
  #repairs = new WeakMap<Tree, Repair[]>();

  private constructor(parser: Parser) {
    this.#parser = parser;
  }

  /** Loads both wasm blobs from ../vendor as BYTES (deno compile --include
   * compatibility — never Language.load(path)). */
  static async init(): Promise<Ruby> {
    const wasm = (name: string) =>
      Deno.readFile(new URL(`../vendor/${name}`, import.meta.url));
    await Parser.init({ wasmBinary: await wasm("tree-sitter.wasm") });
    const language = await Language.load(await wasm("tree-sitter-ruby.wasm"));
    const parser = new Parser();
    parser.setLanguage(language);
    return new Ruby(parser);
  }

  parse(text: string): Tree {
    try {
      return this.#parser.parse(text)!;
    } catch (error) {
      // A heredoc end longer than the scanner accepts throws, and the wasm
      // parser then rejects every later parse until reset.
      this.#parser.reset();
      throw error;
    }
  }

  /** Tree for the index and the handlers. A completion dot left at the end of
   * a line (`k.` before `end`) makes tree-sitter take the next keyword as the
   * method name, so the `end`s no longer pair up and every enclosing
   * `class` / `module` becomes ERROR. Such a `.`, `&.` or `::` is replaced by
   * spaces, which keeps every position, and the text is parsed again. The
   * repaired tree is used only when it has fewer errors than the plain one,
   * or no more when the next word is `else` / `when` / `rescue` and the like. `repairs` lists what
   * was blanked. */
  parseRepaired(text: string): Tree {
    const plain = this.parse(text);
    type Candidate = { at: number; token: Repair["token"]; tie: boolean };
    const candidates: Candidate[] = [];
    for (const match of text.matchAll(DANGLING)) {
      const token = match[1] as Repair["token"];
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
      candidates.push({ at, token, tie });
      if (candidates.length === MAX_REPAIRS) break;
    }
    if (candidates.length === 0) return plain;

    let tree = plain;
    let weight = errorWeight(plain);
    let current = text;
    let kept: Candidate[] = [];
    const attempt = (group: Candidate[]): boolean => {
      let candidate = current;
      for (const { at, token } of group) {
        candidate = candidate.slice(0, at) + " ".repeat(token.length) +
          candidate.slice(at + token.length);
      }
      const repaired = this.parse(candidate);
      const repairedWeight = errorWeight(repaired);
      const better = repairedWeight < weight ||
        (repairedWeight === weight && group.every((c) => c.tie));
      if (!better) {
        repaired.delete();
        return false;
      }
      tree.delete();
      tree = repaired;
      weight = repairedWeight;
      current = candidate;
      kept = [...kept, ...group];
      return true;
    };
    // Two dangling dots each hide the other's repair: with one blanked the
    // file is still one ERROR. All together first, then one at a time.
    if (!attempt(candidates) && candidates.length > 1) {
      for (const candidate of candidates) attempt([candidate]);
    }
    if (kept.length > 0) {
      this.#repairs.set(
        tree,
        kept.sort((a, b) => a.at - b.at).map(({ at, token }) => ({
          token,
          start: positionAt(text, at),
          end: positionAt(text, at + token.length),
        })),
      );
    }
    return tree;
  }

  /** What `parseRepaired` blanked to build this tree. */
  repairs(tree: Tree): readonly Repair[] {
    return this.#repairs.get(tree) ?? [];
  }
}
