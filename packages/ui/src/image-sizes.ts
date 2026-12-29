import type { Timers } from "@opendesign/core";

/** The natural size of an image, in px. */
export type ImageSize = { width: number; height: number };

/** Reads the natural size of the image at an address, `null` when none loads from it. */
export type ReadImageSize = (address: string) => Promise<ImageSize | null>;

/** How long images are waited for before what needs their size goes on without it. */
export const IMAGE_SIZE_WAIT_MS = 5000;

/**
 * The natural sizes of images by their reference, which names their bytes: once read, a size holds.
 * An image just added loads in the canvas only once the document that shows it is saved, too late to
 * know how wide its artboard is.
 */
export type ImageSizes = {
  get(src: string): ImageSize | undefined;
  /**
   * Reads those of `images`, each at the first of its addresses that has it, for no longer than
   * `IMAGE_SIZE_WAIT_MS`: one that is late is still kept once it comes.
   */
  read(images: ReadonlyMap<string, readonly string[]>): Promise<void>;
};

export function createImageSizes(timers: Timers, readSize: ReadImageSize): ImageSizes {
  const sizes = new Map<string, ImageSize>();

  async function readOne(src: string, addresses: readonly string[]): Promise<void> {
    for (const address of addresses) {
      // oxlint-disable-next-line no-await-in-loop -- the next address only when this one has nothing
      const size = await readSize(address);
      if (size === null) continue;
      sizes.set(src, size);
      return;
    }
  }

  return {
    get: (src) => sizes.get(src),
    async read(images) {
      const reading = Array.from(images, ([src, addresses]) => readOne(src, addresses));
      let timer: unknown;
      const late = new Promise<void>((resolve) => {
        timer = timers.setTimeout(resolve, IMAGE_SIZE_WAIT_MS);
      });
      await Promise.race([Promise.all(reading), late]);
      timers.clearTimeout(timer);
    },
  };
}

/** Reads it as the DOM of `dom` loads the image. */
export function domImageSize(dom: Document): ReadImageSize {
  return (address) =>
    new Promise((resolve) => {
      const image = dom.createElement("img");
      image.addEventListener("load", () => {
        const { naturalWidth: width, naturalHeight: height } = image;
        resolve(width > 0 && height > 0 ? { width, height } : null);
      });
      image.addEventListener("error", () => resolve(null));
      image.src = address;
    });
}

/**
 * An element that lays out as `image` will once it is loaded: a replaced element of the same styles
 * and of that natural size, which needs nothing to load.
 */
export function imageStandIn(image: Element, { width, height }: ImageSize): HTMLCanvasElement {
  const standIn = image.ownerDocument.createElement("canvas");
  standIn.width = width;
  standIn.height = height;
  standIn.setAttribute("style", image.getAttribute("style") ?? "");
  return standIn;
}
