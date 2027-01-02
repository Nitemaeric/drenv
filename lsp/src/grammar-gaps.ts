// Valid Ruby the vendored grammar reads wrongly, spelled so that it does not.
// See "Parse repair" in ARCHITECTURE.md.

/** Words after which `<<ID` starts a heredoc even with no space between. */
const BEFORE_VALUE =
  /(?<![.\p{L}\p{N}_@$])(?:and|begin|break|case|class|do|else|elsif|ensure|if|in|next|not|or|rescue|return|then|unless|until|when|while)$/u;
/** `%w<<a>`: a literal that `<` opens. */
const PERCENT = /%[wWiIqQrsx]?$/;
/** What `<<ID` after a space appends to, whatever else the file says. */
const ALWAYS_VALUE = /(?:[@$][\p{L}\p{N}_]+|(?<![.\p{L}\p{N}_])self|["'`])$/u;
const BARE_NAME = /(?<![.:@$\p{L}\p{N}_])[\p{Ll}_][\p{L}\p{N}_]*$/u;

/** How far back a local is looked for, in characters. */
const LOOK_BACK = 4_000;

/** Whether `name` is visibly a local where `before` ends: a parameter of the
 * method or a block, or assigned, since the last `def`. */
const isLocal = (before: string, name: string): boolean => {
  const def = before.lastIndexOf("def ");
  const scope = before.slice(Math.max(def, 0));
  const word = `(?<![.:@$\\p{L}\\p{N}_])${name}(?![\\p{L}\\p{N}_?!:])`;
  return new RegExp(
    `${word}[ \\t]*(?:,[^\\n=]*)?(?:[-+*/|&]|\\|\\||&&|\\*\\*)?=(?![=~>])` +
      `|\\|[^|\\n]*${word}[^|\\n]*\\|` +
      (def === -1 ? "" : `|^def [^\\n( ]+(?:\\([^)\\n]*| [^\\n=]*)${word}`),
    "u",
  ).test(scope);
};

/** True when the `<<` at `at`, right before a name or a quote, is the operator.
 * Ruby: always after a value it touches (`list<<item`, `a.b<<ITEM`); after a
 * space only when the word before it is a variable (`puts <<EOS`). */
const isShift = (text: string, at: number): boolean => {
  const before = text.slice(Math.max(0, text.lastIndexOf("\n", at) + 1), at);
  if (/(?:[\p{L}\p{N}_][?!]?|["'`)\]}])$/u.test(before)) {
    return !BEFORE_VALUE.test(before) && !PERCENT.test(before);
  }
  const code = before.trimEnd();
  if (code === before) return false;
  if (ALWAYS_VALUE.test(code)) return true;
  const name = BARE_NAME.exec(code)?.[0];
  return name !== undefined && !BEFORE_VALUE.test(code) &&
    isLocal(text.slice(Math.max(0, at - LOOK_BACK), at), name);
};

const HEREDOC_LIKE = /<<(?=[~-]?["'`\p{L}\p{N}_])/gu;
/** `def !=(o)` is read as an endless method named `!`, and `a.!=(b)` as an
 * assignment to `a.!`. */
const NOT_EQUAL = /(\bdef[ \t]+|\.)!=/g;

/** `text` as the grammar must see it, each character in its place: `>>` for a
 * `<<` it would take for a heredoc, `!~` for the `!=` of a `def` or after a
 * dot. Both stand for an operator of the same kind, and the tree still holds
 * the text as written (`parseWith`): read an operator by its `text`, not by
 * its `type`. In a string or comment the change has no effect. */
export const asGrammarReads = (text: string): string => {
  let out = text;
  if (out.includes("<<")) {
    out = out.replace(
      HEREDOC_LIKE,
      (op, at: number) => isShift(text, at) ? ">>" : op,
    );
  }
  return out.includes("!=") ? out.replace(NOT_EQUAL, "$1!~") : out;
};

/** Parses `text` as `asGrammarReads` spells it, into a tree of `text`. */
export const parseWith = <T>(
  parser: {
    parse(input: string | ((index: number) => string)): T;
  },
  text: string,
): T => {
  const read = asGrammarReads(text);
  if (read === text) return parser.parse(text);
  // The tree keeps this function to answer `node.text`.
  let source = read;
  try {
    return parser.parse((index) => source.slice(index));
  } finally {
    source = text;
  }
};
