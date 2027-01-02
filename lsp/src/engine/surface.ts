// The members of the engine's objects, read from the classes that define them
// in the shipped Ruby source (`docs/oss/dragon/**/*.rb`). The docs leave many
// out: `args.inputs.keyboard.key_down` is only in a table. Names only, for
// completion: never a signature, so nothing here can drive a diagnostic.
import { join } from "@std/path";

import type { Node, Ruby } from "../ruby.ts";

const FILES = [
  "args.rb",
  "inputs.rb",
  "keyboard.rb",
  "keyboard_keys.rb",
  "keyboard_keys_aliases.rb",
  "mouse.rb",
  "mouse_keys.rb",
  "controller.rb",
  "controller/keys.rb",
  "outputs.rb",
  "layout.rb",
  "grid.rb",
  "numeric.rb",
  "string.rb",
  "geometry.rb",
];

/** What the engine adds to the core classes, by the classes and modules the
 * source defines it in: `Hash.ancestors` has `GTK::Geometry` there. */
const CORE_ADDITIONS: [core: string, classes: string[]][] = [
  ["Numeric", ["Numeric", "Fixnum", "Integer", "Float"]],
  ["String", ["String"]],
  ["Hash", ["GTK::Geometry"]],
];

export type Surfaces = {
  /** Chain -> the members its class defines, in source order. */
  chains: Map<string, string[]>;
  /** Core class -> the methods the engine adds to it, each with the comment
   * above it in the source, or "". */
  core: Map<string, Map<string, string>>;
};

const CONTROLLERS = ["one", "two", "three", "four"].map((n) =>
  `args.inputs.controller_${n}`
);
const BUTTONS = ["left", "middle", "right", "x1", "x2"].map((b) =>
  `args.inputs.mouse.buttons.${b}`
);

/** The chains an instance of each class (and the engine classes and modules it
 * is made of) answers, checked with `args.outputs.class.ancestors` and the
 * like in the running DragonRuby 7.25 engine. */
const INSTANCES: [chains: string[], classes: string[]][] = [
  [["args"], ["Args"]],
  [["args.inputs"], ["Inputs"]],
  [["args.inputs.key_down"], ["Inputs::KeyboardOrControllerKeyDown"]],
  [["args.inputs.key_held"], ["Inputs::KeyboardOrControllerKeyHeld"]],
  [["args.inputs.key_up"], ["Inputs::KeyboardOrControllerKeyUp"]],
  [["args.inputs.keyboard"], ["Keyboard"]],
  [
    ["key_down", "key_held", "key_up", "key_repeat"].map((k) =>
      `args.inputs.keyboard.${k}`
    ),
    ["KeyboardKeys"],
  ],
  [["args.inputs.mouse"], ["Mouse"]],
  [["args.inputs.mouse.key_down"], ["MouseKeysDown"]],
  [["args.inputs.mouse.key_held"], ["MouseKeysHeld"]],
  [["args.inputs.mouse.key_up"], ["MouseKeysUp"]],
  [["args.inputs.mouse.buttons"], ["MouseButtons"]],
  [BUTTONS, ["MouseButton"]],
  // `nil` until the first click.
  [["args.inputs.mouse.click", "args.inputs.mouse.previous_click"], [
    "MousePoint",
  ]],
  [CONTROLLERS, ["Controller"]],
  [
    CONTROLLERS.flatMap((c) =>
      ["key_down", "key_held", "key_up"].map((k) => `${c}.${k}`)
    ),
    ["Controller::Keys"],
  ],
  [["args.outputs"], ["Outputs", "ShaderProps"]],
  // An Array with `watch`. (`static_debug` is only an Array.)
  [["args.outputs.debug"], ["WatchLabels"]],
  [["args.layout"], ["Layout"]],
  [["args.grid"], ["Grid"]],
];

// Every object has these, or Ruby calls them itself.
const HIDDEN = new Set(
  "initialize method_missing inspect to_s serialize hash each".split(" "),
);
const NAME = /^[a-z]\w*[?!]?$/;

const symbolsOf = (list: Node | null | undefined): string[] =>
  (list?.namedChildren ?? []).flatMap((n) =>
    n?.type === "simple_symbol" ? [n.text.slice(1)] : []
  );

/** The array of symbols `LABELS = [:a, :b].freeze` holds. */
const symbolArray = (value: Node | null): string[] => {
  const list = value?.type === "call"
    ? value.childForFieldName("receiver")
    : value;
  return list?.type === "array" ? symbolsOf(list) : [];
};

/** The prose of the comment right above `def`, without its YARD tags. */
const commentAbove = (def: Node): string => {
  const lines: string[] = [];
  let row = def.startPosition.row;
  for (
    // The first comment in a class is a child of the class, not of its body.
    let c = def.previousNamedSibling ?? def.parent?.previousNamedSibling;
    c?.type === "comment" && c.startPosition.row === row - 1;
    c = c.previousNamedSibling
  ) {
    lines.unshift(c.text.replace(/^#+ ?/, "").trim());
    row = c.startPosition.row;
  }
  const tag = lines.findIndex((l) => l.startsWith("@"));
  const prose = (tag < 0 ? lines : lines.slice(0, tag)).join("\n").trim();
  // `# might not be needed given: …` is a note to the engine's authors.
  return /^[A-Z]/.test(prose) ? prose : "";
};

/** Class path under `GTK` -> the names its instances answer, and the comment
 * above each. */
const collect = (root: Node, classes: Map<string, Map<string, string>>) => {
  const visit = (body: Node, path: string) => {
    const names = classes.get(path) ?? new Map<string, string>();
    classes.set(path, names);
    const add = (name: string | undefined, doc = "") => {
      if (name && NAME.test(name) && !HIDDEN.has(name)) {
        names.set(name, names.get(name) || doc);
      }
    };
    const lists = new Map<string, string[]>();
    for (const n of body.namedChildren) {
      if (!n) continue;
      if (n.type === "class" || n.type === "module") {
        const name = n.childForFieldName("name")?.text ?? "";
        const inner = n.childForFieldName("body");
        if (inner) visit(inner, path ? `${path}::${name}` : name);
      } else if (n.type === "method") {
        add(n.childForFieldName("name")?.text, commentAbove(n));
      } else if (n.type === "assignment") {
        lists.set(
          n.childForFieldName("left")?.text ?? "",
          symbolArray(n.childForFieldName("right")),
        );
      } else if (n.type === "call") {
        const method = n.childForFieldName("method")?.text ?? "";
        const args = n.childForFieldName("arguments");
        if (/^attr(_reader|_accessor)?$/.test(method)) {
          symbolsOf(args).forEach((name) => add(name));
        } else if (method === "alias_method") {
          add(symbolsOf(args)[0]);
        } else if (method === "each") {
          // `LABELS.each do |label| attr label end`
          const block = n.childForFieldName("block");
          const list = lists.get(n.childForFieldName("receiver")?.text ?? "");
          if (list && /^\s*attr\s+\w+\s*$/m.test(block?.text ?? "")) {
            list.forEach((name) => add(name));
          }
        }
      }
    }
  };
  visit(root, "");
};

export const buildSurfaces = async (
  ruby: Ruby,
  dir: string,
): Promise<Surfaces> => {
  const classes = new Map<string, Map<string, string>>();
  for (const file of FILES) {
    let text: string;
    try {
      text = await Deno.readTextFile(join(dir, "docs", "oss", "dragon", file));
    } catch {
      continue;
    }
    const tree = ruby.parse(text);
    try {
      collect(tree.rootNode, classes);
    } finally {
      tree.delete();
    }
  }
  const out = new Map<string, string[]>();
  for (const [chains, from] of INSTANCES) {
    const names = [
      ...new Set(
        from.flatMap((c) => [...classes.get(`GTK::${c}`)?.keys() ?? []]),
      ),
    ];
    if (names.length === 0) continue;
    for (const chain of chains) out.set(chain, names);
  }
  const core = new Map<string, Map<string, string>>();
  for (const [name, from] of CORE_ADDITIONS) {
    const names = new Map<string, string>();
    for (
      const [method, doc] of from.flatMap((c) => [...classes.get(c) ?? []])
    ) {
      names.set(method, names.get(method) || doc);
    }
    if (names.size > 0) core.set(name, names);
  }
  return { chains: out, core };
};
