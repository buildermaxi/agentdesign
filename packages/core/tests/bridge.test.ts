import { describe, expect, test } from "bun:test";
import {
  MAX_CACHED_FACES,
  MAX_FONT_NAME_LENGTH,
  MAX_RESOLVED_IMAGES,
  MAX_TOKEN_LENGTH,
  MAX_USED_FAMILIES,
  MAIN_ACTIONS,
  RENDERER_ACTIONS,
  isAuthor,
  parseMainMessage,
  parseRendererMessage,
} from "../src/index.ts";

const FONT_SRC = `font://${"0a".repeat(32)}`;

/** A valid cached face, with `fields` changed. */
function face(fields: Record<string, unknown>): Record<string, unknown> {
  return { family: "Inter", weight: 400, style: "normal", src: FONT_SRC, ...fields };
}

const HASH = "ab".repeat(32);
const LIBRARY_IMAGE = {
  hash: HASH,
  type: "image/png",
  bytes: 10,
  width: 5,
  height: 3,
  added: "2026-12-14T10:00:00.000Z",
  usedBy: ["/a/b.opendesign"],
  inWindow: false,
};
const LIBRARY_REPORT = {
  known: true,
  images: [LIBRARY_IMAGE],
  files: [{ path: "/a/b.opendesign", vanished: true }],
  unused: [HASH],
};
const PROJECT = {
  path: "/p/Poster.opendesign",
  name: "Poster",
  modified: "2026-12-14T10:00:00.000Z",
  opened: null,
  pages: 2,
  missing: false,
  empty: false,
  thumbnail: "a".repeat(64),
};
const PROJECTS_REPORT = {
  folder: "/p",
  home: "/home/me",
  projects: [
    PROJECT,
    {
      ...PROJECT,
      path: "/q/Gone.opendesign",
      name: "Gone",
      modified: null,
      pages: null,
      missing: true,
      thumbnail: null,
    },
  ],
};

const SERVER = "https://design.example.com";
const GIVEN = { origin: SERVER, code: "4HN80VC5RJ2D" };
const INVITATION = {
  name: "Ann",
  project: { id: "5a0b", name: "Shop", writes: true },
  expiresAt: "2026-12-29T12:05:00.000Z",
};
const PLACES = {
  here: { origin: SERVER, project: "5a0b", name: "Shop" },
  away: null,
  keeps: true,
  machine: { label: null, pinned: false, state: "there" },
  servers: [
    {
      label: "Studio",
      pinned: true,
      origin: SERVER,
      projects: [{ id: "5a0b", name: "Shop", writes: true }],
      state: { is: "in", name: "Ann", until: "2027-03-28T12:00:00.000Z" },
      busy: false,
      link: { lastSeen: null, problem: null, nextTry: null, paused: null },
    },
  ],
};
const AWAY = {
  step: "network",
  since: "2026-12-29T14:32:00.000Z",
  message: "It does not answer.",
  outage: true,
};
const CONNECTION = { server: "design.example.com", is: "away", away: AWAY, trying: false };

/** What a place has, for Home. */
const LISTED = {
  place: { origin: SERVER, project: "5a0b" },
  state: "away",
  listed: "2026-12-29T14:32:00.000Z",
  designs: [
    {
      path: "opendesign://5a0b/x/card.opendesign",
      name: "card",
      modified: null,
      opened: null,
      pages: 1,
      missing: false,
      empty: false,
      thumbnail: "ab".repeat(32),
      pictured: "2026-12-29T14:32:00.000Z",
    },
  ],
};

/** What is asked of the person for one place. */
const ASKED = {
  id: 2,
  origin: "https://design.example.com",
  place: "design.example.com",
  message: null,
  busy: false,
};

describe("parseMainMessage", () => {
  test.each([
    { type: "document", path: "/a/b.opendesign" },
    { type: "link-opened", link: 1 },
    { type: "link-text", link: 1, text: "{}" },
    { type: "link-closed", link: 1 },
    { type: "settle", id: 3 },
    { type: "release" },
    { type: "history", kind: "undo" },
    { type: "history", kind: "redo" },
    { type: "background" },
    { type: "in-front", is: true },
    { type: "in-front", is: false },
    { type: "status", message: "Could not open" },
    { type: "notice", message: "The MCP server is off." },
    { type: "notice", message: null },
    { type: "connection", connection: CONNECTION },
    { type: "connection", connection: { ...CONNECTION, is: "paused", away: null } },
    { type: "connection", connection: { ...CONNECTION, server: null, is: "there", away: null } },
    ...RENDERER_ACTIONS.map((action) => ({ type: "menu", action })),
    { type: "unavailable", actions: [] },
    { type: "unavailable", actions: ["copy-mcp-url"] },
    {
      type: "image-chosen",
      id: 1,
      result: {
        ok: true,
        src: "asset://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        width: 640,
        height: 480,
      },
    },
    { type: "image-chosen", id: 2, result: { ok: false, reason: "canceled", message: "" } },
    { type: "image-chosen", id: 3, result: { ok: false, reason: "failed", message: "too big" } },
    { type: "layers-whole", id: 1, html: "<div></div>" },
    { type: "layers-whole", id: 1, html: null },
    { type: "layers-written", copy: "0123456789abcdef", outcome: "written" },
    { type: "layers-written", copy: "0123456789abcdef", outcome: "replaced" },
    { type: "layers-written", copy: "0123456789abcdef", outcome: "failed" },
    { type: "images-resolved", id: 1, results: [] },
    {
      type: "images-resolved",
      id: 2,
      results: [
        {
          ok: true,
          src: "asset://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        { ok: false, message: "It answered 404." },
      ],
    },
    {
      type: "font-families",
      families: {
        installed: [{ family: "ヒラギノ角ゴ", faces: [{ weight: 300, style: "normal" }] }],
        installedError: null,
        google: [{ family: "Inter Tight", faces: [{ weight: 700, style: "italic" }] }],
      },
    },
    { type: "font-families", families: { installed: [], installedError: "Refused", google: [] } },
    { type: "font-added", id: 4, result: { ok: true } },
    { type: "font-added", id: 4, result: { ok: false, message: "Offline." } },
    { type: "fonts", faces: [] },
    {
      type: "fonts",
      faces: [
        { family: "Inter", weight: 400, style: "normal", src: FONT_SRC },
        { family: "Open Sans", weight: 1000, style: "italic", src: FONT_SRC },
        { family: "Inter", weight: 1, style: "normal", src: FONT_SRC },
      ],
    },
    { type: "library", report: LIBRARY_REPORT, message: null },
    { type: "library", report: { ...LIBRARY_REPORT, known: false, unused: [] }, message: "Done." },
    { type: "projects", report: PROJECTS_REPORT, message: null },
    { type: "projects", report: { folder: "/p", home: "/", projects: [] }, message: "Renamed." },
  ])("accepts %j", (message) => {
    expect<unknown>(parseMainMessage(message)).toEqual({ ok: true, value: message });
  });

  test.each([
    { type: "projects", report: PROJECTS_REPORT },
    { type: "projects", report: { ...PROJECTS_REPORT, folder: "" }, message: null },
    { type: "projects", report: { ...PROJECTS_REPORT, extra: 1 }, message: null },
    { type: "projects", report: { ...PROJECTS_REPORT, home: "" }, message: null },
    ...[
      { path: "" },
      { name: 1 },
      { modified: "yesterday" },
      { opened: 1 },
      { pages: -1 },
      { pages: 1.5 },
      { missing: "no" },
      { empty: undefined },
      { thumbnail: "ABC" },
      { extra: true },
    ].map((partial) => ({
      type: "projects",
      report: { ...PROJECTS_REPORT, projects: [{ ...PROJECT, ...partial }] },
      message: null,
    })),
  ])("rejects the projects report %j", (message) => {
    expect(parseMainMessage(message).ok).toBe(false);
  });

  test.each([
    { type: "library", report: LIBRARY_REPORT },
    { type: "library", report: { ...LIBRARY_REPORT, extra: 1 }, message: null },
    { type: "library", report: { ...LIBRARY_REPORT, unused: ["ABC"] }, message: null },
    { type: "library", report: { ...LIBRARY_REPORT, files: [{ path: "" }] }, message: null },
    ...[
      { hash: "x" },
      { type: "image/svg+xml" },
      { bytes: 0 },
      { width: 1.5 },
      { added: "yesterday" },
      { usedBy: [1] },
      { inWindow: "yes" },
    ].map((partial) => ({
      type: "library",
      report: { ...LIBRARY_REPORT, images: [{ ...LIBRARY_IMAGE, ...partial }] },
      message: null,
    })),
  ])("rejects the library report %j", (message) => {
    expect(parseMainMessage(message).ok).toBe(false);
  });

  test.each([
    null,
    "load",
    { type: 1 },
    { type: "nope" },
    // What a page held its document with, before the server did.
    { type: "load", generation: 1, fileName: "a", text: "" },
    { type: "request", id: 1, request: { kind: "read" }, deadline: 1 },
    { type: "document" },
    { type: "document", path: "" },
    { type: "in-front" },
    { type: "in-front", is: "hidden" },
    { type: "in-front", is: true, extra: 1 },
    { type: "document", path: "/a", extra: 1 },
    { type: "sign-in" },
    { type: "sign-in", ask: {} },
    { type: "sign-in", ask: { ...ASKED, message: 1 } },
    { type: "sign-in", ask: { ...ASKED, id: 0 } },
    { type: "sign-in", ask: { ...ASKED, origin: "file:///a" } },
    { type: "account" },
    { type: "account", account: { name: "Ann", project: "Shop" } },
    { type: "connection" },
    { type: "connection", connection: { ...CONNECTION, is: "slow" } },
    { type: "connection", connection: { ...CONNECTION, trying: 1 } },
    { type: "connection", connection: { ...CONNECTION, away: { ...AWAY, outage: "yes" } } },
    { type: "connection", connection: { ...CONNECTION, token: "x" } },
    { type: "sign-in", ask: { ...ASKED, why: "expired" } },
    { type: "settings", settings: { appearance: "dark" }, server: "design.example.com" },
    {
      type: "places",
      report: { ...PLACES, servers: [{ ...PLACES.servers[0], link: undefined }] },
    },
    { type: "settings" },
    { type: "settings", settings: {} },
    { type: "settings", settings: { appearance: "sepia" } },
    { type: "settings", settings: { appearance: "dark", token: "x" } },
    { type: "account", account: { name: "Ann", project: "Shop", writes: "yes" } },
    { type: "account", account: { name: "Ann", project: "Shop", writes: true, token: "x" } },
    { type: "places" },
    { type: "places", report: { ...PLACES, token: "x" } },
    { type: "places", report: { ...PLACES, here: { origin: SERVER, project: "5a0b" } } },
    { type: "places", report: { ...PLACES, away: { step: "lost", since: "", message: "" } } },
    { type: "places", report: { ...PLACES, keeps: undefined } },
    {
      type: "places",
      report: { ...PLACES, servers: [{ ...PLACES.servers[0], state: { is: "lost" } }] },
    },
    {
      type: "places",
      report: { ...PLACES, servers: [{ ...PLACES.servers[0], token: "x" }] },
    },
    {
      type: "places",
      report: { ...PLACES, servers: [{ ...PLACES.servers[0], label: "x".repeat(61) }] },
    },
    { type: "places", report: { ...PLACES, machine: { label: null, pinned: false, state: "x" } } },
    { type: "place-lists" },
    { type: "place-lists", lists: [{ ...LISTED, place: { origin: "file:///", project: "5a0b" } }] },
    { type: "place-lists", lists: [{ ...LISTED, state: "lost" }] },
    { type: "place-lists", lists: [{ ...LISTED, listed: "yesterday" }] },
    {
      type: "place-lists",
      lists: [{ ...LISTED, designs: [{ ...LISTED.designs[0], token: "x" }] }],
    },
    { type: "place-copied", what: "rm", ok: true },
    { type: "server-code", ask: 1 },
    { type: "server-code", ask: 0, answer: { is: "in" } },
    { type: "server-code", ask: 1, answer: { is: "in", token: "x" } },
    { type: "server-code", ask: 1, answer: { is: "good", invitation: { name: "Ann" } } },
    { type: "server-code", ask: 1, answer: { is: "refused", of: "token", message: "" } },
    { type: "server-code", ask: 1, answer: { is: "refused", of: "code", message: "", code: "x" } },
    { type: "link-opened", link: 0 },
    { type: "link-text", link: 1 },
    { type: "link-text", link: 1, text: {} },
    { type: "link-closed", link: "1" },
    { type: "settle" },
    { type: "settle", id: 0 },
    { type: "history" },
    { type: "history", kind: "undo-author" },
    { type: "status" },
    { type: "notice" },
    { type: "notice", message: 1 },
    { type: "notice", message: null, extra: true },
    { type: "release", extra: 1 },
    // A menu item runs only the renderer's actions; the main process runs its own.
    { type: "menu", action: "undo" },
    { type: "menu", action: "nudge" },
    { type: "menu", action: "bold" },
    { type: "unavailable", actions: ["zoom-in"] },
    { type: "unavailable", actions: "copy-mcp-url" },
    { type: "unavailable", actions: [], extra: 1 },
    { type: "menu", action: "eval" },
    { type: "menu", action: "zoom-in", extra: 1 },
    { type: "menu" },
    { type: "image-chosen", id: 1, result: { ok: true, src: "https://example.com/a.png" } },
    {
      type: "image-chosen",
      id: 1,
      result: {
        ok: true,
        src: "asset://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        width: 1,
        height: 1,
        extra: 1,
      },
    },
    // An image always says its size: whole pixels, at least one.
    ...[{}, { width: 8 }, { width: 8, height: 0 }, { width: 8.5, height: 6 }].map((size) => ({
      type: "image-chosen",
      id: 1,
      result: {
        ok: true,
        src: "asset://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ...size,
      },
    })),
    { type: "images-resolved", id: 0, results: [] },
    { type: "images-resolved", id: 1 },
    { type: "images-resolved", id: 1, results: [{ ok: true, src: "https://example.com/a.png" }] },
    { type: "images-resolved", id: 1, results: [{ ok: false }] },
    { type: "image-chosen", id: 1, result: { ok: false, reason: "nope", message: "" } },
    { type: "image-chosen", id: 1, result: { ok: false, reason: "canceled" } },
    { type: "layers-whole", id: 0, html: null },
    { type: "layers-whole", id: 1 },
    { type: "layers-whole", id: 1, html: 1 },
    { type: "layers-written", copy: "short", outcome: "written" },
    { type: "layers-written", copy: "0123456789abcdef", outcome: "lost" },
    { type: "layers-written", copy: "0123456789abcdef" },
    { type: "image-chosen", id: 0, result: { ok: false, reason: "canceled", message: "" } },
    { type: "font-families" },
    ...[
      {},
      { installed: [], installedError: null },
      { installed: [], installedError: 1, google: [] },
      { installed: [], installedError: null, google: [], extra: 1 },
      { installed: [{ family: "", faces: [] }], installedError: null, google: [] },
      {
        installed: [{ family: "A", faces: [{ weight: 0, style: "normal" }] }],
        installedError: null,
        google: [],
      },
      { installed: [], installedError: null, google: [{ family: 'Inter"', faces: [] }] },
      {
        installed: [],
        installedError: null,
        google: [{ family: "Inter", faces: [{ weight: 400, style: "oblique" }] }],
      },
      { installed: [], installedError: null, google: [{ family: "Inter", faces: [], extra: 1 }] },
    ].map((families) => ({ type: "font-families", families })),
    { type: "font-added", id: 1 },
    { type: "font-added", id: 0, result: { ok: true } },
    { type: "font-added", id: 1, result: { ok: true, message: "" } },
    { type: "font-added", id: 1, result: { ok: false } },
    { type: "fonts" },
    { type: "fonts", faces: {} },
    // A family a stylesheet could be escaped from, a URL that is not the cache's, odd numbers.
    { type: "fonts", faces: [face({ family: 'Inter"; } body { color: red' })] },
    { type: "fonts", faces: [face({ family: "Inter  Tight" })] },
    { type: "fonts", faces: [face({ family: "" })] },
    { type: "fonts", faces: [face({ family: "A".repeat(65) })] },
    { type: "fonts", faces: [face({ src: "https://fonts.gstatic.com/a.ttf" })] },
    { type: "fonts", faces: [face({ src: `font://${"A".repeat(64)}` })] },
    { type: "fonts", faces: [face({ weight: 0 })] },
    { type: "fonts", faces: [face({ weight: 1001 })] },
    { type: "fonts", faces: [face({ weight: 400.5 })] },
    { type: "fonts", faces: [face({ style: "oblique" })] },
    { type: "fonts", faces: [{ ...face({}), extra: 1 }] },
    { type: "fonts", faces: Array.from({ length: MAX_CACHED_FACES + 1 }, () => face({})) },
  ])("rejects %j", (message) => {
    expect(parseMainMessage(message).ok).toBe(false);
  });

  test("rejects arrays and objects that are not plain", () => {
    expect(parseMainMessage([]).ok).toBe(false);
    expect(parseMainMessage(new Date()).ok).toBe(false);
    expect(parseMainMessage(Object.create({ type: "release" })).ok).toBe(false);
  });
});

describe("parseRendererMessage", () => {
  test.each([
    { type: "ready" },
    { type: "link-open", link: 1 },
    { type: "link-text", link: 1, text: "{}" },
    { type: "link-close", link: 1 },
    { type: "settled", id: 1, lost: null, last: null },
    { type: "settled", id: 1, lost: "“wide” in the width field", last: null },
    { type: "settled", id: 1, lost: "a change of yours", last: "view01 2" },
    { type: "document-state", path: "/a.opendesign", unsaved: true, agents: [] },
    { type: "document-state", path: "/a.opendesign", unsaved: false, agents: ["claude", "codex"] },
    { type: "choose-image", id: 2 },
    { type: "add-image", id: 3, bytes: new Uint8Array([1, 2]) },
    { type: "layers-copying", copy: "0123456789abcdef", reads: true },
    { type: "layers-copied", copy: "0123456789abcdef", html: "<div></div>", text: "" },
    { type: "layers-wait", id: 5, copy: "0123456789abcdef" },
    { type: "resolve-images", id: 4, sources: ["https://example.com/a.png", "data:,"] },
    { type: "installed-fonts", result: { ok: true, faces: [] } },
    {
      type: "installed-fonts",
      result: {
        ok: true,
        faces: [
          { family: "DejaVu Sans", style: "Bold Oblique" },
          { family: "Noto Sans CJK JP", style: "Regular" },
        ],
      },
    },
    { type: "installed-fonts", result: { ok: false, message: "SecurityError" } },
    { type: "fonts-used", families: [] },
    { type: "fonts-used", families: ["Inter", "Playfair Display"] },
    { type: "font-families-read" },
    { type: "font-add", id: 3, family: "Playfair Display" },
    ...MAIN_ACTIONS.map((action) => ({ type: "run-action", action })),
    { type: "availability", available: [] },
    { type: "availability", available: [...MAIN_ACTIONS, ...RENDERER_ACTIONS] },
    { type: "library-read" },
    { type: "library-delete", hashes: [HASH], forget: ["/a/b.opendesign"] },
    { type: "library-delete", hashes: [], forget: [] },
    { type: "library-empty", hashes: [HASH] },
    { type: "projects-read" },
    { type: "projects-folder" },
    { type: "projects-open", path: "/a/b.opendesign" },
    { type: "projects-open", path: "/a/b.opendesign.zip" },
    { type: "projects-duplicate", path: "/a/b.opendesign" },
    { type: "projects-reveal", path: "/a/b.opendesign" },
    { type: "projects-rename", path: "/a/b.opendesign", name: "c" },
    { type: "projects-trash", paths: ["/a/b.opendesign", "/a/c.opendesign"] },
    { type: "projects-forget", paths: [] },
    { type: "sign-in", id: 2, token: "od_person_abc" },
    { type: "sign-out", origin: "https://design.example.com" },
    { type: "place-open", place: null },
    { type: "place-open", place: { origin: SERVER, project: "5a0b" } },
    { type: "place-open", place: { origin: "http://localhost:8080", project: "5a0b" } },
    { type: "places-search", on: true },
    { type: "place-design", place: null, path: "/a/b.opendesign" },
    { type: "place-design", place: { origin: SERVER, project: "5a0b" }, path: "opendesign://a/b" },
    { type: "environment-mark", origin: null, label: null, pinned: true },
    { type: "environment-mark", origin: SERVER, label: "Studio", pinned: false },
    { type: "place-copy", what: "install" },
    { type: "place-copy", what: { origin: SERVER } },
    { type: "server-guide" },
    { type: "server-look", origin: SERVER },
    { type: "server-pause", origin: SERVER },
    { type: "reconnect" },
    { type: "connection-details" },
    { type: "online" },
    { type: "server-remove", origin: `${SERVER}:8443` },
    { type: "server-code", ask: 1, use: false, ...GIVEN },
    { type: "server-code", ask: 2, use: true, ...GIVEN },
    { type: "open-palette" },
    { type: "settings-close" },
    { type: "swipe", to: "back" },
    { type: "swipe", to: "forward" },
    { type: "appearance", appearance: "system" },
    { type: "appearance", appearance: "dark" },
  ])("accepts %j", (message) => {
    expect<unknown>(parseRendererMessage(message)).toEqual({ ok: true, value: message });
  });

  test.each([
    { type: "load", generation: 1, fileName: "a", text: "" },
    { type: "ready", extra: 1 },
    { type: "sign-in" },
    { type: "sign-in", id: 2, token: 1 },
    { type: "sign-in", id: 2, token: "x".repeat(MAX_TOKEN_LENGTH + 1) },
    // Which place it is for is never guessed.
    { type: "sign-in", token: "x" },
    { type: "sign-in", id: "2", token: "x" },
    { type: "sign-in", id: 2, token: "x", place: "https://a.example" },
    { type: "sign-out" },
    { type: "sign-out", origin: "design.example.com" },
    { type: "place-open" },
    { type: "place-open", place: { origin: SERVER } },
    { type: "place-open", place: { origin: SERVER, project: "../mcp" } },
    // The credential would go in clear.
    { type: "place-open", place: { origin: "http://design.example.com", project: "5a0b" } },
    { type: "place-open", place: { origin: `${SERVER}/`, project: "5a0b" } },
    { type: "place-open", place: { origin: "https://ann@design.example.com", project: "5a0b" } },
    { type: "places-search", on: "x" },
    { type: "place-design", path: "/a/b.opendesign" },
    { type: "place-design", place: { origin: "http://a.example", project: "5a0b" }, path: "/a" },
    { type: "environment-mark", origin: "a.example", label: null, pinned: true },
    { type: "environment-mark", origin: SERVER, label: "a\nb", pinned: true },
    { type: "environment-mark", origin: SERVER, label: "Studio" },
    { type: "place-copy", what: "rm -rf ~" },
    { type: "place-copy", what: { origin: "file:///etc/passwd" } },
    { type: "server-guide", url: "https://a.example" },
    { type: "server-look" },
    { type: "server-pause" },
    { type: "server-pause", origin: "design.example.com" },
    // A page says nothing of which server it is of: the main process knows.
    { type: "reconnect", origin: SERVER },
    { type: "connection-details", origin: SERVER },
    { type: "server-remove", origin: "javascript:alert(1)" },
    { type: "server-code", ask: 0, use: true, ...GIVEN },
    { type: "server-code", ask: 1, ...GIVEN },
    { type: "server-code", ask: 1, use: true, ...GIVEN, code: "4HN8-0VC5-RJ2D" },
    { type: "server-code", ask: 1, use: true, ...GIVEN, code: "4HN80VC5RJ2U" },
    { type: "server-code", ask: 1, use: true, ...GIVEN, origin: "http://design.example.com" },
    { type: "server-code", ask: 1, use: true, ...GIVEN, clientSecret: "x".repeat(1025) },
    { type: "server-code", ask: 1, use: true, ...GIVEN, token: "x" },
    { type: "save", generation: 1, revision: 1, text: "{}" },
    { type: "link-open" },
    { type: "link-open", link: 1, path: "/sync" },
    { type: "link-text", link: 1, text: 1 },
    { type: "link-close", link: -1 },
    { type: "settled", id: 1 },
    { type: "settled", id: 1, lost: "a change" },
    { type: "settled", id: 1, lost: "", last: null },
    { type: "settled", id: 1, lost: true, last: null },
    { type: "settled", id: 1, lost: "a change", last: "" },
    { type: "document-state", path: "/a.opendesign", unsaved: true },
    { type: "document-state", path: "", unsaved: true, agents: [] },
    { type: "document-state", unsaved: true, agents: [] },
    { type: "document-state", path: "/a.opendesign", unsaved: "yes", agents: [] },
    { type: "document-state", path: "/a.opendesign", unsaved: true, agents: [1] },
    { type: "choose-image" },
    { type: "choose-image", id: 0 },
    { type: "choose-image", id: 1, extra: true },
    { type: "add-image", id: 1 },
    { type: "layers-copying", copy: "short", reads: true },
    { type: "layers-copying", copy: "0123456789abcdef" },
    { type: "layers-copied", copy: "0123456789abcdef", html: "<div></div>" },
    { type: "layers-copied", copy: "0123456789abcdef", html: null, text: "" },
    { type: "layers-wait", id: 5, copy: "../../../../etc/passwd" },
    { type: "add-image", id: 0, bytes: new Uint8Array() },
    // Never a path to read, nor bytes of another kind.
    { type: "add-image", id: 1, bytes: "/home/me/a.png" },
    { type: "add-image", id: 1, bytes: [1, 2] },
    { type: "add-image", id: 1, bytes: new Uint8Array(), path: "/a.png" },
    { type: "resolve-images", id: 1 },
    { type: "resolve-images", id: 1, sources: [1] },
    { type: "resolve-images", id: 1, sources: Array(MAX_RESOLVED_IMAGES + 1).fill("a") },
    { type: "font-families-read", extra: true },
    { type: "font-add", family: "Inter" },
    { type: "font-add", id: 0, family: "Inter" },
    { type: "font-add", id: 1, family: 'Inter"; }' },
    { type: "font-add", id: 1, family: "Inter", extra: true },
    { type: "installed-fonts" },
    { type: "installed-fonts", result: { ok: true } },
    { type: "installed-fonts", result: { ok: true, faces: [{ family: "A" }] } },
    { type: "installed-fonts", result: { ok: true, faces: [{ family: "", style: "Regular" }] } },
    {
      type: "installed-fonts",
      result: { ok: true, faces: [{ family: "A".repeat(MAX_FONT_NAME_LENGTH + 1), style: "R" }] },
    },
    { type: "installed-fonts", result: { ok: false } },
    { type: "installed-fonts", result: { ok: false, message: "x", extra: 1 } },
    { type: "fonts-used" },
    { type: "fonts-used", families: "Inter" },
    { type: "fonts-used", families: ["Inter"], extra: 1 },
    { type: "fonts-used", families: ["Font-Awesome"] },
    { type: "fonts-used", families: ["A".repeat(65)] },
    { type: "fonts-used", families: [" Inter"] },
    { type: "fonts-used", families: Array.from({ length: MAX_USED_FAMILIES + 1 }, () => "Inter") },
    // The palette asks the main process only for its own actions.
    { type: "run-action", action: "zoom-in" },
    { type: "run-action", action: "cut" },
    { type: "run-action", action: "eval" },
    { type: "run-action" },
    { type: "run-action", action: "new", extra: 1 },
    { type: "open-palette", query: "x" },
    { type: "settings-close", to: 1 },
    { type: "swipe" },
    { type: "swipe", to: "left" },
    { type: "swipe", to: "back", by: 1 },
    { type: "appearance" },
    { type: "appearance", appearance: "sepia" },
    { type: "appearance", appearance: "dark", design: true },
    { type: "availability", available: ["nudge"] },
    { type: "availability", available: ["new", 1] },
    { type: "availability", available: Array.from({ length: 100 }, () => "new") },
    { type: "availability" },
    { type: "library-read", extra: 1 },
    { type: "library-delete", hashes: [HASH] },
    { type: "library-delete", hashes: ["../x"], forget: [] },
    { type: "library-delete", hashes: [], forget: [""] },
    { type: "library-empty", hashes: [HASH.toUpperCase()] },
    { type: "library-empty" },
    // Holes are no hashes (review of #159).
    { type: "library-empty", hashes: holes(2) },
    { type: "library-delete", hashes: [], forget: holes(1) },
    { type: "projects-read", extra: 1 },
    { type: "projects-open" },
    { type: "projects-open", path: "" },
    { type: "projects-open", path: 1 },
    { type: "projects-rename", path: "/a/b.opendesign" },
    { type: "projects-rename", path: "/a/b.opendesign", name: 2 },
    { type: "projects-trash", paths: [""] },
    { type: "projects-trash", paths: holes(1) },
    { type: "projects-forget" },
  ])("rejects %j", (message) => {
    expect(parseRendererMessage(message).ok).toBe(false);
  });
});

test("isAuthor", () => {
  expect(isAuthor({ kind: "human" })).toBe(true);
  expect(isAuthor({ kind: "agent", id: "claude" })).toBe(true);
  expect(isAuthor({ kind: "agent" })).toBe(false);
  expect(isAuthor({ kind: "human", id: "x" })).toBe(false);
  expect(isAuthor({ kind: "robot", id: "x" })).toBe(false);
  expect(isAuthor(null)).toBe(false);
});

/** An array of `length` holes: no element at all, not even `undefined`. */
function holes(length: number): unknown[] {
  const array: unknown[] = [];
  array.length = length;
  return array;
}

test.each([
  { type: "sign-in", ask: null },
  { type: "status-gone", message: null },
  { type: "sign-in", ask: { ...ASKED, busy: true } },
  { type: "sign-in", ask: { ...ASKED, why: "ended" } },
  { type: "sign-in", ask: { ...ASKED, why: "removed", project: "Shop" } },
  { type: "account", account: { name: "Ann", project: "Shop", writes: false } },
  { type: "account", account: null },
  { type: "places", report: PLACES },
  {
    type: "places",
    report: {
      ...PLACES,
      here: null,
      away: { step: "network", since: "2026-12-29T14:32:00.000Z", message: "It does not answer." },
      servers: [
        { is: "unknown" },
        { is: "signed-out" },
        { is: "signed-out", ended: true },
        { is: "away" },
        { is: "refused", message: "It is too old." },
      ].map((state) => Object.assign({}, PLACES.servers[0], { state })),
    },
  },
  { type: "places", report: { ...PLACES, servers: [], keeps: null } },
  { type: "place-lists", lists: [] },
  {
    type: "place-lists",
    lists: [LISTED, { place: null, state: "asking", listed: null, designs: [] }],
  },
  {
    type: "places",
    report: {
      ...PLACES,
      servers: [
        {
          ...PLACES.servers[0],
          link: { lastSeen: AWAY.since, problem: AWAY, nextTry: AWAY.since, paused: AWAY.since },
        },
      ],
    },
  },
  { type: "settings", settings: { appearance: "light" }, server: SERVER },
  { type: "server-code", ask: 1, answer: { is: "good", invitation: INVITATION } },
  { type: "server-code", ask: 1, answer: { is: "in" } },
  { type: "server-code", ask: 2, answer: { is: "refused", of: "code", message: "It was used." } },
  { type: "place-copied", what: { origin: SERVER }, ok: false },
  { type: "settings", settings: { appearance: "light" } },
  { type: "settings", settings: null },
])("accepts %j of the window's own page", (message) => {
  expect<unknown>(parseMainMessage(message)).toEqual({ ok: true, value: message });
});
