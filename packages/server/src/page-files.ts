import { INVITATION_PATH, SESSION_PATH, SYNC_PATH } from "@opendesign/core";
import * as fs from "node:fs/promises";
import { join } from "node:path";

/**
 * The page a browser opens (#266): the app's own renderer, as `scripts/build.ts` made it, read once
 * so that a build made since never mixes with what is open.
 */
export type PageFile = { type: string; bytes: Uint8Array };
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
