import type { RenderResources } from "@opendesign/server";

/** Images of the library are served as `asset://<sha256>` to the render window alone. */
export const ASSET_SCHEME = "asset";
const ASSET_URL = /^asset:\/\/([0-9a-f]{64})$/;

export function notFound(): Response {
  return new Response("Not found", { status: 404 });
}

/**
 * The handler of `asset://<sha256>` for `protocol.handle`: `GET` only, a lowercase hash only, with
 * the type its bytes say, and cached for good (the same URL is always the same bytes). Anything else
 * is a 404.
 */
export function assetHandler(
  resources: Pick<RenderResources, "image">,
): (request: Request) => Promise<Response> {
  return async (request) => {
    if (request.method !== "GET") return notFound();
    const hash = ASSET_URL.exec(request.url)?.[1];
    // Checked against its hash: damaged bytes are never served, let alone cached for good.
    const image = hash === undefined ? null : await resources.image(hash);
    if (image === null) return notFound();
    return new Response(new Uint8Array(image.bytes), {
      headers: {
        "content-type": image.type,
        "x-content-type-options": "nosniff",
        "cache-control": "public, max-age=31536000, immutable",
      },
    });
  };
}
