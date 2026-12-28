import { createDocument, createSession, serializeDocument } from "@opendesign/core";
import { sha256 } from "@opendesign/mcp";
import * as fs from "node:fs/promises";
import { join } from "node:path";

const IMAGES = join(import.meta.dir, "../../core/tests/fixtures/images");

/** The bytes of a fixture image, and their hash. */
export async function image(name: string): Promise<{ bytes: Uint8Array; hash: string }> {
  const bytes = new Uint8Array(await fs.readFile(join(IMAGES, name)));
  return { bytes, hash: sha256(bytes) };
}

/**
 * A design whose one artboard holds an `Image` of each of `images`, and a box with each of
 * `backgrounds` as its `background-image`, then `more`.
 */
export function designWith(
  images: readonly string[],
  backgrounds: readonly string[] = [],
  more = "",
): string {
  const doc = createDocument();
  const session = createSession({ document: doc, sessionSuffix: "l" });
  const run = (name: string, input: unknown) => {
    const result = session.execute(name, input, { author: { kind: "human" }, time: 0 });
    if (!result.ok) throw new Error(result.message);
    return result.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "P" });
  const board = run("createArtboard", { pageId, name: "B", width: 100, height: 100 }).nodeId;
  const html = [
    ...images.map((hash) => `<img src="asset://${hash}" style="width: 10px; height: 10px">`),
    ...backgrounds.map(
      (hash) =>
        `<div style="width: 10px; height: 10px; background-image: url(asset://${hash})"></div>`,
    ),
    more,
  ].join("");
  if (html !== "") run("insertHtml", { parent: board, html });
  return serializeDocument(session.document);
}
