import * as fs from "node:fs/promises";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { errorMessage, temporaryFor } from "./atomic-write.ts";

/**
 * The zip container of bundles (#71), written by hand: the
 * few lines of the format a bundle needs, no dependency. Entries are STORED or DEFLATE, never
 * encrypted, never zip64. Read as outside input: every offset and size is checked against the
 * file before anything is read, and an entry is inflated with its declared size as the limit.
 */

const LOCAL_HEADER = 0x04034b50;
const CENTRAL_HEADER = 0x02014b50;
const END_OF_CENTRAL = 0x06054b50;
const LOCAL_HEADER_BYTES = 30;
const CENTRAL_HEADER_BYTES = 46;
const END_BYTES = 22;
/** The most one central directory header holds: its fields, a name, an extra field and a comment. */
const MAX_CENTRAL_HEADER_BYTES = CENTRAL_HEADER_BYTES + 3 * 0xffff;
const MAX_COMMENT_BYTES = 0xffff;
/** The largest offset or size a zip without zip64 holds. */
const MAX_U32 = 0xffffffff;
const STORED = 0;
const DEFLATE = 8;
/** Version 2.0: DEFLATE, folders. */
const VERSION = 20;
/** General purpose flags: encrypted (bit 0), data descriptor (bit 3), strong encryption (bit 6), UTF-8 names (bit 11). */
const FLAG_ENCRYPTED = 0x0001;
const FLAG_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTION = 0x0040;
const FLAG_UTF8 = 0x0800;
/** 1980-01-01 00:00, the earliest DOS date: entries carry no date, so a bundle is the same bytes each time. */
const DOS_DATE = (0 << 9) | (1 << 5) | 1;
const DOS_TIME = 0;

const inflateRaw = promisify(zlib.inflateRaw);
const deflateRaw = promisify(zlib.deflateRaw);

export type ZipFailureReason = "unreadable" | "invalid-zip" | "unsupported" | "too-large";
export type ZipFailure = { ok: false; reason: ZipFailureReason; message: string };

function failure(reason: ZipFailureReason, message: string): ZipFailure {
  return { ok: false, reason, message };
}

/** One entry, as the central directory describes it and its local header confirms. */
export type ZipEntry = {
  readonly name: string;
  readonly method: typeof STORED | typeof DEFLATE;
  readonly crc32: number;
  readonly compressedSize: number;
  /** Its size once inflated. */
  readonly size: number;
  /** Where its data starts in the file. */
  readonly dataOffset: number;
};

export type ZipLimits = {
  /** The most bytes the zip file may hold. */
  maxFileBytes: number;
  /** The most entries. */
  maxEntries: number;
  /** The most bytes of all entries once inflated. */
  maxTotalBytes: number;
};

export type ZipReader = {
  readonly entries: readonly ZipEntry[];
  /**
   * The bytes of `entry`, inflated, checked against its size and CRC-32. Refused (`too-large`) past
   * `maxBytes` before anything is read or inflated.
   */
  read(entry: ZipEntry, maxBytes: number): Promise<{ ok: true; bytes: Uint8Array } | ZipFailure>;
  close(): Promise<void>;
};

/**
 * Opens the zip at `path` and checks its structure: the end record, the central directory and
 * each entry's local header, all within the file and within `limits`, no two entries overlapping,
 * no name twice. Nothing is inflated yet. Never throws.
 */
export async function openZip(
  path: string,
  limits: ZipLimits,
): Promise<{ ok: true; zip: ZipReader } | ZipFailure> {
  let handle: fs.FileHandle;
  try {
    handle = await fs.open(path, "r");
  } catch (error) {
    return failure("unreadable", `Could not open the file: ${errorMessage(error)}`);
  }
  try {
    const result = await readStructure(handle, limits);
    if (!result.ok) {
      await handle.close().catch(() => undefined);
      return result;
    }
    return { ok: true, zip: reader(handle, result.entries) };
  } catch (error) {
    await handle.close().catch(() => undefined);
    return failure("unreadable", `Could not read the file: ${errorMessage(error)}`);
  }
}

async function readAt(handle: fs.FileHandle, offset: number, length: number): Promise<Uint8Array> {
  const bytes = new Uint8Array(length);
  let done = 0;
  while (done < length) {
    // oxlint-disable-next-line no-await-in-loop -- a short read continues where it stopped
    const { bytesRead } = await handle.read(bytes, done, length - done, offset + done);
    if (bytesRead === 0) throw new Error("the file ended early");
    done += bytesRead;
  }
  return bytes;
}

async function readStructure(
  handle: fs.FileHandle,
  limits: ZipLimits,
): Promise<{ ok: true; entries: ZipEntry[] } | ZipFailure> {
  const stats = await handle.stat();
  if (!stats.isFile()) return failure("unreadable", "It is not a file.");
  const fileBytes = stats.size;
  if (fileBytes > limits.maxFileBytes) {
    return failure("too-large", `The file holds ${fileBytes} bytes, past ${limits.maxFileBytes}.`);
  }
  if (fileBytes < END_BYTES) return failure("invalid-zip", "It is no zip file: too short.");

  // The end record is the last thing in the file, followed only by its comment.
  const tailBytes = Math.min(fileBytes, END_BYTES + MAX_COMMENT_BYTES);
  const tailStart = fileBytes - tailBytes;
  const tail = await readAt(handle, tailStart, tailBytes);
  const tailView = view(tail);
  let end = -1;
  for (let at = tailBytes - END_BYTES; at >= 0; at--) {
    if (tailView.getUint32(at, true) !== END_OF_CENTRAL) continue;
    // Its comment must reach the end of the file exactly: anything else is no end record.
    if (at + END_BYTES + tailView.getUint16(at + 20, true) === tailBytes) {
      end = at;
      break;
    }
  }
  if (end < 0) return failure("invalid-zip", "It is no zip file: no end of central directory.");
  const disk = tailView.getUint16(end + 4, true);
  const centralDisk = tailView.getUint16(end + 6, true);
  const entriesHere = tailView.getUint16(end + 8, true);
  const entryCount = tailView.getUint16(end + 10, true);
  const centralBytes = tailView.getUint32(end + 12, true);
  const centralOffset = tailView.getUint32(end + 16, true);
  if (entryCount === 0xffff || centralBytes === MAX_U32 || centralOffset === MAX_U32) {
    return failure("unsupported", "Zip64 archives are not supported.");
  }
  if (disk !== 0 || centralDisk !== 0 || entriesHere !== entryCount) {
    return failure("unsupported", "Archives split over several files are not supported.");
  }
  if (entryCount > limits.maxEntries) {
    return failure("too-large", `It holds ${entryCount} entries, past ${limits.maxEntries}.`);
  }
  const endOffset = tailStart + end;
  if (centralOffset + centralBytes > endOffset) {
    return failure("invalid-zip", "The central directory lies outside the file.");
  }
  // Read in one piece: never more than its entries can hold, whatever the file's size.
  if (centralBytes > entryCount * MAX_CENTRAL_HEADER_BYTES) {
    return failure("invalid-zip", "The central directory is larger than its entries can be.");
  }

  const central = await readAt(handle, centralOffset, centralBytes);
  const centralView = view(central);
  const entries: ZipEntry[] = [];
  const names = new Set<string>();
  /** Each entry's span in the file, from its local header to the end of its data. */
  const spans: [number, number][] = [];
  let total = 0;
  let at = 0;
  for (let index = 0; index < entryCount; index++) {
    if (at + CENTRAL_HEADER_BYTES > centralBytes) {
      return failure("invalid-zip", "The central directory ends early.");
    }
    if (centralView.getUint32(at, true) !== CENTRAL_HEADER) {
      return failure("invalid-zip", "The central directory is damaged.");
    }
    const flags = centralView.getUint16(at + 8, true);
    const method = centralView.getUint16(at + 10, true);
    const crc32 = centralView.getUint32(at + 16, true);
    const compressedSize = centralView.getUint32(at + 20, true);
    const size = centralView.getUint32(at + 24, true);
    const nameBytes = centralView.getUint16(at + 28, true);
    const extraBytes = centralView.getUint16(at + 30, true);
    const commentBytes = centralView.getUint16(at + 32, true);
    const diskStart = centralView.getUint16(at + 34, true);
    const localOffset = centralView.getUint32(at + 42, true);
    const next = at + CENTRAL_HEADER_BYTES + nameBytes + extraBytes + commentBytes;
    if (next > centralBytes) return failure("invalid-zip", "The central directory ends early.");
    const rawName = central.subarray(
      at + CENTRAL_HEADER_BYTES,
      at + CENTRAL_HEADER_BYTES + nameBytes,
    );
    at = next;

    if (compressedSize === MAX_U32 || size === MAX_U32 || localOffset === MAX_U32) {
      return failure("unsupported", "Zip64 entries are not supported.");
    }
    if ((flags & (FLAG_ENCRYPTED | FLAG_STRONG_ENCRYPTION)) !== 0) {
      return failure("unsupported", "Encrypted entries are not supported.");
    }
    if (method !== STORED && method !== DEFLATE) {
      return failure("unsupported", `Compression method ${method} is not supported.`);
    }
    if (diskStart !== 0) return failure("unsupported", "Split archives are not supported.");
    const name = decodeName(rawName);
    if (name === null) return failure("invalid-zip", "An entry's name is not valid UTF-8.");
    if (names.has(name)) return failure("invalid-zip", `The entry ${name} appears twice.`);
    names.add(name);
    if (method === STORED && compressedSize !== size) {
      return failure("invalid-zip", `The stored entry ${name} has two sizes.`);
    }
    total += size;
    if (total > limits.maxTotalBytes) {
      return failure("too-large", `Its entries hold more than ${limits.maxTotalBytes} bytes.`);
    }

    // The local header, before the data: the same name, and sizes that agree.
    if (localOffset + LOCAL_HEADER_BYTES > centralOffset) {
      return failure("invalid-zip", `The entry ${name} lies outside the file's data.`);
    }
    // oxlint-disable-next-line no-await-in-loop -- one small header after the other
    const local = await readAt(handle, localOffset, LOCAL_HEADER_BYTES);
    const localView = view(local);
    if (localView.getUint32(0, true) !== LOCAL_HEADER) {
      return failure("invalid-zip", `The entry ${name} has no local header.`);
    }
    const localFlags = localView.getUint16(6, true);
    if (localView.getUint16(8, true) !== method || (localFlags & FLAG_ENCRYPTED) !== 0) {
      return failure("invalid-zip", `The entry ${name}'s headers disagree.`);
    }
    // With a data descriptor, the local header's sizes are zero: the central directory's count.
    if ((localFlags & FLAG_DESCRIPTOR) === 0) {
      const agree =
        localView.getUint32(14, true) === crc32 &&
        localView.getUint32(18, true) === compressedSize &&
        localView.getUint32(22, true) === size;
      if (!agree) return failure("invalid-zip", `The entry ${name}'s headers disagree.`);
    }
    const localNameBytes = localView.getUint16(26, true);
    const localExtraBytes = localView.getUint16(28, true);
    if (localNameBytes !== nameBytes) {
      return failure("invalid-zip", `The entry ${name}'s headers disagree.`);
    }
    const dataOffset = localOffset + LOCAL_HEADER_BYTES + localNameBytes + localExtraBytes;
    const dataEnd = dataOffset + compressedSize;
    if (dataEnd > centralOffset) {
      return failure("invalid-zip", `The entry ${name} lies outside the file's data.`);
    }
    // oxlint-disable-next-line no-await-in-loop -- one small header after the other
    const localName = await readAt(handle, localOffset + LOCAL_HEADER_BYTES, localNameBytes);
    if (!sameBytes(localName, rawName)) {
      return failure("invalid-zip", `The entry ${name}'s headers disagree.`);
    }
    spans.push([localOffset, dataEnd]);
    entries.push({ name, method, crc32, compressedSize, size, dataOffset });
  }
  if (at !== centralBytes) return failure("invalid-zip", "The central directory is damaged.");
  // No two entries share bytes: a small file cannot pass for many large entries.
  spans.sort((a, b) => a[0] - b[0]);
  for (let index = 1; index < spans.length; index++) {
    if ((spans[index] as [number, number])[0] < (spans[index - 1] as [number, number])[1]) {
      return failure("invalid-zip", "Two entries overlap.");
    }
  }
  return { ok: true, entries };
}

function reader(handle: fs.FileHandle, entries: ZipEntry[]): ZipReader {
  return {
    entries,
    async read(entry, maxBytes) {
      if (entry.size > maxBytes) {
        return failure(
          "too-large",
          `The entry ${entry.name} holds ${entry.size} bytes, past ${maxBytes}.`,
        );
      }
      // DEFLATE grows incompressible data by a few bytes per 16 KiB block, never by 1 %.
      const maxCompressed =
        entry.method === STORED ? entry.size : entry.size + entry.size / 100 + 1024;
      if (entry.compressedSize > maxCompressed) {
        return failure(
          "invalid-zip",
          `The entry ${entry.name} is larger compressed than it can be.`,
        );
      }
      let bytes: Uint8Array;
      try {
        const raw = await readAt(handle, entry.dataOffset, entry.compressedSize);
        bytes =
          entry.method === STORED
            ? raw
            : new Uint8Array(await inflateRaw(raw, { maxOutputLength: Math.max(entry.size, 1) }));
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          return failure("invalid-zip", `The entry ${entry.name} inflates past its size.`);
        }
        return failure(
          "invalid-zip",
          `The entry ${entry.name} cannot be read: ${errorMessage(error)}`,
        );
      }
      if (bytes.byteLength !== entry.size || zlib.crc32(bytes) !== entry.crc32) {
        return failure("invalid-zip", `The entry ${entry.name} is damaged.`);
      }
      return { ok: true, bytes };
    },
    close: () => handle.close().catch(() => undefined),
  };
}

/** An entry to write: its bytes are asked for when it is written, one at a time. */
export type ZipSource = {
  name: string;
  /** DEFLATE when true (text), STORED otherwise (images, already compressed). */
  deflate: boolean;
  bytes(): Promise<Uint8Array>;
};

export type WriteZipResult = { ok: true } | { ok: false; exists: boolean; message: string };

export type WriteZipOptions = {
  /**
   * True (the default): `path` is replaced if it exists, as a save dialog that asked allows.
   * False: it never is, and the write fails with `exists`.
   */
  replace?: boolean;
  /** The most bytes the zip may hold: past it, nothing is written. */
  maxFileBytes?: number;
};

/** `link` errors that mean the file system has no hard links, rather than a taken path. */
const NO_LINKS: ReadonlySet<string> = new Set(["EPERM", "ENOTSUP", "EOPNOTSUPP", "ENOSYS"]);

/**
 * Writes `sources` as a zip at `path`: a temporary file in the same folder, put at `path` once
 * complete, so `path` is never a partial zip. Fails past 4 GiB (no zip64) or `maxFileBytes`.
 * Never throws.
 */
export async function writeZip(
  path: string,
  sources: readonly ZipSource[],
  options: WriteZipOptions = {},
): Promise<WriteZipResult> {
  const maxFileBytes = Math.min(options.maxFileBytes ?? MAX_U32, MAX_U32);
  const temporary = temporaryFor(path);
  let handle: fs.FileHandle | undefined;
  try {
    handle = await fs.open(temporary, "wx", 0o666);
    const central: Uint8Array[] = [];
    let offset = 0;
    for (const source of sources) {
      // oxlint-disable-next-line no-await-in-loop -- one entry in memory at a time
      const data = await source.bytes();
      const method = source.deflate ? DEFLATE : STORED;
      // oxlint-disable-next-line no-await-in-loop -- one entry in memory at a time
      const stored = source.deflate ? new Uint8Array(await deflateRaw(data)) : data;
      const name = new TextEncoder().encode(source.name);
      const crc32 = zlib.crc32(data);
      // Every offset stays below 4 GiB, which a zip without zip64 reads as "see zip64".
      if (offset + LOCAL_HEADER_BYTES + name.byteLength + stored.byteLength >= maxFileBytes) {
        throw new Error(`the zip would hold more than ${maxFileBytes} bytes`);
      }
      const local = new Uint8Array(LOCAL_HEADER_BYTES + name.byteLength);
      const localView = view(local);
      localView.setUint32(0, LOCAL_HEADER, true);
      localView.setUint16(4, VERSION, true);
      localView.setUint16(6, FLAG_UTF8, true);
      localView.setUint16(8, method, true);
      localView.setUint16(10, DOS_TIME, true);
      localView.setUint16(12, DOS_DATE, true);
      localView.setUint32(14, crc32, true);
      localView.setUint32(18, stored.byteLength, true);
      localView.setUint32(22, data.byteLength, true);
      localView.setUint16(26, name.byteLength, true);
      local.set(name, LOCAL_HEADER_BYTES);
      // oxlint-disable-next-line no-await-in-loop -- entries are written in order
      await handle.write(local);
      // oxlint-disable-next-line no-await-in-loop -- entries are written in order
      await handle.write(stored);

      const entry = new Uint8Array(CENTRAL_HEADER_BYTES + name.byteLength);
      const entryView = view(entry);
      entryView.setUint32(0, CENTRAL_HEADER, true);
      entryView.setUint16(4, VERSION, true);
      entryView.setUint16(6, VERSION, true);
      entryView.setUint16(8, FLAG_UTF8, true);
      entryView.setUint16(10, method, true);
      entryView.setUint16(12, DOS_TIME, true);
      entryView.setUint16(14, DOS_DATE, true);
      entryView.setUint32(16, crc32, true);
      entryView.setUint32(20, stored.byteLength, true);
      entryView.setUint32(24, data.byteLength, true);
      entryView.setUint16(28, name.byteLength, true);
      entryView.setUint32(42, offset, true);
      entry.set(name, CENTRAL_HEADER_BYTES);
      central.push(entry);
      offset += local.byteLength + stored.byteLength;
    }
    const centralBytes = central.reduce((sum, entry) => sum + entry.byteLength, 0);
    if (sources.length >= 0xffff || offset + centralBytes + END_BYTES > maxFileBytes) {
      throw new Error(`the zip would hold more than ${maxFileBytes} bytes`);
    }
    const end = new Uint8Array(END_BYTES);
    const endView = view(end);
    endView.setUint32(0, END_OF_CENTRAL, true);
    endView.setUint16(8, sources.length, true);
    endView.setUint16(10, sources.length, true);
    endView.setUint32(12, centralBytes, true);
    endView.setUint32(16, offset, true);
    for (const entry of central) {
      // oxlint-disable-next-line no-await-in-loop -- the directory is written in order
      await handle.write(entry);
    }
    await handle.write(end);
    await handle.sync();
    await handle.close();
    handle = undefined;
    if (options.replace ?? true) {
      await fs.rename(temporary, path);
      return { ok: true };
    }
    return await placeNew(temporary, path);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.rm(temporary, { force: true }).catch(() => undefined);
    return { ok: false, exists: false, message: errorMessage(error) };
  }
}

/**
 * Puts the complete `temporary` at `path`, never over anything there: a hard link fails if `path`
 * is taken. With no hard links, `path` is created exclusively first, then replaced.
 */
async function placeNew(temporary: string, path: string): Promise<WriteZipResult> {
  /** True once `path` was created here, empty, to be replaced: removed again if that fails. */
  let placeholder = false;
  try {
    try {
      await fs.link(temporary, path);
    } catch (error) {
      if (!NO_LINKS.has(String((error as { code?: unknown }).code))) throw error;
      await (await fs.open(path, "wx")).close();
      placeholder = true;
      await fs.rename(temporary, path);
    }
    return { ok: true };
  } catch (error) {
    if (placeholder) await fs.rm(path, { force: true }).catch(() => undefined);
    const exists = (error as { code?: unknown }).code === "EEXIST";
    return { ok: false, exists, message: errorMessage(error) };
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function decodeName(bytes: Uint8Array): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index]);
}
