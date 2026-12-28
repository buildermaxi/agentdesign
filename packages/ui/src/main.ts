// The renderer's entry: bundled as `dist/renderer/renderer.js` and loaded by `index.html`, in the
// app's windows and, from `agentdesign serve`, in a browser.

import type { BridgeApi } from "@opendesign/core";
import { startRenderer } from "./app.ts";
import { startBrowserView } from "./browser.ts";
import { startDocumentPage } from "./document-page.ts";
import { startRemotePage } from "./remote-page.ts";

const bridge = (window as unknown as { opendesign?: BridgeApi }).opendesign;
if (bridge !== undefined) {
  // The main process loads the page of an open document with `?document` (#167).
  if (location.search === "?document") startDocumentPage({ bridge, container: document.body });
  else startRenderer({ bridge, container: document.body });
} else if (/^https?:$/.test(location.protocol)) {
  const page = { origin: location.origin, container: document.body };
  // The server says so when who opens the page has to sign in (`page-files.ts`).
  if (document.querySelector('meta[name="opendesign-sign-in"]') !== null) startRemotePage(page);
  else startBrowserView({ ...page, base: page.origin });
} else {
  document.body.textContent =
    "This page runs inside the agentdesign app, or from the server of `agentdesign serve`.";
}
