import { IMAGES_PATH, INVITATION_PATH, SESSION_PATH, SYNC_PATH } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants } from "node:zlib";

/**
 * The page a browser opens (#266): the app's own renderer, as `scripts/build.ts` made it, read once
 * so that a build made since never mixes with what is open.
 */
export type PageFile = {
  type: string;
  bytes: Uint8Array;
  /** The same bytes in Brotli, for who takes it. Only on a host that others reach. */
  brotli?: Uint8Array;
};
export type PageFiles = ReadonlyMap<string, PageFile>;

/** What is handed out, by its address. Nothing else of the folder is. */
const FILES: readonly { path: string; file: string; type: string; optional?: true }[] = [
  { path: "/", file: "index.html", type: "text/html; charset=utf-8" },
  { path: "/renderer.js", file: "renderer.js", type: "text/javascript; charset=utf-8" },
  { path: "/renderer.css", file: "renderer.css", type: "text/css; charset=utf-8" },
  { path: "/renderer.woff2", file: "renderer.woff2", type: "font/woff2" },
  { path: "/renderer.js.map", file: "renderer.js.map", type: "application/json", optional: true },
  { path: "/favicon.ico", file: "icon.png", type: "image/png", optional: true },
];

export async function readPageFiles(
  folder: string,
): Promise<{ ok: true; files: PageFiles } | { ok: false; message: string }> {
  const files = new Map<string, PageFile>();
  for (const { path, file, type, optional } of FILES) {
    // oxlint-disable-next-line no-await-in-loop -- six small files, once
    const bytes = await fs.readFile(join(folder, file)).catch(() => null);
    if (bytes !== null) files.set(path, { type, bytes });
    else if (optional !== true) {
      return { ok: false, message: `${join(folder, file)} is missing: build the page again.` };
    }
  }
  return { ok: true, files };
}

/** What tells the page where it signs in (`packages/ui/src/main.ts`). With none, no one has to. */
const SIGN_IN_META = `<meta name="opendesign-sign-in" content="${SESSION_PATH}" />`;

/** `files`, whose page asks who opens it: for a host that others than this machine reach. */
export function withSignIn(files: PageFiles): PageFiles {
  const page = files.get("/");
  if (page === undefined) return files;
  const html = Buffer.from(page.bytes)
    .toString("utf8")
    .replace("<head>", `<head>${SIGN_IN_META}`)
    // The same page is at the address of each project too.
    .replaceAll(/(href|src)="(?=renderer\.)/g, '$1="/');
  return new Map([...files, ["/", { ...page, bytes: Buffer.from(html) }]]);
}

/** Of 11. The next ones take seconds at each start of the server for a tenth less. */
const BROTLI_QUALITY = 9;

/**
 * `files`, with what is text in Brotli too: a host far away gives the page in a fifth of its bytes. The
 * font and the icon are compressed already, and the source map is for who has the tools open.
 *
 * These files alone, as they are the same for everyone. Nothing about a design or a person is ever
 * compressed: the size of an answer that holds both a secret and what a caller chose tells the secret.
 */
export async function withBrotli(files: PageFiles): Promise<PageFiles> {
  const compress = promisify(brotliCompress);
  const params = { [constants.BROTLI_PARAM_QUALITY]: BROTLI_QUALITY };
  return new Map(
    await Promise.all(
      [...files].map(async ([path, file]): Promise<[string, PageFile]> => {
        if (!file.type.startsWith("text/")) return [path, file];
        return [path, { ...file, brotli: await compress(file.bytes, { params }) }];
      }),
    ),
  );
}

/**
 * The form of a file in both that a request with this `Accept-Encoding` gets: Brotli when it names it, or
 * `*`, and does not prefer the bytes as they are; `null` when it refuses both. With no header, or a weight
 * that is none, as they are.
 */
export function encodingFor(accepted: string | undefined): "br" | "identity" | null {
  const weights = new Map<string, number>();
  for (const part of (accepted ?? "").toLowerCase().split(",")) {
    const [coding = "", ...params] = part.split(";").map((text) => text.trim());
    const given = /^(?:q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/.exec(params.join(";"));
    weights.set(coding, given === null ? NaN : Number(given[1] ?? 1));
  }
  const others = weights.get("*");
  const brotli = weights.get("br") ?? others ?? 0;
  const identity = weights.get("identity");
  if (brotli > 0 && brotli >= (identity ?? 0)) return "br";
  return (identity ?? others) === 0 ? null : "identity";
}

/** The headers of the page and of each of its files, beside its type. `policy`: what it may load. */
export const pageHeaders = (policy: string) => ({
  "content-security-policy": policy,
  "referrer-policy": "no-referrer",
  "cross-origin-opener-policy": "same-origin",
});

/**
 * What the page may load, at the address `origin` it was asked at: its own script, style and font,
 * and what the views are given (`/sync/`). Never the MCP endpoint beside them, nor another site,
 * which a design could otherwise name. Inline styles are the designs' own; no script is inline.
 * `remote`: the page of a host where one signs in, about the project whose address begins with
 * `project`, or none.
 */
export function pageSecurityPolicy(origin: string, remote?: { project: string | null }): string {
  const project = remote === undefined ? "" : remote.project;
  const views = project === null ? "" : `${origin}${project}${SYNC_PATH}/`;
  const connects = [
    ...(views === "" ? [] : [views, views.replace(/^http/, "ws")]),
    // Where a person's paste adds the images of the layers it brings (#118).
    ...(remote === undefined || project === null ? [] : [`${origin}${project}${IMAGES_PATH}`]),
    ...(remote === undefined ? [] : [`${origin}${SESSION_PATH}`, `${origin}${INVITATION_PATH}`]),
  ];
  return [
    "default-src 'none'",
    `script-src ${origin}/renderer.js`,
    `style-src ${origin}/renderer.css`,
    "style-src-attr 'unsafe-inline'",
    `img-src ${[views, "data:"].join(" ").trim()}`,
    `font-src ${[`${origin}/renderer.woff2`, views].join(" ").trim()}`,
    `connect-src ${connects.join(" ")}`,
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}
