// Runtime modules (Geometry, Easing) parsed from the engine's own Ruby source
// (`docs/oss/dragon/*.rb`): every non-underscore `def` — whether `def foo` or
// `def self.foo`, declared directly in the file's own module — becomes an entry
// with classified params, a rendered signature, derived duck shapes, and the
// contiguous `#` comment block above it as its doc. `alias_method :new, :old`
// and `alias new old` are entries too, with the parameters and doc of `old`. These are the only receivers
// whose full method surface the engine owns — hence the sole validity receivers.

import { join } from "@std/path";

import type { Node, Ruby } from "../ruby.ts";
import type { ApiEntry } from "../types.ts";
import { extractParams, renderSignature } from "../analyze.ts";

export async function buildModule(
  ruby: Ruby,
  dir: string,
  file: string,
): Promise<ApiEntry[]> {
  let text: string;
  try {
    text = await Deno.readTextFile(join(dir, "docs", "oss", "dragon", file));
  } catch {
    return [];
  }

  // The module this file defines, e.g. `easing.rb` → `Easing`. Methods are
  // gated on this so an incidental monkeypatch sharing the file (e.g.
  // `module Math; def self.pow` at the top of geometry.rb) isn't misattributed.
  const target = file
    .replace(/\.rb$/, "")
    .split("_")
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1))
    .join("");

  const entries: ApiEntry[] = [];
  const moduleStack: string[] = [];
  const aliases: { label: string; of: string; singleton: boolean }[] = [];
  // Both plain `def foo` (`method`) and `def self.foo` (`singleton_method`)
  // expose the method surface — easing.rb declares every method as
  // `def self.x`, so limiting to `method` would drop the module entirely.
  // Instance wrappers and the `class << self` def of the same name are both
  // kept; the eigenclass one is tagged so constant calls can prefer it.
  const visit = (node: Node, eigen: boolean) => {
    if (node.type === "module") {
      moduleStack.push(node.childForFieldName("name")?.text ?? "");
    }
    if (node.type === "singleton_class") {
      const next = node.childForFieldName("value")?.type === "self"
        ? true
        : eigen;
      for (let i = 0; i < node.namedChildCount; i++) {
        visit(node.namedChild(i)!, next);
      }
      return;
    }
    if (node.type === "method" || node.type === "singleton_method") {
      const method = node.childForFieldName("name")?.text;
      const enclosing = moduleStack[moduleStack.length - 1];
      if (method && !method.startsWith("_") && enclosing === target) {
        const docLines: string[] = [];
        let prev = node.previousNamedSibling;
        while (prev?.type === "comment") {
          docLines.unshift(prev.text.replace(/^#\s?/, ""));
          prev = prev.previousNamedSibling;
        }
        const params = extractParams(node);
        const singleton = node.type === "method"
          ? eigen
          : !eigen && node.childForFieldName("object")?.type === "self";
        entries.push({
          label: method,
          doc: docLines.join("\n"),
          params,
          signature: renderSignature(method, params),
          ...(singleton ? { singleton: true } : {}),
        });
      }
    }
    const alias = aliasNames(node);
    if (
      alias && !alias.label.startsWith("_") &&
      moduleStack[moduleStack.length - 1] === target
    ) {
      aliases.push({ ...alias, singleton: eigen });
    }
    for (let i = 0; i < node.namedChildCount; i++) {
      visit(node.namedChild(i)!, eigen);
    }
    if (node.type === "module") moduleStack.pop();
  };
  const tree = ruby.parse(text);
  try {
    visit(tree.rootNode, false);
  } finally {
    tree.delete();
  }

  // After the walk, in source order: an alias can name an earlier alias.
  for (const { label, of, singleton } of aliases) {
    if (entries.some((e) => e.label === label)) continue;
    const originals = entries.filter((e) => e.label === of);
    const original = originals.find((e) => !!e.singleton === singleton) ??
      originals[0];
    entries.push({
      label,
      doc: original?.doc || `Alias of \`${of}\`.`,
      ...(original?.params
        ? {
          params: original.params,
          signature: renderSignature(label, original.params),
        }
        : {}),
      ...(singleton ? { singleton: true } : {}),
    });
  }

  return entries;
}

/** The names in `alias_method :label, :of` or `alias label of`. */
const aliasNames = (node: Node): { label: string; of: string } | null => {
  let names: (Node | null)[] = [];
  if (node.type === "alias") {
    names = [node.childForFieldName("name"), node.childForFieldName("alias")];
  } else if (
    node.type === "call" && !node.childForFieldName("receiver") &&
    node.childForFieldName("method")?.text === "alias_method"
  ) {
    names = node.childForFieldName("arguments")?.namedChildren ?? [];
    if (names.some((n) => n?.type !== "simple_symbol")) return null;
  }
  const [label, of] = names.map((n) => n?.text.replace(/^:/, ""));
  return label && of ? { label, of } : null;
};
