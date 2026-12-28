// The document service: files on disk and MCP with no Electron (`opendesign serve`). May depend on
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
export {
  type AssetUsage,
  openAssetUsage,
  recordingAccess,
  USAGE_FILE,
  writeDesignFile,
} from "./asset-usage.ts";
export { defaultAssetsFolder } from "./assets-folder.ts";
export {
  type AtomicWriteOps,
  type CreateFileOps,
  type CreateResult,
  createFileAtomic,
  errorMessage,
  syncFolder,
  temporaryFor,
  type WriteResult,
  writeFileAtomic,
} from "./atomic-write.ts";
export {
  BUNDLE_DESIGN,
  BUNDLE_LIMITS,
  bundlePathFor,
  designPathFor,
  exportBundle,
  type ExportResult,
  isBundlePath,
  openBundle,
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
  createDocumentService,
  type DocumentService,
  type DocumentServiceOptions,
  type DocumentView,
  type LoadedDocument,
} from "./document-service.ts";
export { withDesignLock, withLock } from "./file-lock.ts";
export {
  type CachedFace,
  type CachedFamily,
  FONT_INDEX_FILE,
  FONT_INDEX_VERSION,
  fontStylesheet,
  type FontType,
  isFontWeight,
  MAX_FONT_FILE_BYTES,
  readFontIndex,
  RENDER_FONT_PATH,
} from "./font-cache.ts";
export {
  backupBeforeMigration,
  createFolder,
  type ReadResult,
  readTextFile,
  resolvePath,
} from "./files.ts";
export { openFontLibrary } from "./font-library.ts";
export { createFontService, createInstalledFonts } from "./fonts.ts";
export { createHostClient, type HostClient, type NotThere } from "./host-client.ts";
export {
  createRemoteClient,
  readHeaders,
  readRemoteAddress,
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
export { createImageImport } from "./image-import.ts";
export { type ImageLibrary, libraryFiles, openImageLibrary } from "./image-library.ts";
export { createLibraryCleanup, type LibraryCleanup } from "./library-cleanup.ts";
export { type Library, type RenderResources, renderResources } from "./library.ts";
export { moveFile } from "./move-file.ts";
export { type NewDocument, newDocument } from "./new-document.ts";
export {
  accessibilityOf,
  captureDensity,
  captureNode,
  measureNodes,
  pageReady,
  type PageSession,
  RenderError,
  setDensity,
} from "./page.ts";
export { type HowToWrite, saveDesign, type SaveDesign } from "./save-design.ts";
export {
  THUMBNAIL_MAX_RATIO,
  THUMBNAIL_SIDE,
  thumbnailArtboard,
  thumbnailPage,
} from "./thumbnail-page.ts";
export { openZip } from "./zip.ts";
