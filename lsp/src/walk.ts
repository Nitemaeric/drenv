import type { Node } from "./ruby.ts";

/** Up to this many children are faster to ask for one by one. Past it the list
 * is taken at once: `child(i)` counts from the first child, which is quadratic
 * under an ERROR that holds thousands. */
const FEW = 16;

/** The named children of `node`, or with `all` every child. */
export const childrenOf = (node: Node, all = false): Node[] => {
  const count = all ? node.childCount : node.namedChildCount;
  if (count > FEW) return (all ? node.children : node.namedChildren) as Node[];
  const out: Node[] = [];
  for (let i = 0; i < count; i++) {
    out.push(all ? node.child(i)! : node.namedChild(i)!);
  }
  return out;
};

/** Visits `root` and every node under it, parents first, in source order. A
 * `false` from `visit` leaves out what is under that node. `all` takes the
 * unnamed nodes (`(`, `end`) too.
 *
 * Use this, not a function that calls itself: a tree is as deep as the text
 * makes it. `a + b + …` adds a level per term, and an unclosed `(` one per
 * statement below it, and a few thousand levels overflow the JS stack. */
export const walk = (
  root: Node,
  visit: (node: Node) => boolean | void,
  all = false,
): void => {
  const stack: Node[] = [root];
  for (let node = stack.pop(); node; node = stack.pop()) {
    if (visit(node) === false) continue;
    const children = childrenOf(node, all);
    for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
};
