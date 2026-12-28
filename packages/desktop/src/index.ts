// Electron main process: the window, its tabs, the menus and dialogs, the render window. The documents
// are on a server, which the window starts or joins (`server-link.ts`). May depend on
// `@opendesign/core`, `@opendesign/mcp`, `@opendesign/server` and Electron. The app's entry is `main.ts`.

export {
  type AppOptions,
  COPY_MCP_URL_ITEM,
  fileFromArgs,
  joinFromArgs,
  type RunningApp,
  startApp,
} from "./app.ts";
export { CONTENT_SECURITY_POLICY, RENDERER_URL } from "./renderer-protocol.ts";
