import {
  createDocument,
  type Document,
  type Node,
  type NodeId,
  type ParentId,
  type Tag,
} from "./document.ts";
import { keysBetween } from "./sort-key.ts";
import { sanitizeSvgMarkup } from "./svg.ts";

/**
 * The perf test files (#66): seeded documents, built here rather than committed. The same options
 * always give the same document, so a measurement can be compared from one run to the next.
 *
 * Every file has one page. Its nodes fill artboards with cards: a frame holding a heading, text,
 * a row of controls and icons, and smaller frames inside. `shape` tilts the mix.
 */
export type PerfShape =
  /** Frames, text and icons, a few levels deep: an ordinary screen. */
  | "mixed"
  /** Frames inside frames, long chains of them. */
  | "deep"
  /** Mostly text, much of it long. */
  | "text"
  /** Most frames carry layered shadows, some a blur. */
  | "shadows"
  /** A third of the nodes are images, drawn from `images`. */
  | "images";

export type PerfDocumentOptions = {
  /** Nodes in the document, artboards included. At least `artboards`. */
  nodes: number;
  /** Artboards on the page: many small screens, or few large ones. */
  artboards: number;
  shape: PerfShape;
  seed: number;
  /** The `src` of the images, for shape `images`: `asset://<sha256>` values. */
  images?: readonly string[];
};

/** A file of the perf suite: its name in the report, and how it is built. */
export type PerfFile = { name: string } & Omit<PerfDocumentOptions, "images">;

/**
 * The files `bun run perf` measures: three sizes with many artboards and with few, then each
 * special shape at the middle size.
 */
export const PERF_FILES: readonly PerfFile[] = [
  { name: "1k-many", nodes: 1_000, artboards: 20, shape: "mixed", seed: 1 },
  { name: "1k-few", nodes: 1_000, artboards: 2, shape: "mixed", seed: 2 },
  { name: "5k-many", nodes: 5_000, artboards: 100, shape: "mixed", seed: 3 },
  { name: "5k-few", nodes: 5_000, artboards: 2, shape: "mixed", seed: 4 },
  { name: "20k-many", nodes: 20_000, artboards: 400, shape: "mixed", seed: 5 },
  { name: "20k-few", nodes: 20_000, artboards: 2, shape: "mixed", seed: 6 },
  { name: "5k-deep", nodes: 5_000, artboards: 10, shape: "deep", seed: 7 },
  { name: "5k-text", nodes: 5_000, artboards: 10, shape: "text", seed: 8 },
  { name: "5k-shadows", nodes: 5_000, artboards: 10, shape: "shadows", seed: 9 },
  { name: "5k-images", nodes: 5_000, artboards: 10, shape: "images", seed: 10 },
];

type Rng = () => number;

/** mulberry32, as `seededRandom` of the property tests, kept local so this file stands alone. */
function random(seed: number): Rng {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = [
  "account",
  "balance",
  "send",
  "receive",
  "network",
  "fee",
  "confirm",
  "wallet",
  "history",
  "settings",
  "profile",
  "security",
  "backup",
  "address",
  "amount",
  "pending",
  "complete",
  "review",
  "details",
  "summary",
];
const COLORS = ["#18181b", "#3f3f46", "#2563eb", "#16a34a", "#dc2626", "#9333ea", "#ea580c"];
const BACKGROUNDS = ["#ffffff", "#f4f4f5", "#eff6ff", "#f0fdf4", "#fef2f2", "#faf5ff"];
const ICONS = [
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 12h14"/><path d="M12 5l7 7-7 7"/></svg>',
  '<svg viewBox="0 0 16 16" fill="currentColor"><circle cx="8" cy="8" r="6"/></svg>',
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="4"/></svg>',
];
const SHADOWS = [
  "0px 1px 2px rgba(0, 0, 0, 0.06), 0px 4px 12px rgba(0, 0, 0, 0.12)",
  "0px 8px 24px rgba(0, 0, 0, 0.18), 0px 2px 6px rgba(0, 0, 0, 0.08)",
  "0px 0px 0px 1px rgba(0, 0, 0, 0.05), 0px 12px 32px rgba(37, 99, 235, 0.2)",
];

/** A gap and an even padding, as the longhands the CSS subset stores. */
function box(gap: string, padding: string): Record<string, string> {
  return {
    "row-gap": gap,
    "column-gap": gap,
    "padding-top": padding,
    "padding-right": padding,
    "padding-bottom": padding,
    "padding-left": padding,
  };
}

/** How each shape mixes node kinds, and how its frames nest. */
type Mix = {
  /** Chance that a node is a frame, while depth allows. */
  frame: number;
  /** Chance that a leaf is an image (needs images), else an icon, else text. */
  image: number;
  icon: number;
  /** Nodes a frame holds at most, its descendants included. */
  size: number;
  maxDepth: number;
  /** Words in a paragraph, at most. */
  words: number;
  shadow: number;
};

const MIXES: Readonly<Record<PerfShape, Mix>> = {
  mixed: { frame: 0.3, image: 0, icon: 0.15, size: 24, maxDepth: 6, words: 16, shadow: 0.1 },
  deep: { frame: 0.85, image: 0, icon: 0.1, size: 200, maxDepth: 60, words: 6, shadow: 0 },
  text: { frame: 0.12, image: 0, icon: 0.02, size: 30, maxDepth: 4, words: 80, shadow: 0 },
  shadows: { frame: 0.45, image: 0, icon: 0.1, size: 16, maxDepth: 6, words: 10, shadow: 0.9 },
  images: { frame: 0.25, image: 0.45, icon: 0.1, size: 20, maxDepth: 5, words: 10, shadow: 0 },
};

/** The column count of the artboards' grid, and the space each one takes. */
const SMALL_ARTBOARD = { width: 390, step: { x: 470, y: 2400 } };
const LARGE_ARTBOARD = { width: 1440, step: { x: 1520, y: 12_000 } };

/**
 * Builds a perf test file. The result is a valid document (`validateDocument`), with
 * `options.nodes` nodes exactly. Deterministic: same options, same document, same IDs.
 */
export function perfDocument(options: PerfDocumentOptions): Document {
  const { nodes: total, artboards, shape, seed } = options;
  if (!Number.isSafeInteger(artboards) || artboards < 1 || !Number.isSafeInteger(total)) {
    throw new RangeError("perfDocument: `artboards` must be at least 1, `nodes` an integer.");
  }
  if (total < artboards) throw new RangeError("perfDocument: fewer nodes than artboards.");
  const images = options.images ?? [];
  if (shape === "images" && images.length === 0) {
    throw new RangeError("perfDocument: shape `images` needs `images`.");
  }
  const rng = random(seed);
  const mix = MIXES[shape];
  const icons = ICONS.map((markup) => {
    const sanitized = sanitizeSvgMarkup(markup);
    if (!sanitized.ok) throw new Error("perfDocument: an icon does not sanitize.");
    return sanitized.markup;
  });

  const doc = createDocument();
  const pageId = "0-perf";
  doc.pages[pageId] = { name: "Perf", sortKey: "a0" };
  const children = new Map<ParentId, NodeId[]>();
  let count = 0;

  const pick = <T>(items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
  const words = (max: number) =>
    Array.from({ length: 1 + Math.floor(rng() * max) }, () => pick(WORDS)).join(" ");

  function add(parent: ParentId, node: Node): NodeId {
    const id = `${(++count).toString(36)}-perf`;
    doc.nodes[id] = node;
    doc.relations[id] = { parent, sortKey: "" };
    const siblings = children.get(parent);
    if (siblings) siblings.push(id);
    else children.set(parent, [id]);
    return id;
  }

  const base = { hidden: false, locked: false };

  function frameStyles(depth: number): Record<string, string> {
    const styles: Record<string, string> = {
      display: "flex",
      "flex-direction": depth % 2 === 0 ? "column" : "row",
      "flex-wrap": "wrap",
      ...box(`${4 + Math.floor(rng() * 4) * 4}px`, `${8 + Math.floor(rng() * 3) * 4}px`),
      "background-color": pick(BACKGROUNDS),
    };
    const radius = `${Math.floor(rng() * 4) * 4}px`;
    for (const corner of ["top-left", "top-right", "bottom-right", "bottom-left"]) {
      styles[`border-${corner}-radius`] = radius;
    }
    if (rng() < mix.shadow) {
      styles["box-shadow"] = pick(SHADOWS);
      if (shape === "shadows" && rng() < 0.2) styles.filter = "blur(1px)";
    }
    return styles;
  }

  function leaf(parent: ParentId): void {
    const roll = rng();
    if (roll < mix.image && images.length > 0) {
      const size = 48 + Math.floor(rng() * 5) * 24;
      add(parent, {
        ...base,
        type: "Image",
        tag: "img",
        name: "Photo",
        src: pick(images),
        styles: { width: `${size}px`, height: `${size}px`, "object-fit": "cover" },
      });
      return;
    }
    if (roll < mix.image + mix.icon) {
      add(parent, {
        ...base,
        type: "Svg",
        tag: "svg",
        name: "Icon",
        markup: pick(icons),
        styles: { width: "20px", height: "20px", color: pick(COLORS) },
      });
      return;
    }
    const tag: Tag = pick(["p", "p", "h3", "span", "button"] as const);
    const long = tag === "p";
    add(parent, {
      ...base,
      type: "Text",
      tag,
      name: tag === "button" ? "Button" : tag === "h3" ? "Heading" : "Text",
      text: words(long ? mix.words : 3),
      styles: {
        color: pick(COLORS),
        "font-size": `${tag === "h3" ? 20 : 14}px`,
        "line-height": "1.4",
      },
    });
  }

  /** Spends `budget` nodes under `parent`, at `depth`. */
  function fill(parent: ParentId, budget: number, depth: number): void {
    let left = budget;
    while (left > 0) {
      if (left >= 2 && depth < mix.maxDepth && rng() < mix.frame) {
        const id = add(parent, {
          ...base,
          type: "Frame",
          tag: depth === 0 ? "section" : "div",
          name: depth === 0 ? "Card" : "Group",
          styles: frameStyles(depth),
        });
        const inner = Math.min(left - 1, 1 + Math.floor(rng() * mix.size));
        fill(id, inner, depth + 1);
        left -= 1 + inner;
      } else {
        leaf(parent);
        left--;
      }
    }
  }

  const layout = artboards <= 4 ? LARGE_ARTBOARD : SMALL_ARTBOARD;
  const columns = Math.ceil(Math.sqrt(artboards));
  const content = total - artboards;
  for (let a = 0; a < artboards; a++) {
    const id = add(pageId, {
      ...base,
      type: "Frame",
      tag: "div",
      name: `Screen ${a + 1}`,
      styles: {
        display: "flex",
        "flex-direction": "column",
        ...box("16px", "24px"),
        width: `${layout.width}px`,
        "background-color": "#ffffff",
      },
    });
    (doc.relations[id] as { position?: { x: number; y: number } }).position = {
      x: (a % columns) * layout.step.x,
      y: Math.floor(a / columns) * layout.step.y,
    };
    const share = Math.floor(content / artboards) + (a < content % artboards ? 1 : 0);
    fill(id, share, 0);
  }

  for (const siblings of children.values()) {
    const keys = keysBetween(null, null, siblings.length);
    siblings.forEach((id, i) => {
      (doc.relations[id] as { sortKey: string }).sortKey = keys[i] as string;
    });
  }
  return doc;
}
