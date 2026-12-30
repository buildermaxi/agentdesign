/**
 * `@opendesign/mcp/testing`: what drives a host of the MCP in the tests of any package. Kept out of
 * the main entry: nothing in the app uses it.
 */
export {
  type Agent,
  buildWalletCard,
  type Call,
  connectAgent,
  connectAgentByStdio,
  connectAgentOver,
  workingIn,
  type ToolResult,
  type WalletCard,
} from "./testing/agent.ts";
export { traceDifferences } from "./testing/compare.ts";
export {
  type BundleContents,
  type HistoryStep,
  type HostTrace,
  runHostTrace,
  type TraceHost,
  type TraceSection,
  type TraceStep,
} from "./testing/host-trace.ts";
export { everyCall, type NamedInCalls } from "./testing/every-call.ts";
export { type InventoryEntry, toolInventory } from "./testing/inventory.ts";
export { encodePng } from "./testing/png.ts";
export { type Profile, type ProfileName, PROFILES, servedTools } from "./testing/profiles.ts";
export { type OutstandingRequest, requestReached } from "./testing/reached.ts";
export {
  type PersonEdit,
  REPLAY_AGENT,
  type ReplayHost,
  type ReplayResult,
  replayRequests,
  syntheticDesign,
} from "./testing/request-replay.ts";
export { createMemoryWorkspace } from "./testing/workspace.ts";
