/**
 * References into the local image library: `asset://` followed by the SHA-256 of the image's bytes,
 * as 64 lowercase hexadecimal characters. The format is the contract with the library (`desktop`),
 * which serves these references to the canvas: change both together.
 */
const ASSET_REFERENCE = /^asset:\/\/([0-9a-f]{64})$/;

/** True for `asset://<sha256>`, exactly: lowercase hexadecimal, nothing before or after. */
export function isAssetReference(value: unknown): value is string {
  return typeof value === "string" && ASSET_REFERENCE.test(value);
}

/** The SHA-256 a reference names, or `undefined` when `value` is not an asset reference. */
export function assetHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return ASSET_REFERENCE.exec(value)?.[1];
}
