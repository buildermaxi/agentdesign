import type { Unmeasured } from "../artboards.ts";
import type { Document } from "../document.ts";
import { applyPatches, type Patch } from "../patch.ts";
import { addComment, deleteComment, replyToComment, resolveComment } from "./comments.ts";
import type { Command, CommandContext } from "./contract.ts";
import { insertHtml } from "./html.ts";
import { addMode, deleteMode, moveMode, renameMode } from "./modes.ts";
import { setNotes } from "./notes.ts";
import { deletePage, movePage, renamePage } from "./pages.ts";
import { setImageSource, setNodeProps, setSvg, setTag } from "./properties.ts";
import {
  createArtboard,
  createNode,
  createPage,
  createVariants,
  deleteNodes,
  duplicateNodes,
  moveNodes,
  setArtboardPositions,
} from "./structure.ts";
import { setStyles } from "./styles.ts";
import { setText, setTextStyles } from "./text.ts";
import { deleteToken, renameToken, setToken, setTokens } from "./tokens.ts";

/** Every command, by name. A new command is added here, and to the inverse property test. */
export const COMMANDS = {
  createPage,
  renamePage,
  deletePage,
  movePage,
  createNode,
  createArtboard,
  deleteNodes,
  moveNodes,
  setArtboardPositions,
  duplicateNodes,
  createVariants,
  setNodeProps,
  setTag,
  setText,
  setTextStyles,
  setImageSource,
  setSvg,
  setStyles,
  setToken,
  setTokens,
  deleteToken,
  renameToken,
  addMode,
  renameMode,
  deleteMode,
  moveMode,
  insertHtml,
  addComment,
  replyToComment,
  resolveComment,
  deleteComment,
  setNotes,
} as const;

export type CommandName = keyof typeof COMMANDS;
export const COMMAND_NAMES = Object.keys(COMMANDS) as CommandName[];

/** The output of command `N`, or `unknown` for a name that is not known statically. */
export type CommandOutput<N extends string> = N extends CommandName
  ? (typeof COMMANDS)[N] extends Command<infer _I, infer O>
    ? O
    : never
  : unknown;

export type CommandFailure = {
  ok: false;
  /**
   * `unknown-command`: no command has this name. `invalid-input`: the input is malformed, whatever
   * the document. `rejected`: the input is well formed but does not fit the document.
   */
  reason: "unknown-command" | "invalid-input" | "rejected";
  message: string;
  /** With `rejected`, the IDs the document has nothing for (`UnknownIdsFailure`), if any. */
  unknownIds?: string[];
  /** With `rejected`, the artboards whose rendered width the command needs (`CommandContext.widths`). */
  unmeasured?: Unmeasured;
};

export type ComputeResult<O> = { ok: true; output: O; patches: Patch[] } | CommandFailure;

export type ExecuteResult<O> =
  | {
      ok: true;
      output: O;
      /** The patches applied. */
      patches: Patch[];
      /** The patches that undo them, in the order to apply them. */
      inverse: Patch[];
    }
  | CommandFailure;

/**
 * Validates `input` and computes the patches of command `name`, without modifying `doc`.
 * Never throws on a bad name or input.
 */
export function computeCommand<N extends string>(
  doc: Document,
  name: N,
  input: unknown,
  context: CommandContext,
): ComputeResult<CommandOutput<N>> {
  if (typeof name !== "string" || !Object.hasOwn(COMMANDS, name)) {
    return {
      ok: false,
      reason: "unknown-command",
      message: `Unknown command ${JSON.stringify(String(name))}.`,
    };
  }
  const command: Command<unknown, unknown> = COMMANDS[name as CommandName];
  let parsed;
  try {
    parsed = command.parseInput(input);
  } catch {
    return { ok: false, reason: "invalid-input", message: "The input could not be read." };
  }
  if (!parsed.ok) return { ok: false, reason: "invalid-input", message: parsed.message };
  const computed = command.compute(doc, parsed.value, context);
  if (!computed.ok) {
    const { message, unknownIds, unmeasured } = computed;
    return {
      ok: false,
      reason: "rejected",
      message,
      ...(unknownIds === undefined ? {} : { unknownIds }),
      ...(unmeasured === undefined ? {} : { unmeasured }),
    };
  }
  return { ok: true, output: computed.output as CommandOutput<N>, patches: computed.patches };
}

/**
 * Runs command `name` on `doc`: validates `input`, computes the patches, then applies them in
 * place with `applyPatches`, the only step that modifies `doc`. On failure `doc` is left intact.
 * `beforeApply` runs once a successful command is computed, before it is applied: if it throws,
 * `doc` is left intact too.
 */
export function executeCommand<N extends string>(
  doc: Document,
  name: N,
  input: unknown,
  context: CommandContext,
  beforeApply?: () => void,
): ExecuteResult<CommandOutput<N>> {
  const computed = computeCommand(doc, name, input, context);
  if (!computed.ok) return computed;
  beforeApply?.();
  const applied = applyPatches(doc, computed.patches);
  if (!applied.ok) {
    // A command only emits patches that fit the document it read: this is a bug in `core`.
    throw new Error(
      `Command ${name} emitted a patch that does not apply (${applied.reason}): ${applied.message}`,
    );
  }
  return { ok: true, output: computed.output, patches: computed.patches, inverse: applied.inverse };
}
