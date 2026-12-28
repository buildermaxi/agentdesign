import {
  type AssetStore,
  decodeDataUrl,
  type ImageFailure,
  imageFailure,
  MAX_IMAGE_BYTES,
  readImageSource,
  tooLarge,
} from "@opendesign/mcp";
import { type LookupAddress, promises as dns } from "node:dns";
import { constants } from "node:fs";
import * as fs from "node:fs/promises";
import * as http from "node:http";
import * as https from "node:https";
import type { LookupFunction } from "node:net";
import { join } from "node:path";
import { type AddressRule, refusedAddress } from "./address-rule.ts";
import { errorMessage } from "./atomic-write.ts";
import type { ImageLibrary } from "./image-library.ts";

/** The longest a download may take, redirects and body included. */
export const DOWNLOAD_TIMEOUT_MS = 30_000;
/** The most redirects a download follows. */
export const MAX_REDIRECTS = 5;
const NO_FILES =
  "The server reads no file: give an `https` or `data:` URL, or upload the file to the project and " +
  "use the `src` that answers.";

export type ImageImportOptions = {
  library: ImageLibrary;
  /** agentdesign's, told to the servers downloaded from. */
  version: string;
  /** The addresses nothing is downloaded from. Defaults to `refusedAddress`. */
  refuses?: AddressRule;
  /** Whether a file of this machine is a source. For a host others reach it is not, whatever is there. */
  files?: boolean;
  /** The largest image taken, under `MAX_IMAGE_BYTES`. */
  maxBytes?: number;
  timeoutMs?: number;
  maxRedirects?: number;
  /** Resolves host names; tests give their own. Every address it gives is checked. */
  resolveHost?: ResolveHost;
};

/** What every download is held to. */
type DownloadRules = {
  timeoutMs: number;
  maxRedirects: number;
  lookup: LookupFunction;
  refuses: AddressRule;
  /**
   * The app and its version, nothing about the user. Some servers (Wikimedia among them) refuse a
   * request without one.
   */
  userAgent: string;
};

/** Every address of a host name. */
export type ResolveHost = (hostname: string) => Promise<LookupAddress[]>;

const systemResolveHost: ResolveHost = (hostname) =>
  dns.lookup(hostname, { all: true, verbatim: true });

/**
 * The `AssetStore` over `library`: reads a source (downloaded, decoded, or read from disk) and adds its bytes to `library`. Every failure is a result with a reason, never an
 * exception.
 */
export function createImageImport(options: ImageImportOptions): AssetStore {
  const { library, files = true, refuses = refusedAddress } = options;
  const most = Math.min(options.maxBytes ?? MAX_IMAGE_BYTES, MAX_IMAGE_BYTES);
  const rules: DownloadRules = {
    timeoutMs: options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS,
    maxRedirects: options.maxRedirects ?? MAX_REDIRECTS,
    lookup: checkedLookup(options.resolveHost ?? systemResolveHost, refuses),
    refuses,
    userAgent: `agentdesign/${options.version}`,
  };
  /** The files found whole, by hash: their size and time when they were. */
  const checked = new Map<string, string>();
  return {
    async add(source, { origin, maxBytes, allowed }) {
      const limit = Math.min(maxBytes ?? most, most);
      // Where no file is taken, HTML is told so as any call: not to give it in another one.
      const read = readImageSource(source, files ? origin : "request");
      if ("ok" in read) return read;
      const ended = () =>
        allowed?.() === false
          ? imageFailure("not-allowed", "Your access ended: the image was not added.")
          : undefined;
      const late = ended();
      if (late !== undefined) return late;
      let bytes: Uint8Array | ImageFailure;
      if (read.kind === "data") {
        bytes = decodeDataUrl(read.url, limit);
      } else if (read.kind === "file") {
        // Said before anything is looked at: whether the file is there is not told either.
        if (!files) return imageFailure("not-allowed", NO_FILES);
        bytes = await readImageFile(read.path, limit);
      } else bytes = await download(read.url, limit, rules);
      if ("ok" in bytes) return bytes;
      const refused = ended();
      if (refused !== undefined) return { ...refused, bytes: bytes.byteLength };
      const added = await library.add(bytes, limit);
      return added.ok ? added : { ...added, bytes: bytes.byteLength };
    },
    // The index may outlive a file deleted or damaged since: the file is read and checked against
    // its hash, as the asset handler does, again only once it changed (its size or its time).
    async has(hash) {
      if (library.get(hash) === undefined) return false;
      let stamp: string;
      try {
        const stats = await fs.stat(join(library.folder, hash));
        if (!stats.isFile()) return false;
        stamp = `${stats.size} ${stats.mtimeMs}`;
      } catch {
        return false;
      }
      if (checked.get(hash) === stamp) return true;
      const held = (await library.read(hash)) !== null;
      if (held) checked.set(hash, stamp);
      else checked.delete(hash);
      return held;
    },
  };
}

async function readImageFile(path: string, limit: number): Promise<Uint8Array | ImageFailure> {
  let handle: fs.FileHandle;
  try {
    // A pipe or a device is refused before it is opened: opening a pipe waits for a writer. The
    // descriptor is checked again below, and opened without blocking where the system can.
    if (!(await fs.stat(path)).isFile()) {
      return imageFailure("unreachable", `\`${path}\` is not a file.`);
    }
    handle = await fs.open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  } catch (error) {
    return imageFailure("unreachable", `\`${path}\` cannot be read: ${errorMessage(error)}`);
  }
  try {
    const stats = await handle.stat();
    // Not a device or a pipe, which could be endless.
    if (!stats.isFile()) return imageFailure("unreachable", `\`${path}\` is not a file.`);
    if (stats.size > limit) return tooLarge(limit);
    return new Uint8Array(await handle.readFile());
  } catch (error) {
    return imageFailure("unreachable", `\`${path}\` cannot be read: ${errorMessage(error)}`);
  } finally {
    await handle.close().catch(() => undefined);
  }
}

/** An address refused by `refusedAddress`, found while connecting. */
class RefusedAddressError extends Error {}

/**
 * The `lookup` of every connection: resolves with `resolveHost`, and refuses a host name when any of
 * its addresses is one `refuses` refuses. The connection then goes to an address checked
 * here, so a name that resolves differently later cannot slip past.
 */
function checkedLookup(resolveHost: ResolveHost, refuses: AddressRule): LookupFunction {
  return (hostname, options, callback) => {
    const fail = (error: Error) => callback(error, "", 0);
    resolveHost(hostname).then((all) => {
      const family =
        options.family === 4 || options.family === "IPv4"
          ? 4
          : options.family === 6 || options.family === "IPv6"
            ? 6
            : 0;
      const addresses = family === 0 ? all : all.filter((entry) => entry.family === family);
      for (const { address } of addresses) {
        const refused = refuses(address);
        if (refused !== null) {
          fail(new RefusedAddressError(`\`${hostname}\` resolves to ${refused}.`));
          return;
        }
      }
      const first = addresses[0];
      if (first === undefined) fail(new Error(`\`${hostname}\` has no address.`));
      else if (options.all === true) callback(null, addresses);
      else callback(null, first.address, first.family);
    }, fail);
  };
}

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

/**
 * Downloads `start`, following at most `maxRedirects` redirects to `http(s)` URLs, each address
 * checked again. The body is cut as soon as it passes `limit`; the whole download, redirects
 * included, ends at `timeoutMs`.
 */
async function download(
  start: URL,
  limit: number,
  rules: DownloadRules,
): Promise<Uint8Array | ImageFailure> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), rules.timeoutMs);
  try {
    let url = start;
    for (let redirects = 0; ; redirects++) {
      const refused = rules.refuses(url.hostname);
      if (refused !== null) {
        return imageFailure("not-allowed", `\`${url.href}\` is ${refused}: not downloaded.`);
      }
      // oxlint-disable-next-line no-await-in-loop -- each redirect depends on the previous answer
      const response = await get(url, rules, controller.signal);
      if ("ok" in response) return response;
      const location = response.headers.location;
      if (REDIRECTS.has(response.statusCode ?? 0) && location !== undefined) {
        response.destroy();
        if (redirects >= rules.maxRedirects) {
          return imageFailure(
            "too-many-redirects",
            `\`${start.href}\` redirects more than ${rules.maxRedirects} times.`,
          );
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          return imageFailure("unreachable", `\`${url.href}\` redirects to an invalid URL.`);
        }
        if (next.protocol !== "http:" && next.protocol !== "https:") {
          return imageFailure("not-allowed", `\`${url.href}\` redirects to \`${next.protocol}\`.`);
        }
        url = next;
        continue;
      }
      if (response.statusCode !== 200) {
        response.destroy();
        return imageFailure(
          "unreachable",
          `\`${url.href}\` answered HTTP ${response.statusCode ?? "?"}.`,
        );
      }
      // oxlint-disable-next-line no-await-in-loop -- the loop ends here: this is the last answer
      return await readBody(response, limit, controller.signal);
    }
  } finally {
    clearTimeout(timer);
  }
}

function timeout(signal: AbortSignal): ImageFailure | null {
  return signal.aborted ? imageFailure("timeout", "The download took too long.") : null;
}

function get(
  url: URL,
  { lookup, userAgent }: DownloadRules,
  signal: AbortSignal,
): Promise<http.IncomingMessage | ImageFailure> {
  return new Promise((resolve) => {
    const client = url.protocol === "https:" ? https : http;
    let request: http.ClientRequest;
    try {
      request = client.request(url, {
        method: "GET",
        lookup,
        signal,
        // No pooled socket left behind once the image is read.
        agent: false,
        headers: { accept: "image/*", "accept-encoding": "identity", "user-agent": userAgent },
      });
    } catch (error) {
      resolve(imageFailure("unreachable", `\`${url.href}\`: ${errorMessage(error)}`));
      return;
    }
    request.once("response", resolve);
    request.once("error", (error) => {
      if (error instanceof RefusedAddressError) {
        resolve(imageFailure("not-allowed", `${error.message} Not downloaded.`));
        return;
      }
      resolve(
        timeout(signal) ??
          imageFailure("unreachable", `\`${url.href}\` cannot be reached: ${error.message}`),
      );
    });
    request.end();
  });
}

function readBody(
  response: http.IncomingMessage,
  limit: number,
  signal: AbortSignal,
): Promise<Uint8Array | ImageFailure> {
  const declared = Number(response.headers["content-length"]);
  if (Number.isFinite(declared) && declared > limit) {
    response.destroy();
    return Promise.resolve(tooLarge(limit));
  }
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    response.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        response.destroy();
        resolve({ ...tooLarge(limit), bytes: size });
        return;
      }
      chunks.push(chunk);
    });
    // A download that stops still read `size` bytes: they count against a call's budget.
    const cut = (failure: ImageFailure) =>
      resolve({ ...(timeout(signal) ?? failure), bytes: size });
    response.once("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
    response.once("error", (error) => {
      cut(imageFailure("unreachable", `The download failed: ${error.message}`));
    });
    response.once("close", () => {
      if (!response.complete) cut(imageFailure("unreachable", "The download was cut."));
    });
  });
}
