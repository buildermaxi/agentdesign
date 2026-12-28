// Renderer: scene, camera, HUD, text, panels. May depend on `@opendesign/core` and the DOM.
// The renderer's entry is `main.ts`.

export { type RendererOptions, startRenderer } from "./app.ts";
export { ARTBOARD_GAP_PX, createScene, type Scene } from "./scene.ts";
export { connectDocument } from "./sync.ts";
export { createEditor, type Editor, type EditorOptions } from "./editor.ts";
