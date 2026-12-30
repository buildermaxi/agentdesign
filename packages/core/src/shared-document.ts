import type { CommandFailure, CommandOutput, ExecuteResult } from "./commands/registry.ts";
import { computeCommand, executeCommand } from "./commands/registry.ts";
import type { CommentId } from "./comments.ts";
import type { Document } from "./document.ts";
import {
  type Edit,
  type EditCommand,
  type EditEntry,
  editIds,
  editIdsAfter,
  recordIds,
  runEdit,
  withoutRepeated,
} from "./edit.ts";
import type { IdGenerator } from "./ids.ts";
import {
  applyPatches,
  type JsonObject,
  type JsonValue,
  type Patch,
  type PathSegment,
} from "./patch.ts";
import { type Author, type GestureEnd, type HistoryResult, MERGE_WINDOW_MS } from "./session.ts";
import {
  copyOfInput,
  type SyncClient,
  type SyncClientOptions,
  type SyncDraft,
  type SyncStep,
} from "./sync-client.ts";
import type { SyncChange, SyncOutcome, SyncOutcomeFailure } from "./sync-protocol.ts";

/**
 * A document that lives on a host, edited without waiting for it (#267). What it shows is the last
 * document the host confirmed (`SyncClient.document`), with what the person did and the host has not
 * answered run on top. Each change of someone else goes under that, and what no longer holds over it
 * stops there, kept as a draft. The host decides by the same rules (`runEdit`): once it answered
 * everything, both hold the same document.
 */

const HUMAN: Author = { kind: "human" };

/** How often an open gesture says that it goes on: agents' writes wait `RESERVATION_MS` after each. */
export const RENEW_MS = 2_000;

/**
 * What the person's hand does to a document: a `Session`'s methods, as far as they go. An undo or a
 * redo outside a gesture is only asked: what it changes comes back as the host's change.
 */
export type SharedDocument = {
  readonly client: SyncClient;
  /**
   * The document shown, `null` before the first. Changed in place, and another object after
   * `onReset`. Only read it.
   */
  readonly document: Document | null;
  /** Whether the person may change it: the host lets this view write, and it is the editor. */
  readonly editable: boolean;
  readonly gesture: Author | null;
  /** The person did something here that the host has not answered, or not been asked: only here. */
  readonly unanswered: boolean;
  /**
   * The number of the last thing the person did that only this view has: not answered, or refused and
   * kept. Greater once they do another. `null` with none.
   */
  readonly lastUnsent: number | null;
  /**
   * What there is to undo is the host's to know. With no word of it (`SyncClient.state`), it is
   * asked all the same: an answer that there is nothing changes nothing.
   */
  readonly canUndo: boolean;
  readonly canRedo: boolean;
  beginGesture(meta: { time: number }): void;
  /** Input came in the open gesture, which is still going on at `time`. */
  renewGesture(time: number): void;
  /** Runs a command at once, in the open gesture or as an edit of its own. */
  execute<N extends string>(
    name: N,
    input: unknown,
    meta: { time: number },
  ): ExecuteResult<CommandOutput<N>>;
  commitGesture(): GestureEnd;
  cancelGesture(): GestureEnd;
  /** During a gesture, cancels it, and returns the patches applied. Else asks, and returns none. */
  undo(): HistoryResult;
  redo(): HistoryResult;
  /** Asks to undo what agents changed for a comment: the change comes before the answer. */
  undoComment(id: CommentId): Promise<SyncOutcome>;
  /**
   * Makes what draft `n` holds again, over the document as it is now: the person saw what changed
   * and wants it all the same. The draft is gone once it is asked for. A failure changes nothing.
   */
  again(n: number, meta: { time: number }): { ok: true } | { ok: false; message: string };
};

/** What a `SyncClient` needs of who has the document, all but its network. */
export type SharedClientOptions = Omit<SyncClientOptions, "transport" | "timers">;

export type SharedDocumentOptions = Omit<SharedClientOptions, "onAnswer"> & {
  connect(options: SharedClientOptions): SyncClient;
  /** Tells the IDs created here from any other view's: `EDIT_VIEW_LENGTH` characters in base 36. */
  idSuffix: string;
  /** The document shown holds `patches` now, which no method called here returned. */
  onShown?(patches: readonly Patch[]): void;
  /** The open gesture was taken back, its commands kept as a draft: `onShown` was told first. */
  onStopped?(): void;
  /** The host answered an operation: what it refused is a draft by now. */
  onAnswered?(): void;
  /** An undo or a redo was refused, though there was something to take back. */
  onStepRefused?(kind: "undo" | "redo", refusal: SyncOutcomeFailure): void;
};

/** What the host has not answered, or the open gesture. */
type Operation = {
  n: number;
  /** `null` for an edit. */
  step: SyncStep | null;
  time: number;
  ids: string;
  /** The IDs it creates next. */
  next: IdGenerator;
  commands: EditCommand[];
  /** Once asked: what others changed since, all of which the host checks it against too. */
  unseen: Patch[];
  /** What it changed in the document shown, over the operations before it. */
  undo: Patch[];
  redo: Patch[];
  /** Not shown until its answer: the document was read again since it was made. */
  hidden: boolean;
};

export function createSharedDocument(options: SharedDocumentOptions): SharedDocument {
  const { connect, idSuffix, onShown, onStopped, onAnswered, onStepRefused, ...rest } = options;
  let shown: Document | null = null;
  /** In the order they were made. */
  let pending: Operation[] = [];
  let gesture: Operation | null = null;
  /** When the open gesture last said that it goes on. */
  let renewed = 0;
  /** When the last edit made was a command, not a gesture or a step: when it was. */
  let lastCommand: number | null = null;

  const client = connect({
    ...rest,
    onStatus(status) {
      // What a gesture said while there was no link is lost.
      if (status.state === "live" && gesture !== null) client.reserve(gesture.n);
      rest.onStatus?.(status);
    },
    onReset: reset,
    onChange(change) {
      changed(change);
      rest.onChange?.(change);
    },
    onAnswer: answered,
    onEditor(who) {
      if (who !== "self") {
        stop({
          ok: false,
          reason: "not-editing",
          message: "Another view edits the document now.",
        });
      }
      rest.onEditor?.(who);
    },
  });
  const isOver = () => client.status.state === "closed" || client.status.state === "failed";
  const editable = () =>
    shown !== null && !isOver() && client.features.includes("write") && client.editor === "self";

  function opened(): Document {
    if (shown === null) throw new Error("There is no document yet.");
    return shown;
  }

  function reset(document: Document): void {
    // Made over another document, or one with changes nobody can tell: it is not made here.
    const taken = takeGesture();
    for (const operation of pending) {
      Object.assign(operation, { undo: [], redo: [], unseen: [], hidden: true });
    }
    lastCommand = null;
    shown = copyOf(document) as Document;
    if (taken !== null) {
      setAside(taken, {
        ok: false,
        reason: "expired-generation",
        message: "The file was read again while this was made.",
      });
    }
    rest.onReset?.(shown);
  }

  // What the person does.

  function begin(time: number, ask: Operation["step"] = null, ids?: string): Operation {
    const n = client.begin();
    const suffix = ids ?? editIds(idSuffix, n);
    return {
      n,
      step: ask,
      time,
      ids: suffix,
      next: editIdsAfter(suffix, []),
      commands: [],
      unseen: [],
      undo: [],
      redo: [],
      hidden: false,
    };
  }

  /** Runs a command in the document shown, as part of `operation`. */
  function run<N extends string>(
    operation: Operation,
    name: N,
    given: unknown,
  ): ExecuteResult<CommandOutput<N>> {
    const doc = opened();
    // As it travels, so that the host reads the same.
    const input = copyOfInput(given);
    const recorded = recordIds(operation.next);
    const context = { ids: recorded.ids, author: HUMAN, time: operation.time };
    const result = executeCommand(doc, name, input, context);
    if (!result.ok || result.patches.length === 0) {
      // Left out of the operation, so the IDs it took are not used.
      if (recorded.given.length > 0) {
        operation.next = editIdsAfter(operation.ids, operation.commands);
      }
      return result;
    }
    operation.commands.push({ name, input, copied: recorded.copied, created: recorded.given });
    operation.undo = result.inverse.concat(operation.undo);
    operation.redo = operation.redo.concat(result.patches);
    return result;
  }

  /** Runs the commands of `operation` again, over `theirs`. All or nothing. */
  function runAgain(
    operation: Operation,
    theirs: readonly Patch[],
    touched: Touched | null,
  ): { ok: true } | SyncOutcomeFailure {
    const doc = opened();
    let undo: Patch[] = [];
    const ran = runEdit(operation, theirs, (name, input, ids) => {
      const context = { ids, author: HUMAN, time: operation.time };
      const computed = computeCommand(doc, name, input, context);
      if (!computed.ok) return computed;
      touched?.add(computed.patches);
      const inverse = apply(doc, computed.patches);
      undo = inverse.concat(undo);
      return { ...computed, inverse };
    });
    if (!ran.ok) {
      apply(doc, undo);
      return ran;
    }
    operation.undo = undo;
    operation.redo = ran.patches;
    operation.next = ran.ids;
    return ran;
  }

  /**
   * Leaves out the commands of `operation` that later ones made useless, when the document is the
   * same without them: a long drag is one move for the host.
   */
  function shorten(operation: Operation): void {
    const commands = withoutRepeated(operation.commands);
    if (commands === operation.commands) return;
    const doc = opened();
    const { undo, redo } = operation;
    const touched = new Touched(doc);
    touched.add(undo);
    apply(doc, undo);
    const shorter: Operation = { ...operation, commands: [...commands] };
    const same = runAgain(shorter, [], touched).ok && touched.changes().length === 0;
    // One that ends where it began changes nothing, and is still a step of the history.
    if (same && shorter.redo.length > 0) {
      Object.assign(operation, shorter);
      return;
    }
    // The patches that undo `undo` are what it did, whatever the values in between.
    if (shorter.redo !== redo) apply(doc, shorter.undo);
    apply(doc, redo);
  }

  function commit(operation: Operation, entry: EditEntry): void {
    pending.push(operation);
    const { ids, commands } = operation;
    void client.edit(operation.n, { ids, entry, commands } satisfies Edit).then(onAnswered);
  }

  function takeGesture(): Operation | null {
    const taken = gesture;
    gesture = null;
    return taken;
  }

  /** Ends the open gesture without the person: what it did is taken back, and kept as a draft. */
  function stop(refusal: SyncOutcomeFailure): void {
    const taken = takeGesture();
    if (taken === null) return;
    apply(opened(), taken.undo);
    client.release(taken.n);
    setAside(taken, refusal);
    if (taken.undo.length > 0) onShown?.(taken.undo);
    onStopped?.();
  }

  function setAside({ n, ids, commands }: Operation, refusal: SyncOutcomeFailure): void {
    if (commands.length === 0) return;
    client.setAside(n, { kind: "edit", ids, entry: "gesture", commands }, refusal);
  }

  function step(kind: "undo" | "redo"): HistoryResult {
    if (gesture !== null) return { ok: true, patches: cancel().patches };
    void askStep(kind, (n) => client[kind](n));
    return { ok: true, patches: [] };
  }

  /** Not shown before the answer: what a step takes back is in the host's history alone. */
  async function askStep(
    kind: SyncStep,
    asks: (n: number) => Promise<SyncOutcome>,
  ): Promise<SyncOutcome> {
    lastCommand = null;
    const operation = begin(0, kind);
    pending.push(operation);
    const outcome = await asks(operation.n);
    onAnswered?.();
    return outcome;
  }

  /** Whether the history has something, by what the host said last and what it has not answered. */
  const canStep = (known: boolean | undefined) =>
    editable() && (known !== false || pending.length > 0 || (gesture?.commands.length ?? 0) > 0);

  function cancel(): GestureEnd {
    if (gesture === null) throw new Error("There is no gesture to end.");
    const { n, undo } = gesture;
    apply(opened(), undo);
    gesture = null;
    // The host never hears of its commands, nor of its IDs, which no other operation has.
    client.release(n);
    return { patches: undo, changed: false, committed: [] };
  }

  // What the host says.

  function changed(change: SyncChange): void {
    const doc = opened();
    const { patches, n } = change;
    const operation = n === null ? undefined : pending.find((each) => each.n === n);
    const isEdit = operation?.step === null;
    if (isEdit && operation === pending[0] && sameJson(operation.redo, patches)) {
      // The usual answer: the host made the change that shows already.
      pending.shift();
      return;
    }
    if (operation === undefined && pending.length === 0 && (gesture?.commands.length ?? 0) === 0) {
      apply(doc, patches);
      onShown?.(patches);
      return;
    }
    // An edit of its own comes here when the answer to one before it was lost in a cut. The person
    // knew it when they made what follows; not what an undo did.
    project(patches, operation ?? null, isEdit ? [] : patches);
  }

  /** An operation that still waits here made no change to tell of, or none that will come. */
  function answered(n: number, outcome: SyncOutcome): void {
    const operation = pending.find((each) => each.n === n);
    if (operation === undefined) return;
    const { step: kind } = operation;
    if (operation.redo.length === 0) pending = pending.filter((each) => each !== operation);
    else project([], operation, []);
    if (outcome.ok || kind === null || kind === "undo-comment") return;
    if (outcome.reason === "nothing-to-undo" || outcome.reason === "nothing-to-redo") return;
    onStepRefused?.(kind, outcome);
  }

  /**
   * Shows the document again: `patches` are made to the confirmed one, `done` is no longer
   * pending, and the other operations run again on top, over `theirs`. Told is only what differs in
   * the end, so that a node being typed in or dragged stays as it is.
   */
  function project(
    patches: readonly Patch[],
    done: Operation | null,
    theirs: readonly Patch[],
  ): void {
    const doc = opened();
    const touched = new Touched(doc);
    const over = gesture === null ? pending : [...pending, gesture];
    for (const { undo } of over.toReversed()) {
      touched.add(undo);
      apply(doc, undo);
    }
    touched.add(patches);
    apply(doc, patches);
    pending = pending.filter((each) => each !== done);
    for (const operation of pending) {
      if (operation.step !== null || operation.hidden) continue;
      operation.unseen = operation.unseen.concat(theirs);
      // The host decides, and its answer is on its way. By the same rule it refuses this one, which
      // shows nothing from now on: the change that beats it is seen at once, and what the person
      // does next is over it.
      if (!runAgain(operation, operation.unseen, touched).ok) {
        operation.undo = [];
        operation.redo = [];
      }
    }
    let stopped = false;
    if (gesture !== null && gesture.commands.length > 0) {
      const ran = runAgain(gesture, theirs, touched);
      if (!ran.ok) {
        // The person is doing something the change does not allow: it stops here.
        const taken = takeGesture() as Operation;
        client.release(taken.n);
        setAside(taken, ran);
        stopped = true;
      }
    }
    const told = touched.changes();
    if (told.length > 0) onShown?.(told);
    if (stopped) onStopped?.();
  }

  return {
    client,
    get document() {
      return shown;
    },
    get editable() {
      return editable();
    },
    get gesture() {
      return gesture === null ? null : HUMAN;
    },
    get unanswered() {
      return client.pending > 0 || (gesture?.commands.length ?? 0) > 0;
    },
    get lastUnsent() {
      const own = [...pending, ...client.drafts].map(({ n }) => n);
      if ((gesture?.commands.length ?? 0) > 0) own.push(gesture!.n);
      return own.length === 0 ? null : Math.max(...own);
    },
    get canUndo() {
      return canStep(client.state?.canUndo);
    },
    get canRedo() {
      return canStep(client.state?.canRedo);
    },
    beginGesture({ time }) {
      if (gesture !== null) throw new Error("A gesture is open already.");
      if (!editable()) throw new Error("This view does not edit the document.");
      gesture = begin(time);
      renewed = time;
      client.reserve(gesture.n);
    },
    renewGesture(time) {
      if (gesture === null || Math.abs(time - renewed) < RENEW_MS) return;
      renewed = time;
      client.reserve(gesture.n);
    },
    execute(name, input, { time }) {
      if (gesture !== null) return run(gesture, name, input);
      if (!editable()) return notEditable();
      const operation = begin(time);
      const result = run(operation, name, input);
      if (operation.commands.length > 0) {
        const since = lastCommand === null ? Infinity : time - lastCommand;
        lastCommand = time;
        commit(operation, since >= 0 && since <= MERGE_WINDOW_MS ? "merged" : "command");
      }
      return result;
    },
    commitGesture() {
      const taken = takeGesture();
      if (taken === null) throw new Error("There is no gesture to end.");
      if (taken.commands.length === 0) {
        client.release(taken.n);
        return { patches: [], changed: false, committed: [] };
      }
      shorten(taken);
      lastCommand = null;
      const committed = [...taken.redo];
      commit(taken, "gesture");
      return { patches: [], changed: true, committed };
    },
    cancelGesture: cancel,
    undo: () => step("undo"),
    redo: () => step("redo"),
    async undoComment(id) {
      // Over what the person is doing, which goes back first as for any undo.
      if (gesture !== null) {
        const { patches } = cancel();
        if (patches.length > 0) onShown?.(patches);
      }
      return askStep("undo-comment", (n) => client.undoComment(id, n));
    },
    again(n, { time }) {
      const draft: SyncDraft | undefined = client.drafts.find((each) => each.n === n);
      if (draft?.operation.kind !== "edit") return { ok: false, message: "It is not kept here." };
      if (gesture !== null || !editable()) return notEditable();
      const { ids, commands } = draft.operation;
      // Under the IDs it had: a draft made after it may name what it creates.
      const operation: Operation = { ...begin(time, null, ids), commands: [...commands] };
      const ran = runAgain(operation, [], null);
      if (!ran.ok) return { ok: false, message: ran.message };
      client.discard(n);
      if (operation.redo.length === 0) return { ok: true };
      lastCommand = null;
      const { redo } = operation;
      commit(operation, "gesture");
      onShown?.(redo);
      return { ok: true };
    },
  };
}

const notEditable = (): CommandFailure => ({
  ok: false,
  reason: "rejected",
  message: "This view does not edit the document.",
});

/** Applies patches made for `doc`, which therefore fit it. Returns those that undo them. */
function apply(doc: Document, patches: readonly Patch[]): Patch[] {
  const result = applyPatches(doc, patches);
  if (!result.ok) throw new Error(`A patch does not fit the document shown: ${result.message}`);
  return result.inverse;
}

const copyOf = (value: unknown): unknown => JSON.parse(JSON.stringify(value));
const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** The nodes, places, pages… of `doc` that patches change, each as it was before the first did. */
class Touched {
  readonly #doc: Document;
  readonly #before = new Map<string, { path: PathSegment[]; value: JsonValue | undefined }>();

  constructor(doc: Document) {
    this.#doc = doc;
  }

  /** `patches` are about to be applied. */
  add(patches: readonly Patch[]): void {
    for (const patch of patches) {
      const path = patch.path.slice(0, 2);
      const key = path.join("\n");
      if (this.#before.has(key)) continue;
      const value = valueAt(this.#doc, path);
      this.#before.set(key, {
        path,
        value: value === undefined ? undefined : (copyOf(value) as JsonValue),
      });
    }
  }

  /** What differs from before, as patches that would make it so. */
  changes(): Patch[] {
    const patches: Patch[] = [];
    for (const { path, value } of this.#before.values()) {
      compare(value, valueAt(this.#doc, path), path, patches);
    }
    return patches;
  }
}

function valueAt(doc: Document, path: readonly PathSegment[]): JsonValue | undefined {
  let value: JsonValue | undefined = doc;
  for (const key of path) {
    if (!isObject(value) || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}

/** Adds to `patches` those that turn `before` into `after`, and touch nothing that is the same. */
function compare(
  before: JsonValue | undefined,
  after: JsonValue | undefined,
  path: PathSegment[],
  patches: Patch[],
): void {
  if (after === undefined) {
    if (before !== undefined) patches.push({ op: "remove", path });
  } else if (before === undefined) patches.push({ op: "add", path, value: after });
  else if (isObject(before) && isObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      const [was, is] = [before, after].map((one) =>
        Object.hasOwn(one, key) ? one[key] : undefined,
      );
      compare(was, is, [...path, key], patches);
    }
  } else if (!sameJson(before, after)) patches.push({ op: "update", path, value: after });
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
