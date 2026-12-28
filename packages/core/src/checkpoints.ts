/** The most checkpoints a session keeps, over every author. Beyond it, the oldest is dropped. */
export const MAX_CHECKPOINTS = 50;
export const MAX_CHECKPOINT_NAME_LENGTH = 64;

/** A checkpoint name: 1 to `MAX_CHECKPOINT_NAME_LENGTH` characters, not only spaces. */
export function isCheckpointName(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim() !== "" && value.length <= MAX_CHECKPOINT_NAME_LENGTH
  );
}

/** A point of an author's own work, which `undoAuthor` can go back to (#201). */
export type Checkpoint = {
  id: string;
  name: string;
  /** When it was set, in milliseconds. */
  time: number;
  /** How many entries of its author `undoAuthor` would undo to go back to it. */
  entries: number;
  /** The entry it follows left the history: going back to it is refused. */
  expired?: true;
};

/**
 * Why `undoAuthor` could not go back to a checkpoint; nothing changed. `unknown-checkpoint`: the
 * session has none with this ID. `foreign-checkpoint`: another author set it. `expired`: the entry
 * it follows left the history.
 */
export type CheckpointFailureReason = "unknown-checkpoint" | "foreign-checkpoint" | "expired";
export type CheckpointFailure = { ok: false; reason: CheckpointFailureReason; message: string };
