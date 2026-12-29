// The document service: files on disk and MCP with no Electron (`agentdesign serve`). May depend on
// `@opendesign/core`, `@opendesign/mcp`, Node, `playwright-core` and `ws`. The command's entry is `main.ts`.
// What `desktop` shares comes from here: nothing that loads `playwright-core`, which would end up in
// the app's bundle.

export {
  type AppChannel,
  type ChannelPort,
  createAppChannel,
  type QuitOutcome,
  type StartedServer,
  type ToApp,
} from "./app-channel.ts";
export { type AppProcessOptions, runAppProcess } from "./app-process.ts";
export { parentPort } from "./parent-port.ts";
export type {
  AgentsAddress,
  AppHost,
  AppHostSettings,
  Discarded,
  NativeSide,
  Unsaved,
} from "./app-host.ts";
export { type AssetUsage } from "./asset-usage.ts";
export { APP_DATA, defaultAssetsFolder } from "./assets-folder.ts";
export {
  type AtomicWriteOps,
  type CreateFileOps,
  type CreateResult,
  type WriteResult,
} from "./atomic-write.ts";
export {
  BUNDLE_DESIGN,
  BUNDLE_LIMITS,
  bundlePathFor,
  designPathFor,
  type ExportResult,
  isBundlePath,
} from "./bundle.ts";
export {
  CAPTURE_START_MARGIN_MS,
  CAPTURE_TIMEOUT_MS,
  captureFailure,
  MAX_CAPTURE_PIXELS,
  RENDER_CONTENT_SECURITY_POLICY,
} from "./capture.ts";
export type {
  DocumentChange,
  DocumentFollower,
  DocumentSnapshot,
  HumanHand,
  ServedDocument,
} from "./document.ts";
export {
  type DocumentService,
  type DocumentServiceOptions,
  type DocumentView,
  type LoadedDocument,
} from "./document-service.ts";
export { createExportFiles } from "./export-files.ts";
export { serveFolder } from "./folder.ts";
export {
  type CachedFace,
  type CachedFamily,
  FONT_INDEX_FILE,
  FONT_INDEX_VERSION,
  fontStylesheet,
  type FontType,
  RENDER_FONT_PATH,
} from "./font-cache.ts";
export { type ReadResult } from "./files.ts";
export { openFontLibrary } from "./font-library.ts";
export { createFontService, createInstalledFonts } from "./fonts.ts";
export { createInvitationClient } from "./invitation-client.ts";
export { createHostClient, type HostClient, type NotThere } from "./host-client.ts";
export {
  createRemoteClient,
  lookAtServer,
  readHeaders,
  readRemoteAddress,
  type RemoteAccess,
  remoteAddress,
  type RemoteAddress,
  type RemoteClient,
} from "./remote-client.ts";
export {
  type ActionFailure,
  type ActionInput,
  type ActionOutput,
  type AddedImage as HostImage,
  type HostAction,
  type HandoverManifest,
  type HostDocument,
  type HostIdentity,
  incompatibility,
} from "./host-protocol.ts";
export { type ImageLibrary, libraryFiles, openImageLibrary } from "./image-library.ts";
export { type LibraryCleanup } from "./library-cleanup.ts";
export { type Library, type RenderResources, renderResources } from "./library.ts";
export { type NewDocument } from "./new-document.ts";
export {
  accessibilityOf,
  captureDensity,
  captureNode,
  measureNodes,
  pageReady,
  type PageSession,
  printNodes,
  RenderError,
  setDensity,
} from "./page.ts";
export { pdfPages } from "./pdf.ts";
export { type HowToWrite, type SaveDesign } from "./save-design.ts";
export { THUMBNAIL_MAX_RATIO, THUMBNAIL_SIDE } from "./thumbnail-page.ts";
export { openZip } from "./zip.ts";
