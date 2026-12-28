// Electron main process: the window, its tabs, the menus and dialogs, the render window. The documents
// are on a server, which the window starts or joins (`server-link.ts`). May depend on
// `@opendesign/core`, `@opendesign/mcp`, `@opendesign/server` and Electron. The app's entry is `main.ts`.

export { type AppOptions, type RunningApp } from "./app.ts";
