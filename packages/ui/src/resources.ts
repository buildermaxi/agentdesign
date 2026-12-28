import {
  assetHash,
  FONT_FACE_URL,
  fontPath,
  libraryImagePath,
  locateUrls,
  type Styles,
  thumbnailPath,
  URL_PROPERTY,
} from "@opendesign/core";

/**
 * Where the page loads images and fonts from (#266), by their hash. The document keeps its
 * `asset://` references whatever these are: only the elements of the scene get an address, which
 * may hold a credential of this view. An address has no quote, space or parenthesis: it may stand
 * in a `url()` with no quotes.
 */
export type ResourceUrls = {
  /** An image the open document uses. */
  image(hash: string): string;
  /** An image of the Library screen. */
  libraryImage(hash: string): string;
  /** The thumbnail of a design, by the hash of its file. */
  thumbnail(hash: string): string;
  /** A downloaded font file. */
  font(hash: string): string;
};

/**
 * What the page asks its server for, in a browser and in the app alike. An image of a document has
 * an address per view (`imagePath`), which who follows it knows: here, it stays the reference.
 */
export const SERVER_RESOURCES: ResourceUrls = resourcesAt("");

/** The same, of a server whose addresses begin with `base`. */
export function resourcesAt(base: string): ResourceUrls {
  return {
    image: (hash) => `asset://${hash}`,
    libraryImage: (hash) => base + libraryImagePath(hash),
    thumbnail: (hash) => base + thumbnailPath(hash),
    font: (hash) => base + fontPath(hash),
  };
}

/** The address of the image `reference` (`asset://<hash>`); any other source is itself. */
export function imageUrl(urls: ResourceUrls, reference: string): string {
  const hash = assetHash(reference);
  return hash === undefined ? reference : urls.image(hash);
}

/**
 * `styles` with the address of each image they name, however its `url()` is written; themselves
 * when they name none. The rest stays as it is, quotes included.
 */
export function stylesWithUrls(urls: ResourceUrls, styles: Styles): Styles {
  const value = styles[URL_PROPERTY];
  if (value === undefined || !/url\(/i.test(value)) return styles;
  let shown = "";
  let from = 0;
  for (const { url, start, end } of locateUrls(value, () => false)) {
    const address = imageUrl(urls, url);
    if (address === url) continue;
    const written = value.slice(start, end);
    // Its reference may hold an escape: it is then written anew.
    const changed = written.includes(url) ? written.replace(url, address) : `url("${address}")`;
    shown += value.slice(from, start) + changed;
    from = end;
  }
  return from === 0 ? styles : { ...styles, [URL_PROPERTY]: shown + value.slice(from) };
}

/** The address of a face's file, whose source is `font://<hash>`. */
export function fontUrl(urls: ResourceUrls, source: string): string {
  const hash = FONT_FACE_URL.exec(source)?.[1];
  return hash === undefined ? source : urls.font(hash);
}
