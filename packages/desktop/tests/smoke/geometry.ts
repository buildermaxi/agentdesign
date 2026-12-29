// The document whose boxes two groups of checks measure, each from a file of its own: a group never
// needs another to have run.

import type { Document } from "@opendesign/core";
import { writeDocument } from "./harness.ts";

/** An image the library does not hold. */
const MISSING_ASSET = `asset://${"0f".repeat(32)}`;

/**
 * Writes at `path`: percentages, flex items, absolute nodes, wrapping text, overflows, clipping, and
 * sized images whose file is missing.
 */
export async function writeGeometry(path: string): Promise<Document> {
  return writeDocument(path, (exec) => {
    const { pageId } = exec("createPage", { name: "Geometry" });
    const first = exec("createArtboard", { pageId, name: "A", width: 390, height: 300 })
      .nodeId as string;
    exec("insertHtml", {
      parent: first,
      html:
        `<div style="width: 50%; height: 25%; background-color: #ff0000"></div>` +
        `<div style="position: relative; padding: 10px; height: 60px">` +
        `<div style="position: absolute; top: 5px; right: 10px; width: 40px; height: 20px"></div>` +
        `<p style="margin: 0">Text in a relative box that wraps over a few lines, maybe.</p></div>` +
        `<div style="width: 600px; height: 40px; background-color: #00ff00">Overflowing</div>` +
        `<div style="display: flex; column-gap: 8px; padding: 4px">` +
        `<div style="flex-grow: 1; height: 10px"></div><div style="flex-grow: 2; height: 10px"></div></div>`,
    });
    const second = exec("createArtboard", { pageId, name: "B", width: 200, height: 200 })
      .nodeId as string;
    exec("setStyles", {
      nodeIds: [second],
      declarations: [
        { property: "position", value: "relative" },
        { property: "overflow", value: "hidden" },
      ],
    });
    exec("insertHtml", {
      parent: second,
      html:
        `<div style="position: absolute; left: 20px; bottom: 10px; width: 30%; height: 50%"></div>` +
        `<div style="height: 400px; width: 120%"><span>Clipped</span></div>`,
    });
    // A sized Image between two frames, its source missing from the library.
    const third = exec("createArtboard", { pageId, name: "C", width: 300, height: 200 })
      .nodeId as string;
    exec("insertHtml", {
      parent: third,
      html:
        `<div style="height: 30px; background-color: #0000ff"></div>` +
        `<img src="${MISSING_ASSET}" style="width: 120px; height: 80px; margin-left: 10px; ` +
        `object-fit: cover">` +
        `<div style="height: 20px; background-color: #ff00ff"></div>` +
        // Two sized images in a flex row too narrow for them: they shrink as in the export.
        `<div style="display: flex; column-gap: 8px; width: 150px">` +
        `<img src="${MISSING_ASSET}" style="width: 100px; height: 60px">` +
        `<img src="${MISSING_ASSET}" style="width: 100px; height: 60px"></div>`,
    });
  });
}
