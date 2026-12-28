import { describe, expect, test } from "bun:test";
import { getPages, serializeDocument, validateDocument } from "@opendesign/core";
import { PERF_FILES, perfDocument, type PerfShape } from "@opendesign/core/testing";

const IMAGES = [`asset://${"a".repeat(64)}`, `asset://${"b".repeat(64)}`];

/** Depth of the deepest node: an artboard is at depth 1. */
function depth(doc: ReturnType<typeof perfDocument>): number {
  let deepest = 0;
  for (const id in doc.relations) {
    let level = 0;
    for (let at: string | undefined = id; at !== undefined; at = doc.relations[at]?.parent) {
      level++;
    }
    deepest = Math.max(deepest, level - 1);
  }
  return deepest;
}

function count(shape: PerfShape, type: string): number {
  const doc = perfDocument({ nodes: 2_000, artboards: 4, shape, seed: 1, images: IMAGES });
  return Object.values(doc.nodes).filter((node) => node.type === type).length;
}

function shadows(shape: PerfShape): number {
  const doc = perfDocument({ nodes: 2_000, artboards: 4, shape, seed: 1 });
  return Object.values(doc.nodes).filter((node) => "box-shadow" in node.styles).length;
}

describe("perf test files", () => {
  for (const spec of PERF_FILES) {
    test(`${spec.name}: valid, with exactly its nodes and artboards`, () => {
      const doc = perfDocument({ ...spec, images: IMAGES });
      // Through JSON, as a file is read.
      const checked = validateDocument(JSON.parse(serializeDocument(doc)));
      expect(checked.ok ? [] : checked.errors.slice(0, 3)).toEqual([]);
      expect(Object.keys(doc.nodes).length).toBe(spec.nodes);
      const [page] = getPages(doc);
      const artboards = Object.values(doc.relations).filter((relation) => relation.parent === page);
      expect(artboards.length).toBe(spec.artboards);
    });
  }

  test("the same options give the same document; another seed, another one", () => {
    const spec = { nodes: 500, artboards: 5, shape: "mixed", seed: 42 } as const;
    expect(serializeDocument(perfDocument(spec))).toBe(serializeDocument(perfDocument(spec)));
    expect(serializeDocument(perfDocument({ ...spec, seed: 43 }))).not.toBe(
      serializeDocument(perfDocument(spec)),
    );
  });

  test("each shape tilts the mix as it says", () => {
    expect(count("images", "Image")).toBeGreaterThan(500);
    expect(count("mixed", "Image")).toBe(0);
    expect(count("text", "Text")).toBeGreaterThan(1_500);
    expect(shadows("shadows")).toBeGreaterThan(5 * shadows("mixed"));
    const deep = perfDocument({ nodes: 2_000, artboards: 4, shape: "deep", seed: 1 });
    const mixed = perfDocument({ nodes: 2_000, artboards: 4, shape: "mixed", seed: 1 });
    expect(depth(deep)).toBeGreaterThan(3 * depth(mixed));
  });

  test("refuses what it cannot build", () => {
    expect(() => perfDocument({ nodes: 3, artboards: 4, shape: "mixed", seed: 1 })).toThrow();
    expect(() => perfDocument({ nodes: 10, artboards: 0, shape: "mixed", seed: 1 })).toThrow();
    expect(() => perfDocument({ nodes: 10, artboards: 1, shape: "images", seed: 1 })).toThrow();
  });
});
