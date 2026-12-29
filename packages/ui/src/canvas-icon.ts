import type { LucideIcon } from "lucide-preact";

/** One line of an icon, as Lucide gives it: its SVG element and what it takes. */
type Shape = readonly [tag: string, attributes: Readonly<Record<string, string | number>>];

const paths = new Map<LucideIcon, Path2D | null>();

/**
 * The lines of a Lucide icon, on its own 24 px grid, to draw on a canvas: where a component cannot
 * go. The icon is imported by name, as for `Icon`. `null` where there is no canvas to draw on, or
 * for an icon made of a shape no one asked for yet.
 */
export function iconPath(icon: LucideIcon): Path2D | null {
  let path = paths.get(icon);
  if (path === undefined) {
    path = read(icon);
    paths.set(icon, path);
  }
  return path;
}

function read(icon: LucideIcon): Path2D | null {
  if (typeof Path2D === "undefined") return null;
  // A Lucide component is a function of its props, which hands its lines to the one that draws.
  const drawn = (icon as unknown as (props: object) => { props: { icon?: { node?: unknown } } })(
    {},
  );
  const shapes = drawn.props.icon?.node;
  if (!Array.isArray(shapes)) return null;
  const path = new Path2D();
  for (const [tag, at] of shapes as Shape[]) {
    if (tag === "path") path.addPath(new Path2D(String(at.d)));
    else if (tag === "line") {
      path.moveTo(Number(at.x1), Number(at.y1));
      path.lineTo(Number(at.x2), Number(at.y2));
    } else return null;
  }
  return path;
}
