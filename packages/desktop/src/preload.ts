// The preload: bundled into one self-contained CommonJS file, since a sandboxed preload can load
// no other file and cannot be an ES module. It exposes one narrow object, `window.opendesign`, and
// validates nothing: the renderer validates what it receives, the main process what it receives.

import type { BridgeApi, RendererMessage } from "@opendesign/core";
import { contextBridge, ipcRenderer, webUtils } from "electron";
import { TO_MAIN, TO_RENDERER } from "./channels.ts";

const api: BridgeApi = {
  send(message: RendererMessage) {
    ipcRenderer.send(TO_MAIN, message);
  },
  onMessage(listener) {
    // The IPC event is not passed on: it would hand the page `sender` and its methods.
    ipcRenderer.on(TO_RENDERER, (_event, message: unknown) => listener(message));
  },
  pathForFile(file) {
    // A `File` dropped on Home has a path on disk; anything else has none.
    if (!(file instanceof File)) return "";
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },
};

contextBridge.exposeInMainWorld("opendesign", api);
