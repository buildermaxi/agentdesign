import { isAssetReference } from "./asset-reference.ts";
import { listUrls, URL_PROPERTY } from "./css-values.ts";
import type { Document, Node } from "./document.ts";

export { assetHash, isAssetReference } from "./asset-reference.ts";

/**
 * Every asset reference a document uses, each once, sorted: the one function that says which
 * images of the library a document needs. Reads the `src` of every Image node, and the
 * `url(asset://…)` of every `background-image` style (a token never holds one).
 */
export function listAssetReferences(doc: Document): string[] {
  const references = new Set<string>();
  for (const node of Object.values(doc.nodes)) {
    if (node.type === "Image") references.add(node.src);
    for (const url of backgroundAssetReferences(node)) references.add(url);
  }
  return [...references].toSorted();
}

/** The `url(asset://…)` of a node's `background-image` style, in order. */
export function backgroundAssetReferences(node: Node): string[] {
  const background = node.styles[URL_PROPERTY];
  return background === undefined ? [] : listUrls(background).filter(isAssetReference);
}
