/**
 * The pages of a PDF that Chrome printed (#5), whose sizes it rounds to whole points: read, and cut
 * to what they hold. It is written by one library (Skia) with a plain table of its objects, and
 * nothing else is read here: what is not as expected is `undefined`, never guessed.
 */

/** A size in CSS pixels, 96 to an inch. */
export type PageSize = { width: number; height: number };

const POINTS_PER_PIXEL = 72 / 96;

type Pdf = {
  /** Each byte as one character. */
  text: string;
  /** Where each object is, as last written, by its number. */
  objects: ReadonlyMap<number, number>;
  /** The last trailer, `<<` and `>>` left out, and where its table is. */
  trailer: string;
  table: number;
};

type Page = { object: number; dictionary: string; box: [number, number, number, number] };

/** An entry of the table of objects: its place on ten digits, its generation and `n` or `f`. */
const ENTRY_LENGTH = 20;
/** The most tables read, each an update of the one before: ours adds one. */
const MAX_TABLES = 4;

function openPdf(bytes: Uint8Array): Pdf | undefined {
  const text = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("latin1");
  const last = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(text.slice(-64))?.[1];
  if (!text.startsWith("%PDF-") || last === undefined) return undefined;
  const objects = new Map<number, number>();
  let trailer: string | undefined;
  let table: string | undefined = last;
  for (let read = 0; table !== undefined && read < MAX_TABLES; read++) {
    const ending = readTable(text, Number(table), objects);
    if (ending === undefined) return undefined;
    trailer ??= ending;
    table = /\/Prev (\d+)/.exec(ending)?.[1];
  }
  return trailer === undefined ? undefined : { text, objects, trailer, table: Number(last) };
}

/** Adds to `objects` those of the table at `at` it lacks, and gives the trailer that follows. */
function readTable(text: string, at: number, objects: Map<number, number>): string | undefined {
  if (!text.startsWith("xref\n", at)) return undefined;
  const section = /(\d{1,10}) (\d{1,10}) ?\n/y;
  section.lastIndex = at + "xref\n".length;
  for (let found = section.exec(text); found !== null; found = section.exec(text)) {
    const [first, count] = [Number(found[1]), Number(found[2])];
    const start = section.lastIndex;
    for (let i = 0; i < count; i++) {
      const entry = text.slice(start + i * ENTRY_LENGTH, start + (i + 1) * ENTRY_LENGTH);
      if (!/^\d{10} \d{5} [nf]/.test(entry)) return undefined;
      if (entry[17] === "n" && !objects.has(first + i)) {
        objects.set(first + i, Number(entry.slice(0, 10)));
      }
    }
    section.lastIndex = start + count * ENTRY_LENGTH;
  }
  const trailer = text.indexOf("trailer", at);
  const start = text.indexOf("<<", trailer);
  const end = text.indexOf(">>", start);
  return trailer === -1 || start === -1 || end === -1 ? undefined : text.slice(start + 2, end);
}

/** The pages, in order, or `undefined` for a file that is not as Chrome writes one. */
function readPages({ text, objects, trailer }: Pdf): Page[] | undefined {
  const dictionaryOf = (object: number): string => {
    const at = objects.get(object) ?? text.length;
    const head = `${object} 0 obj\n`;
    const end = text.indexOf("\nendobj", at);
    return text.startsWith(head, at) && end !== -1 ? text.slice(at + head.length, end) : "";
  };
  const root = /\/Root (\d+) 0 R/.exec(trailer)?.[1];
  const tree = /\/Pages (\d+) 0 R/.exec(dictionaryOf(Number(root)))?.[1];
  if (tree === undefined) return undefined;
  const pages: Page[] = [];
  const left = [Number(tree)];
  // A page is met once: a tree that led back to itself would not end.
  const met = new Set<number>();
  for (let object = left.shift(); object !== undefined; object = left.shift()) {
    const dictionary = dictionaryOf(object);
    if (met.has(object) || dictionary === "") return undefined;
    met.add(object);
    const kids = /\/Kids \[([^\]]*)\]/.exec(dictionary)?.[1];
    if (kids !== undefined) {
      left.unshift(...Array.from(kids.matchAll(/(\d+) 0 R/g), ([, kid]) => Number(kid)));
      continue;
    }
    const box = /\/MediaBox \[([^\]]*)\]/.exec(dictionary)?.[1]?.trim().split(/\s+/).map(Number);
    if (box?.length !== 4 || !box.every(Number.isFinite)) return undefined;
    pages.push({ object, dictionary, box: box as Page["box"] });
  }
  return pages;
}

/** The size of each page of a PDF Chrome wrote, or `undefined` for anything else. */
export function pdfPages(bytes: Uint8Array): PageSize[] | undefined {
  const pdf = openPdf(bytes);
  const pages = pdf && readPages(pdf);
  return pages?.map(({ box: [left, bottom, right, top] }) => ({
    width: (right - left) / POINTS_PER_PIXEL,
    height: (top - bottom) / POINTS_PER_PIXEL,
  }));
}

/** To a ten-thousandth of a point, as PDF writes a number: never with an exponent. */
const written = (value: number) => String(Number(value.toFixed(4)));

/**
 * `bytes` with page `i` cut to `sizes[i]`, from its top-left corner: the pages are written again
 * after the rest, as an editor that updates a file does. `undefined` when it does not have just
 * these pages, each at least as large.
 */
export function cutPages(bytes: Uint8Array, sizes: readonly PageSize[]): Uint8Array | undefined {
  const pdf = openPdf(bytes);
  const pages = pdf && readPages(pdf);
  if (pdf === undefined || pages?.length !== sizes.length) return undefined;
  let update = pdf.text.endsWith("\n") ? "" : "\n";
  let table = "xref\n";
  for (const [i, { object, dictionary, box }] of pages.entries()) {
    const { width, height } = sizes[i] as PageSize;
    const [left, bottom, right, top] = box;
    const [across, down] = [width * POINTS_PER_PIXEL, height * POINTS_PER_PIXEL];
    if (across > right - left || down > top - bottom) return undefined;
    const cut = [left, top - down, left + across, top].map(written).join(" ");
    const at = String(pdf.text.length + update.length).padStart(10, "0");
    table += `${object} 1\n${at} 00000 n \n`;
    update += `${object} 0 obj\n${dictionary.replace(/\/MediaBox \[[^\]]*\]/, `/MediaBox [${cut}]`)}\nendobj\n`;
  }
  const start = pdf.text.length + update.length;
  const trailer = `trailer\n<<${pdf.trailer}\n/Prev ${pdf.table}>>\nstartxref\n${start}\n%%EOF\n`;
  return new Uint8Array(Buffer.concat([bytes, Buffer.from(update + table + trailer, "latin1")]));
}
