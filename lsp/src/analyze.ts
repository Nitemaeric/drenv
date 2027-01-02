import type { Node } from "./ruby.ts";
import type { Param, Range } from "./types.ts";

// Only geometric attrs count toward a duck shape, so incidental calls the
// body makes on a param (.merge, .to_radians, ...) don't produce demands.
export const GEOM_ATTRS = new Set([
  "x",
  "y",
  "w",
  "h",
  "x2",
  "y2",
  "r",
  "radius",
  "cx",
  "cy",
  "anchor_x",
  "anchor_y",
]);

export const nodeRange = (node: Node): Range => ({
  start: { line: node.startPosition.row, character: node.startPosition.column },
  end: { line: node.endPosition.row, character: node.endPosition.column },
});

/** The comment block that ends on the line above `row`, without its `#`s.
 * Read from the text: a comment is not reliably a sibling of what it is on. */
export const commentAbove = (
  lines: readonly string[],
  row: number,
): string | undefined => {
  const out: string[] = [];
  for (let r = row - 1; r >= 0; r--) {
    const trimmed = lines[r].trim();
    if (!trimmed.startsWith("#")) break;
    out.unshift(trimmed.replace(/^#[ ]?/, ""));
  }
  return out.length > 0 ? out.join("\n") : undefined;
};

export const extractParams = (method: Node): Param[] => {
  const parameters = method.childForFieldName("parameters");
  if (!parameters) return [];

  const params: Param[] = [];
  const named = (child: Node) =>
    child.childForFieldName("name")?.text ?? child.text;

  for (let i = 0; i < parameters.namedChildCount; i++) {
    const child = parameters.namedChild(i)!;
    switch (child.type) {
      case "identifier":
        params.push({ label: child.text, name: child.text, kind: "required" });
        break;
      case "optional_parameter":
        params.push({
          label: child.text,
          name: named(child),
          kind: "optional",
        });
        break;
      case "keyword_parameter":
        params.push({
          label: child.text,
          name: named(child),
          // A keyword without a default is required at the call site.
          kind: child.childForFieldName("value")
            ? "keyword_optional"
            : "keyword",
        });
        break;
      case "splat_parameter":
      case "hash_splat_parameter":
        params.push({ label: child.text, name: named(child), kind: "rest" });
        break;
        // block parameters aren't part of the positional signature
    }
  }

  deriveShapes(method, params);
  return params;
};

/** The name a symbol, a string or an `alias` operand gives, when written out. */
export const literalName = (node: Node | null | undefined): string | null => {
  if (!node) return null;
  if (node.type === "simple_symbol") return node.text.slice(1);
  if (node.type === "string" || node.type === "delimited_symbol") {
    const [only, ...rest] = node.namedChildren;
    return only?.type === "string_content" && rest.length === 0
      ? only.text
      : null;
  }
  return ["identifier", "constant", "operator", "setter"].includes(node.type)
    ? node.text
    : null;
};

/** The names in a list written out: `[:a, "b"]`, `%i[a b]`, also frozen. Null
 * for any other value. */
export const literalNames = (
  node: Node | null | undefined,
): string[] | null => {
  let list = node;
  while (
    list?.type === "parenthesized_statements" ||
    (list?.type === "call" &&
      list.childForFieldName("method")?.text === "freeze")
  ) {
    list = list.type === "call"
      ? list.childForFieldName("receiver")
      : list.namedChild(0);
  }
  if (!list || !/^((symbol|string)_)?array$/.test(list.type)) return null;
  const names = list.namedChildren.filter((n) => n?.type !== "comment").map(
    (n) =>
      n!.type.startsWith("bare_")
        ? n!.text
        : n!.type === "identifier"
        ? null
        : literalName(n),
  );
  return names.every((n) => n !== null) ? names as string[] : null;
};

/** Every parameter of a def as written, on one line. Unlike `extractParams`,
 * which feeds the argument checks, this leaves none out: `(a, b)`, `&blk` and
 * `...` are listed. */
export const writtenParams = (
  method: Node,
): { name: string; label: string }[] =>
  (method.childForFieldName("parameters")?.namedChildren ?? []).flatMap((p) =>
    p && p.type !== "comment"
      ? [{
        name: p.childForFieldName("name")?.text ?? p.text,
        label: p.text.replace(/\s*\n\s*/g, " "),
      }]
      : []
  );

/** A block parameter list binds `name` (the default expression does not).
 * `|(rect)|` is a destructured parameter, not a bare identifier. */
const blockBinds = (params: Node, name: string): boolean => {
  const binds = (n: Node): boolean => {
    if (n.type === "identifier") return n.text === name;
    if (n.type === "destructured_parameter") {
      for (let i = 0; i < n.namedChildCount; i++) {
        if (binds(n.namedChild(i)!)) return true;
      }
      return false;
    }
    const id = n.childForFieldName("name");
    return id?.type === "identifier" && id.text === name;
  };
  for (let i = 0; i < params.namedChildCount; i++) {
    if (binds(params.namedChild(i)!)) return true;
  }
  return false;
};

/** `(rect).x` reads `rect`. A parenthesized call is not that identifier. */
const identReceiver = (receiver: Node | null): Node | null => {
  let cur = receiver;
  while (cur?.type === "parenthesized_statements") cur = cur.namedChild(0);
  return cur?.type === "identifier" ? cur : null;
};

/** The read only asks whether the attribute is there: an operand of `||` or
 * `&&`, a negation, or a condition. The method works without it. */
const probes = (read: Node): boolean => {
  // A message built from what is there says nothing about what the method
  // needs. A heredoc body sits outside the `rescue` that holds its opening, so
  // look for the interpolation too.
  for (let up = read.parent; up; up = up.parent) {
    if (up.type === "rescue" || up.type === "interpolation") return false;
  }
  let node = read;
  let parent = node.parent;
  while (parent?.type === "parenthesized_statements") {
    node = parent;
    parent = node.parent;
  }
  if (!parent) return false;
  const operator = parent.childForFieldName("operator")?.text ?? "";
  if (parent.type === "binary") {
    return ["||", "&&", "or", "and"].includes(operator);
  }
  if (parent.type === "unary") return operator === "!" || operator === "not";
  return parent.childForFieldName("condition")?.id === node.id;
};

/** Collects the geometric attrs the method body reads off each parameter.
 * `rect.x = 1` writes `.x`; it is not a read. A nested def and a block
 * parameter that shadows the method parameter bind their own names. */
const deriveShapes = (method: Node, params: Param[]) => {
  const body = method.childForFieldName("body");
  if (!body) return;

  const byName = new Map(params.map((p) => [p.name, new Set<string>()]));
  const reassigned = new Set<string>();
  const probed = new Map(params.map((p) => [p.name, new Set<string>()]));

  const shadowed = (paramsNode: Node, hidden: Set<string>): Set<string> => {
    const next = new Set(hidden);
    for (const name of byName.keys()) {
      if (!next.has(name) && blockBinds(paramsNode, name)) next.add(name);
    }
    return next;
  };

  const scan = (n: Node, hidden: Set<string>) => {
    // A nested def's reads belong to that def, not this parameter list.
    if (n.type === "method" || n.type === "singleton_method") return;

    if (n.type === "block" || n.type === "do_block" || n.type === "lambda") {
      const paramsNode = n.childForFieldName("parameters");
      const inner = n.childForFieldName("body");
      if (paramsNode) scan(paramsNode, hidden);
      const next = paramsNode ? shadowed(paramsNode, hidden) : hidden;
      if (inner) scan(inner, next);
      return;
    }

    // An identifier in a binding position reassigns the parameter. A call
    // (`rect.x`) is a write or a read, not a new binding of `rect`.
    const bindsParam = (node: Node | null) => {
      if (!node) return;
      if (
        node.type === "identifier" && byName.has(node.text) &&
        !hidden.has(node.text)
      ) {
        reassigned.add(node.text);
        return;
      }
      if (node.type === "call") return;
      for (let i = 0; i < node.namedChildCount; i++) {
        bindsParam(node.namedChild(i)!);
      }
    };

    // `for` does not open a scope. The pattern reassigns the parameter, so a
    // read inside the loop is not a read of the argument. `rescue => rect`,
    // `foo => rect`, and `in rect` bind the same way: the name is no longer
    // the argument.
    if (n.type === "for") bindsParam(n.childForFieldName("pattern"));
    if (n.type === "rescue") bindsParam(n.childForFieldName("variable"));
    if (n.type === "match_pattern" || n.type === "in_clause") {
      bindsParam(n.childForFieldName("pattern"));
    }

    if (n.type === "assignment" || n.type === "operator_assignment") {
      const left = n.childForFieldName("left");
      if (
        left?.type === "identifier" && byName.has(left.text) &&
        !hidden.has(left.text)
      ) {
        reassigned.add(left.text);
      }
      // `rect.x = 1` and `rect.x += 1` write `.x`. The call on the left is
      // not a read. `a.x, b.y = 1, 2` is the same for each left-hand call.
      // A real read on the right (`rect.x += rect.y`) still counts.
      const writeCall = (call: Node) => {
        const receiver = call.childForFieldName("receiver");
        if (receiver) scan(receiver, hidden);
      };
      if (left?.type === "call") {
        writeCall(left);
        const right = n.childForFieldName("right");
        if (right) scan(right, hidden);
        return;
      }
      if (left?.type === "left_assignment_list") {
        // `a, (b, rect) =` and `a, *rect =` reassign `rect`. Only a direct
        // identifier used to count, so the nested name kept the argument shape.
        const visitLeft = (item: Node) => {
          if (
            item.type === "identifier" && byName.has(item.text) &&
            !hidden.has(item.text)
          ) {
            reassigned.add(item.text);
            return;
          }
          if (item.type === "call") {
            writeCall(item);
            return;
          }
          for (let i = 0; i < item.namedChildCount; i++) {
            visitLeft(item.namedChild(i)!);
          }
        };
        for (let i = 0; i < left.namedChildCount; i++) {
          visitLeft(left.namedChild(i)!);
        }
        const right = n.childForFieldName("right");
        if (right) scan(right, hidden);
        return;
      }
    }
    if (n.type === "call") {
      const receiver = identReceiver(n.childForFieldName("receiver"));
      const attr = n.childForFieldName("method");
      const argsNode = n.childForFieldName("arguments");
      if (
        receiver && byName.has(receiver.text) &&
        !hidden.has(receiver.text) &&
        attr && GEOM_ATTRS.has(attr.text) &&
        (!argsNode || argsNode.namedChildCount === 0)
      ) {
        byName.get(receiver.text)!.add(attr.text);
        if (probes(n)) probed.get(receiver.text)!.add(attr.text);
      }
    }
    for (let i = 0; i < n.namedChildCount; i++) scan(n.namedChild(i)!, hidden);
  };
  scan(body, new Set());

  for (const param of params) {
    // One probe makes the attribute optional, however it is read elsewhere.
    const attrs = [...byName.get(param.name) ?? []].filter((attr) =>
      !probed.get(param.name)!.has(attr)
    );
    if (attrs.length && !reassigned.has(param.name)) {
      param.shape = attrs.sort();
    }
  }
};

export const renderSignature = (name: string, params: Param[]): string =>
  `${name}(${params.map((p) => p.label).join(", ")})`;
