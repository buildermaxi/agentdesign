import {
  parseHostResource,
  parseListedThumbnail,
  parseSyncResource,
  type RemotePlace,
} from "@opendesign/core";
import type { HostClient } from "@opendesign/server";
import { readFile } from "node:fs/promises";
import { extname, isAbsolute, relative, resolve } from "node:path";

/** The renderer is served from this origin, by `protocol.handle`, not from `file://`. */
export const SCHEME = "app";
export const RENDERER_ORIGIN = `${SCHEME}://renderer`;
/** The window's own page: the tab bar, and Home below it. */
export const RENDERER_URL = `${RENDERER_ORIGIN}/index.html`;
/**
 * The pages of the open documents have the same files, told apart by this query, from an origin of their
 * own for each place (#108): what a page asks for goes to its place, and its policy lets it name no
 * other. The number of a place is never another's.
 */
export const placeOrigin = (place: number) => `${SCHEME}://place-${place}`;
export const documentUrl = (place: number) => `${placeOrigin(place)}/index.html?document`;
const PLACE_HOST = /^place-([1-9]\d{0,14})$/;

/**
 * The renderer's Content Security Policy. Served as a header with every renderer file. What it
 * reads of a server comes from its own origin too, passed on by `rendererHandler`.
 */
export const CONTENT_SECURITY_POLICY =
  "default-src 'none'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self'; connect-src 'self'";

const MIME_TYPES: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
};

/**
 * What a server may give the pages, by type: lists and documents, pictures, fonts. The pages have
 * the preload, so nothing of another program is a script, a style or a page of theirs (#268).
 */
const GIVEN = /^(application\/json|image\/(png|jpeg|webp|avif|gif)|application\/octet-stream)\b/;

const HEADERS = {
  "content-security-policy": CONTENT_SECURITY_POLICY,
  "x-content-type-options": "nosniff",
};

const answer = (status: number, message: string) =>
  new Response(message, { status, headers: { ...HEADERS, "content-type": "text/plain" } });

export type PageSources = {
  /** That of the place, or of what Home lists (`null`), for the window's own page. `null`: there is none. */
  server(place: number | null): Pick<HostClient, "get"> | null;
  /** A thumbnail of any place, for the window's own page alone: Home shows them together (#108). */
  listed(
    place: RemotePlace | null,
    hash: string,
  ): Promise<{ type: string; bytes: Uint8Array } | null>;
};

/** The files of `rendererDir`, and what the server of a page's place says to a `GET` of a view. */
export function rendererHandler(
  rendererDir: string,
  { server, listed }: PageSources,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    const own = `${url.protocol}//${url.host}` === RENDERER_ORIGIN;
    const place = Number(PLACE_HOST.exec(url.host)?.[1] ?? 0);
    if (!own && (url.protocol !== `${SCHEME}:` || place === 0)) return answer(404, "Not found");
    const target = `${url.pathname}${url.search}`;
    if (parseSyncResource(target) !== undefined || parseHostResource(target) !== undefined) {
      return request.method === "GET"
        ? passOn(target, server(own ? null : place))
        : answer(405, "Only GET");
    }
    const thumbnail = parseListedThumbnail(target);
    if (thumbnail !== undefined) {
      const given = own ? await listed(thumbnail.place, thumbnail.hash) : null;
      if (given === null || !GIVEN.test(given.type)) return answer(404, "Not found");
      return new Response(given.bytes as Uint8Array<ArrayBuffer>, {
        // The app forgets it with the access: no cache of the page keeps it.
        headers: { ...HEADERS, "content-type": given.type, "cache-control": "no-store" },
      });
    }
    let path: string;
    try {
      path = resolve(rendererDir, `.${decodeURIComponent(url.pathname)}`);
    } catch {
      return answer(404, "Not found");
    }
    const inside = relative(rendererDir, path);
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
      return answer(404, "Not found");
    }
    const type = MIME_TYPES[extname(path)];
    if (type === undefined) return answer(404, "Not found");
    try {
      const body = await readFile(path);
      return new Response(new Uint8Array(body), { headers: { ...HEADERS, "content-type": type } });
    } catch {
      return answer(404, "Not found");
    }
  };
}

async function passOn(target: string, server: Pick<HostClient, "get"> | null): Promise<Response> {
  if (server === null) return answer(503, "No server");
  try {
    const { status, type, bytes } = await server.get(target);
    if (status !== 200) return answer(status, Buffer.from(bytes).toString("utf8"));
    if (!GIVEN.test(type)) return answer(502, "Not what a server gives");
    return new Response(bytes as Uint8Array<ArrayBuffer>, {
      headers: { ...HEADERS, "content-type": type },
    });
  } catch {
    return answer(503, "The server does not answer");
  }
}
