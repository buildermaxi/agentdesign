import {
  assetHash,
  canonicalJson,
  type CommandName,
  type Document,
  type JsonValue,
  listAssetReferences,
  openDocument,
} from "@opendesign/core";
import type { ToolError } from "../tools.ts";
import { type Agent, buildWalletCard, connectAgent, expectSame, type ToolResult } from "./agent.ts";
import { createNormalizer, fingerprint, type Normalizer } from "./normalize.ts";
import type { OutstandingRequest } from "./reached.ts";

/**
 * One design session, given to every host that serves the MCP: agents over HTTP, the human, and
 * another program writing on the disk. What it records is what a host must keep when the ownership
 * of the documents moves: replies, refusals, authors, undo steps and canonical JSON.
 * `docs/server.md` says how a new host joins.
 */

/** What a bundle holds. */
export type BundleContents = {
  /** The design's text. */
  design: string;
  /** The SHA-256 of each image in it, sorted. */
  images: string[];
};

export type HistoryStep = { ok: true } | { ok: false; reason: string };

/** What the trace needs of a host, besides its MCP server. A `file` is the path of an open one. */
export type TraceHost = {
  /** The endpoint of its MCP server, with the services `assets`, `app` and `transactions`. */
  url: string;
  /**
   * An empty folder of its own, links resolved. The trace starts as a first launch does: no document
   * is open, and the host knows no file (`list_files`).
   */
  folder: string;
  /** Where `create_file` puts a file given a name only: empty too, a name taken is refused. */
  projectsFolder: string;
  /** The time, in ms since the epoch, of every command run from now on. It only goes up. */
  setTime(ms: number): Promise<void>;
  /** The canonical text of the document as the host holds it, saved or not. */
  text(file: string): Promise<string>;
  /** Writes the last changes to disk now. False when the file may not be written. */
  save(file: string): Promise<boolean>;
  /**
   * Resolves once the next request of that kind is at the document, asked before it is sent: what
   * follows then happens during the request. `requestReached` does it for a `DocumentHost`.
   */
  requestReached(file: string, request: OutstandingRequest): Promise<void>;
  /** What the human does in the window: what it shows is theirs to change, never an agent's. */
  human: {
    /** Goes to the tab of the file. */
    goTo(file: string): Promise<void>;
    run(
      file: string,
      command: CommandName,
      input: unknown,
    ): Promise<{ ok: true; output: object } | { ok: false; reason: string; message: string }>;
    undo(file: string): Promise<HistoryStep>;
    redo(file: string): Promise<HistoryStep>;
    /** Gives the file another name, without its extension, in its folder. */
    rename(file: string, name: string): Promise<void>;
    /** Closes the file. False when its last changes are not on disk; asked again, discards them. */
    close(file: string): Promise<boolean>;
    /** Exports the document shown, `file`, as a bundle next to it. Gives the bundle's path. */
    exportBundle(file: string): Promise<string>;
    /** Opens the bundle, its design extracted next to it. Gives the design's path. */
    openBundle(bundle: string): Promise<string>;
  };
  readBundle(bundle: string): Promise<BundleContents>;
  /** The disk, as another program sees it. */
  disk: {
    /** `null` when nothing is there. */
    read(path: string): Promise<string | null>;
    write(path: string, text: string): Promise<void>;
    /** The folders above `to` are created. */
    copy(from: string, to: string): Promise<void>;
  };
};

/**
 * One thing done, and what came of it. `documents`: the open documents it changed, each with the
 * fingerprint of its canonical JSON (`fingerprint`), so the undo of a step shows the one before it.
 */
export type TraceStep = {
  /** The agent's name, `human`, or `disk` for another program. */
  by: string;
  does: string;
  with?: JsonValue;
  reply?: JsonValue;
  /** The error of a call that must fail, or the text of one its schema refused. */
  refused?: JsonValue;
  documents?: Record<string, string>;
};
export type TraceSection = {
  name: string;
  steps: TraceStep[];
  /** A whole document at the end of the section, by path. */
  documents?: Record<string, JsonValue>;
};
export type HostTrace = { sections: TraceSection[] };

/** Every command has a time of its own, but in a burst: no time is later than the real one. */
const START = Date.UTC(2026, 0, 1);
const STEP_MS = 1000;

/**
 * Failures whose words are the host's own (a path on its disk, an error of the system): only the
 * reason is kept.
 */
const HOST_WORDED: ReadonlySet<string> = new Set([
  "already-exists",
  "invalid-file",
  "read-failed",
  "write-failed",
]);

/** A red pixel, as a PNG, and the reference of an image no library holds. */
const PIXEL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const MISSING_IMAGE = `asset://${"0".repeat(63)}1`;

type Output = Record<string, unknown>;

function createRecorder(host: TraceHost, normalizer: Normalizer) {
  const sections: TraceSection[] = [];
  /** The fingerprint of each open document after the last step. */
  const open = new Map<string, string>();
  /** The last cursor of the observer, by file. */
  const cursors = new Map<string, string>();
  let now = START;
  let bursting = false;

  async function read(file: string): Promise<{ raw: Document; normalized: JsonValue }> {
    const text = await host.text(file);
    const raw = JSON.parse(text) as Document;
    if (canonicalJson(raw as unknown as JsonValue) !== text) {
      throw new Error(`The text of ${file} is not canonical JSON.`);
    }
    normalizer.learnDocument(raw);
    return { raw, normalized: normalizer.document(raw) };
  }

  /** Runs one step, then records what it did to each open document. */
  async function step(
    by: string,
    does: string,
    input: unknown,
    run: () => Promise<Pick<TraceStep, "reply" | "refused">>,
  ): Promise<void> {
    if (!bursting) now += STEP_MS;
    await host.setTime(now);
    const outcome = await run();
    const documents: Record<string, string> = {};
    for (const file of open.keys()) {
      // oxlint-disable-next-line no-await-in-loop -- in the order of the files: IDs are labelled as met
      const after = fingerprint((await read(file)).normalized);
      if (after === open.get(file)) continue;
      open.set(file, after);
      documents[String(normalizer.value(file))] = after;
    }
    const section = sections.at(-1);
    if (section === undefined) throw new Error("No section begun.");
    section.steps.push({
      by,
      does,
      ...(input === undefined ? {} : { with: normalizer.value(input) }),
      ...outcome,
      ...(Object.keys(documents).length === 0 ? {} : { documents }),
    });
  }

  const recorder = {
    sections,
    section(name: string): void {
      sections.push({ name, steps: [] });
    },
    /** Follows a document from now on, open under `file`. */
    async opened(file: string): Promise<void> {
      open.set(file, fingerprint((await read(file)).normalized));
    },
    gone(file: string): void {
      open.delete(file);
    },
    renamed(from: string, to: string): void {
      const known = open.get(from);
      open.delete(from);
      if (known !== undefined) open.set(to, known);
      const cursor = cursors.get(from);
      if (cursor !== undefined) cursors.set(to, cursor);
    },
    /** Runs `body` with every command at one time: one author's are then one undo step. */
    async burst(body: () => Promise<void>): Promise<void> {
      now += STEP_MS;
      bursting = true;
      await body();
      bursting = false;
    },
    /**
     * Calls a tool that must succeed. Gives its output as it came. `sent`: the call, when it was
     * sent before and is answered only now.
     */
    async call<T = Output>(
      agent: Agent,
      tool: string,
      args: Output = {},
      sent?: Promise<ToolResult>,
    ): Promise<T> {
      let output: Output | undefined;
      await step(agent.name, tool, args, async () => {
        const result = await (sent ?? agent.call(tool, args));
        const shown = result.content[0]?.text ?? "";
        if (result.isError === true || result.structuredContent === undefined) {
          throw new Error(`${agent.name}'s ${tool} failed: ${shown}`);
        }
        output = result.structuredContent;
        // The same JSON as text, for clients that do not read structured content.
        expectSame(`the text of ${tool}'s reply`, JSON.parse(shown), output);
        normalizer.learn(output);
        return { reply: normalizer.value(steady(tool, output)) };
      });
      return output as T;
    },
    /** Calls a tool that must fail, for `reason`, or before it runs when that is `schema`. */
    async refuse(agent: Agent, tool: string, args: Output, reason: string): Promise<void> {
      await step(agent.name, tool, args, async () => {
        const result = await agent.call(tool, args);
        const shown = result.content[0]?.text ?? "";
        if (result.isError !== true) {
          throw new Error(`${agent.name}'s ${tool} was not refused (${reason}): ${shown}`);
        }
        const error = (result.structuredContent as { error?: ToolError } | undefined)?.error;
        expectSame(`why ${tool} was refused (${shown})`, error?.reason ?? "schema", reason);
        if (error === undefined) return { refused: normalizer.value(shown) };
        const { message: _, ...rest } = error;
        const kept = error.kind === "file" && HOST_WORDED.has(reason) ? rest : error;
        return { refused: normalizer.value(kept) };
      });
    },
    /** The human runs a command that must succeed. */
    async human<T = Output>(file: string, command: CommandName, input: Output): Promise<T> {
      let output: object = {};
      await step("human", command, { ...input, file }, async () => {
        const result = await host.human.run(file, command, input);
        if (!result.ok) throw new Error(`The human's ${command} failed: ${result.message}`);
        ({ output } = result);
        normalizer.learn(output);
        return { reply: normalizer.value(output) };
      });
      return output as T;
    },
    /** Anything else the human or another program does. `run` gives what is recorded of it. */
    async does<T>(by: "human" | "disk", what: string, input: Output, run: () => Promise<T>) {
      let result: T | undefined;
      await step(by, what, input, async () => {
        result = await run();
        return result === undefined ? {} : { reply: normalizer.value(result) };
      });
      return result as T;
    },
    /** Saves `file`, which must work: the disk then holds exactly the document. */
    async save(file: string): Promise<void> {
      if (!(await host.save(file))) throw new Error(`${file} was not saved.`);
      expectSame(`the file ${file}`, await host.disk.read(file), await host.text(file));
    },
    /** Every change of `file` since the observer last looked, whoever made it. */
    async changes(observer: Agent, file: string): Promise<void> {
      const since = cursors.get(file);
      const { cursor } = await recorder.call<{ cursor: string }>(observer, "wait_for_changes", {
        ...(since === undefined ? {} : { since }),
        authors: "all",
        timeoutMs: 0,
        file,
      });
      cursors.set(file, cursor);
    },
    /** The observer waited for the changes of `file` up to `cursor` by itself. */
    seen(file: string, cursor: string): void {
      cursors.set(file, cursor);
    },
    cursor(file: string): string {
      return cursors.get(file) ?? "";
    },
    fingerprintOf: async (file: string) => fingerprint((await read(file)).normalized),
    /** Keeps the whole of `file` with the section: what its last fingerprint stands for. */
    async keep(file: string): Promise<void> {
      const { normalized } = await read(file);
      const documents = { [String(normalizer.value(file))]: normalized };
      Object.assign(sections.at(-1) ?? {}, { documents });
    },
  };
  return recorder;
}

/** `output` of `tool` without what no two runs share: the host's clock, version and words. */
function steady(tool: string, output: Output): Output {
  switch (tool) {
    case "get_guide":
      // Its text is the package's own, whatever the host: `guide.test.ts` reads it.
      return { ...output, guide: "<guide>" };
    case "get_document_info": {
      const document = output.document as { lastSave: { ok: boolean } | null } | null;
      // Why a save failed is the host's to word.
      const lastSave =
        document === null || document.lastSave === null ? null : { ok: document.lastSave.ok };
      return {
        ...output,
        appVersion: "<version>",
        document: document === null ? null : { ...document, lastSave },
      };
    }
    case "list_files": {
      const files = output.files as Output[];
      return {
        ...output,
        files: files.map((file) => Object.assign({}, file, { modified: "<time>" })),
      };
    }
    case "wait_for_changes": {
      // When the host heard of it: the clock of the process, not the one of the commands.
      const changes = output.changes as Output[];
      return {
        ...output,
        changes: changes.map((change) => Object.assign({}, change, { time: "<time>" })),
      };
    }
    default:
      return output;
  }
}

/**
 * Runs the whole trace on `host` and gives its record, the same for every host that behaves the
 * same. Throws at the first call that does not end as the session needs: nothing after it would mean
 * anything.
 */
export async function runHostTrace(host: TraceHost): Promise<HostTrace> {
  const normalizer = createNormalizer([
    [host.folder, "/work"],
    [host.projectsFolder, "/projects"],
  ]);
  const agents = await Promise.all(
    ["builder", "second", "observer"].map((name) => connectAgent(host.url, name)),
  );
  try {
    const [builder, second, observer] = agents as [Agent, Agent, Agent];
    const recorder = createRecorder(host, normalizer);
    await playSession(host, recorder, { builder, second, observer });
    return { sections: recorder.sections };
  } finally {
    await Promise.all(agents.map((agent) => agent.close()));
  }
}

async function playSession(
  host: TraceHost,
  trace: ReturnType<typeof createRecorder>,
  { builder, second, observer }: Record<"builder" | "second" | "observer", Agent>,
): Promise<void> {
  const inFolder = (name: string) => `${host.folder}/${name}.opendesign`;
  const wallet = inFolder("trace-wallet");
  const copy = inFolder("trace-copy");

  trace.section("files");
  await trace.call(builder, "get_guide", { topic: "workflow" });
  await trace.call(builder, "get_document_info");
  await trace.refuse(builder, "get_tree", {}, "no-document-open");
  await trace.call(builder, "create_file", { path: wallet });
  await trace.opened(wallet);
  await trace.changes(observer, wallet);
  await trace.refuse(builder, "create_file", { path: wallet }, "already-exists");
  await trace.refuse(builder, "create_file", { path: "relative.opendesign" }, "invalid-path");
  await trace.refuse(builder, "create_file", { path: wallet, name: "Both" }, "schema");
  await trace.refuse(builder, "open_file", { path: inFolder("trace-nothing") }, "read-failed");
  await trace.call(builder, "get_document_info");
  await trace.call(builder, "list_files", { query: "trace-wallet" });

  trace.section("card");
  const { pageId, board, card, title, amount, value, send, cancel } = await buildWalletCard(
    (tool, args) => trace.call(builder, tool, args),
  );
  await trace.changes(observer, wallet);
  await trace.keep(wallet);

  trace.section("every other document tool");
  await trace.call(builder, "find_nodes", { name: "send", type: "Text" });
  await trace.call(builder, "find_nodes", { token: "--brand", limit: 1 });
  await trace.call(builder, "get_node", { nodeIds: [title, send], compact: true });
  const { nodeIds: duplicated } = await trace.call<{ nodeIds: [string] }>(
    builder,
    "duplicate_nodes",
    { nodeIds: [card] },
  );
  await trace.call(builder, "set_node_props", {
    nodeIds: duplicated,
    name: "Card · draft",
    hidden: true,
  });
  const { matches } = await trace.call<{ matches: { id: string }[] }>(builder, "find_nodes", {
    name: "Amount",
    type: "Frame",
    under: duplicated[0],
  });
  await trace.call(builder, "insert_html", {
    replace: matches[0]?.id,
    html:
      `<div data-od-name="Amounts" style="display: flex; flex-direction: column">` +
      `<od-clone node="${amount}"></od-clone><od-clone node="${amount}"></od-clone></div>`,
  });
  const { named } = await trace.call<{ named: { id: string; name: string }[] }>(
    builder,
    "insert_html",
    {
      parent: board,
      index: 0,
      html:
        `<div data-od-name="Bar" style="display: flex; gap: 8px; width: 10furlongs">` +
        `<svg data-od-name="Icon" viewBox="0 0 24 24" width="24" height="24">` +
        `<path d="M4 12h16" stroke="currentColor"/></svg>` +
        `<p data-od-name="Note">Pay <b>now</b> or later</p></div>`,
    },
  );
  const [icon, note] = ["Icon", "Note"].map(
    (name) => named.find((node) => node.name === name)?.id,
  ) as [string, string];
  await trace.call(builder, "set_svg", {
    nodeId: icon,
    markup: `<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8" fill="currentColor"/></svg>`,
  });
  await trace.call(builder, "set_text_styles", {
    nodeId: note,
    start: 0,
    end: 3,
    style: "text-decoration: underline",
  });
  await trace.call(builder, "set_text", {
    updates: [
      { nodeId: note, html: "Pay <i>today</i>" },
      { nodeId: value, text: "0.021 BTC" },
    ],
  });
  await trace.call(builder, "set_styles", {
    nodeIds: [card],
    style: "position: sticky; margin-top: 8px; color: nonsense",
  });

  const { pageId: drafts } = await trace.call<{ pageId: string }>(builder, "create_page", {
    name: "Drafts",
  });
  await trace.call(builder, "rename_page", { pageId: drafts, name: "Archive" });
  await trace.call(builder, "move_page", { pageId: drafts, index: 0 });
  await trace.call(builder, "duplicate_nodes", { nodeIds: [board], parent: drafts });
  await trace.call(builder, "get_tree", { depth: 1 });
  await trace.call(builder, "delete_page", { pageId: drafts });
  const { nodeIds: variants } = await trace.call<{ nodeIds: string[] }>(
    builder,
    "create_variants",
    { artboardId: board, count: 2, names: ["Bold", "Calm"] },
  );
  await trace.call(builder, "delete_nodes", { nodeIds: variants });

  await trace.call(builder, "set_token", { name: "--gap", type: "dimension", value: "4px" });
  await trace.call(builder, "delete_token", { name: "--gap" });
  await trace.call(builder, "rename_mode", { name: "default", newName: "light" });
  await trace.call(builder, "add_mode", { name: "dark" });
  await trace.call(builder, "add_mode", { name: "print" });
  await trace.call(builder, "move_mode", { name: "print", index: 0 });
  await trace.refuse(builder, "delete_mode", { name: "print" }, "rejected");
  await trace.call(builder, "move_mode", { name: "light", index: 0 });
  await trace.call(builder, "delete_mode", { name: "print" });
  await trace.call(builder, "set_token", {
    name: "--ink",
    type: "color",
    value: "#f9fafb",
    mode: "dark",
  });
  await trace.call(builder, "get_tokens");
  await trace.call(builder, "export_html", { nodeId: card });
  await trace.call(builder, "export_html", { nodeId: title, tokens: "resolved", mode: "dark" });
  await trace.call(builder, "get_jsx", { nodeId: card });
  await trace.call(builder, "get_tailwind", { nodeId: title, mode: "dark" });

  await trace.call(builder, "get_notes");
  await trace.call(builder, "set_notes", { text: "For people new to crypto.\nCalm, no red." });
  await trace.call(second, "get_notes");
  await trace.refuse(builder, "set_notes", { text: "\u0000" }, "invalid-input");

  await trace.call(builder, "start_working_on_nodes", { nodeIds: [card] });
  await trace.call(builder, "finish_working_on_nodes");
  // The window is where the human left it, on no document, until they go to one: nothing to record.
  await host.human.goTo(wallet);
  await trace.call(observer, "get_selection");
  await trace.changes(observer, wallet);

  trace.section("refused changes");
  await trace.refuse(builder, "get_node", { nodeId: cancel }, "unknown-node");
  await trace.refuse(builder, "get_jsx", { nodeId: cancel }, "unknown-node");
  await trace.refuse(builder, "get_tailwind", { nodeId: card, mode: "none" }, "unknown-mode");
  await trace.refuse(
    builder,
    "set_text",
    {
      updates: [
        { nodeId: title, text: "Half" },
        { nodeId: cancel, text: "Gone" },
      ],
    },
    "rejected",
  );
  await trace.refuse(builder, "delete_nodes", { nodeIds: [card, pageId] }, "rejected");
  await trace.refuse(builder, "move_nodes", { nodeIds: [card], parent: amount }, "rejected");
  await trace.refuse(builder, "delete_token", { name: "--brand" }, "rejected");
  await trace.refuse(builder, "delete_mode", { name: "sepia" }, "rejected");
  await trace.refuse(builder, "set_text", { nodeId: title }, "schema");
  await trace.refuse(builder, "add_image", { source: "photo.png" }, "invalid-source");
  await trace.refuse(builder, "get_tree", { file: inFolder("trace-nothing") }, "file-not-open");
  await trace.changes(observer, wallet);

  trace.section("comments and authors");
  const { commentId } = await trace.human<{ commentId: string }>(wallet, "addComment", {
    nodeId: card,
    text: "Wider, please",
  });
  await trace.call(builder, "claim_comment", { commentId });
  await trace.refuse(second, "claim_comment", { commentId }, "already-claimed");
  await trace.call(builder, "get_comments");
  await trace.call(builder, "set_styles", {
    nodeIds: [card],
    style: "width: 999px",
    forComment: commentId,
  });
  await trace.call(second, "create_page", { name: "Second's" });
  await trace.call(builder, "undo_comment_changes", { commentId });
  await trace.call(builder, "set_styles", {
    nodeIds: [card],
    style: "width: 360px",
    forComment: commentId,
  });
  await trace.call(builder, "reply_to_comment", { commentId, text: "360 px wide now." });
  await trace.call(builder, "release_comment", { commentId });
  await trace.call(builder, "resolve_comment", { commentId });
  await trace.human(wallet, "replyToComment", { commentId, text: "Thanks." });
  await trace.call(second, "get_comments", { unresolvedOnly: true });
  await trace.refuse(second, "claim_comment", { commentId }, "comment-resolved");

  // An agent's own work goes, and no one else's.
  await trace.call(second, "set_text", { nodeId: title, text: "Second's title" });
  await trace.call(builder, "set_text", { nodeId: value, text: "1 BTC" });
  await trace.call(second, "undo_my_changes");
  await trace.call(second, "set_notes", { text: "Second's notes" });
  await trace.call(second, "undo_my_changes");
  await trace.call(second, "get_notes");
  // The human wrote over the agent's work: nothing is undone.
  await trace.call(second, "set_text", { nodeId: title, text: "Second's again" });
  await trace.human(wallet, "setText", { nodeId: title, text: "The human's title" });
  await trace.refuse(second, "undo_my_changes", {}, "conflict");

  const { checkpointId } = await trace.call<{ checkpointId: string }>(builder, "checkpoint", {
    name: "Before the try",
  });
  await trace.call(builder, "delete_nodes", { nodeIds: [card] });
  await trace.call(builder, "undo_my_changes", { to: checkpointId });
  await trace.call(builder, "list_checkpoints");
  await trace.refuse(second, "undo_my_changes", { to: checkpointId }, "foreign-checkpoint");

  // At one moment, one author's writes are one step, and another's one of its own.
  await trace.burst(async () => {
    await trace.call(builder, "create_page", { name: "Burst 1" });
    await trace.call(builder, "create_page", { name: "Burst 2" });
    await trace.call(second, "create_page", { name: "Burst 3" });
  });
  for (const kind of ["undo", "undo", "redo", "redo"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- one step after the other
    await trace.does("human", kind, { file: wallet }, () => host.human[kind](wallet));
  }
  await trace.changes(observer, wallet);

  trace.section("two copies with the same IDs");
  await trace.save(wallet);
  await trace.does("disk", "copy", { from: wallet, to: copy }, () => host.disk.copy(wallet, copy));
  await trace.call(second, "open_file", { path: copy });
  await trace.opened(copy);
  await trace.changes(observer, copy);
  expectSame("the copy", await host.text(copy), await host.text(wallet));
  await trace.call(second, "get_document_info");
  await trace.refuse(second, "get_tree", {}, "file-required");
  await trace.refuse(second, "set_text", { nodeId: title, text: "Whose?" }, "file-required");
  await trace.call(second, "set_text", { nodeId: title, text: "The copy's", file: copy });
  await trace.call(builder, "set_text", { nodeId: title, text: "The original's", file: wallet });
  // A node of each document alone: its ID says where it is.
  const { pageId: aside } = await trace.call<{ pageId: string }>(builder, "create_page", {
    name: "Aside",
    file: wallet,
  });
  const { nodeId: poster } = await trace.call<{ nodeId: string }>(second, "create_artboard", {
    pageId,
    name: "Poster",
    width: 100,
    height: 100,
    file: copy,
  });
  await trace.call(second, "set_styles", { nodeIds: [poster], style: "padding: 4px" });
  await trace.refuse(second, "get_node", { nodeId: poster, file: wallet }, "unknown-node");
  await trace.refuse(second, "get_node", { nodeIds: [poster, aside] }, "file-required");
  await trace.does("human", "undo", { file: wallet }, () => host.human.undo(wallet));
  await trace.does("human", "redo", { file: wallet }, () => host.human.redo(wallet));
  await trace.call(second, "get_selection");
  await trace.changes(observer, wallet);
  await trace.changes(observer, copy);
  // A cursor of the copy says nothing of the original, whose sequence also goes that far.
  const { expired } = await trace.call<{ expired?: boolean }>(observer, "wait_for_changes", {
    since: trace.cursor(copy),
    authors: "all",
    timeoutMs: 0,
    file: wallet,
  });
  expectSame("a cursor of another document has expired", expired, true);

  trace.section("a rename during an outstanding request");
  const renamed = inFolder("trace-renamed");
  const wait = { since: trace.cursor(copy), authors: "all", file: copy };
  const waits = host.requestReached(copy, "wait");
  // It may be asked over another channel than the call's: once this is answered, it listens.
  await host.text(copy);
  const waiting = observer.call("wait_for_changes", wait);
  let answered = false;
  // Also when it fails: the step that awaits it says so, unless an earlier one ended the trace.
  const settled = () => void (answered = true);
  waiting.then(settled, settled);
  await inTime("wait_for_changes did not reach the document", waits);
  await trace.does("human", "rename", { file: copy, name: "trace-renamed" }, async () => {
    await host.human.rename(copy, "trace-renamed");
    trace.renamed(copy, renamed);
  });
  // The document stays open, and a rename is no change to it.
  await pause(100);
  expectSame("the wait was answered by the rename", answered, false);
  // The former path still reaches the document: this ends the wait.
  await trace.call(second, "set_text", { nodeId: title, text: "By its old path", file: copy });
  const { cursor } = await trace.call<{ cursor: string }>(
    observer,
    "wait_for_changes",
    wait,
    waiting,
  );
  trace.seen(renamed, cursor);
  await trace.call(second, "set_styles", { nodeIds: [poster], style: "padding: 8px" });
  // No new file takes the former path: an agent that has it would write in the wrong one.
  await trace.refuse(second, "create_file", { path: copy }, "already-exists");
  await trace.refuse(second, "open_file", { path: copy }, "read-failed");
  await trace.save(renamed);
  expectSame("the file at the former path", await host.disk.read(copy), null);
  await trace.call(second, "get_document_info", { file: copy });

  // A write under way when the file moves lands, in the document and in the file.
  const moved = inFolder("trace-moved");
  const racing = { nodeIds: [poster], name: "Poster, moved", file: renamed };
  const writes = host.requestReached(renamed, "write");
  await host.text(renamed);
  const written = second.call("set_node_props", racing);
  written.catch(() => {});
  await inTime("set_node_props did not reach the document", writes);
  await trace.does("human", "rename", { file: renamed, name: "trace-moved" }, async () => {
    await Promise.all([host.human.rename(renamed, "trace-moved"), written]);
    trace.renamed(renamed, moved);
  });
  await trace.call(second, "set_node_props", racing, written);
  await trace.save(moved);
  await trace.changes(observer, moved);

  trace.section("a staged transaction");
  type Begun = { transactionId: string };
  const { transactionId } = await trace.call<Begun>(builder, "begin_transaction", { file: wallet });
  const before = await host.text(wallet);
  await trace.refuse(builder, "begin_transaction", { file: wallet }, "transaction-open");
  await trace.refuse(
    builder,
    "set_text",
    { nodeId: title, text: "Not staged", file: wallet },
    "transaction-open",
  );
  await trace.refuse(builder, "undo_my_changes", { file: wallet }, "transaction-open");
  await trace.refuse(
    builder,
    "set_text",
    { nodeId: title, text: "Elsewhere", transactionId, file: moved },
    "file-mismatch",
  );
  await trace.refuse(second, "get_tree", { transactionId }, "unknown-transaction");
  await trace.call(builder, "set_text", { nodeId: title, text: "Staged", transactionId });
  const { nodeId: staged } = await trace.call<{ nodeId: string }>(builder, "create_artboard", {
    pageId,
    name: "Staged",
    width: 200,
    height: 200,
    transactionId,
  });
  await trace.call(builder, "insert_html", {
    parent: staged,
    html: `<p style="color: var(--ink)">In the block</p>`,
    transactionId,
  });
  await trace.call(builder, "delete_nodes", { nodeIds: [icon], transactionId });
  await trace.call(builder, "get_transaction_diff", { transactionId });
  // Meanwhile, the other document is free.
  await trace.call(builder, "rename_page", { pageId, name: "Not in the block", file: moved });
  expectSame("the document while the block is staged", await host.text(wallet), before);
  await trace.call(builder, "commit_transaction", { transactionId, forComment: commentId });
  await trace.call(builder, "commit_transaction", { transactionId });
  const committed = await host.text(wallet);
  await trace.does("human", "undo", { file: wallet }, () => host.human.undo(wallet));
  expectSame("one undo takes the whole block back", await host.text(wallet), before);
  await trace.does("human", "redo", { file: wallet }, () => host.human.redo(wallet));
  expectSame("one redo brings the whole block back", await host.text(wallet), committed);
  await trace.call(builder, "undo_comment_changes", { commentId, file: wallet });

  const again = await trace.call<Begun>(builder, "begin_transaction", { file: wallet });
  const stale = { transactionId: again.transactionId };
  await trace.call(builder, "set_text", { nodeId: title, text: "Too late", ...stale });
  await trace.human(wallet, "renamePage", { pageId, name: "Changed meanwhile" });
  await trace.refuse(builder, "commit_transaction", stale, "changed-since-begin");
  await trace.call(builder, "rollback_transaction", stale);
  await trace.refuse(builder, "get_transaction_diff", stale, "transaction-ended");
  await trace.call(builder, "begin_transaction", { file: moved });
  await trace.call(builder, "rollback_transaction");
  await trace.refuse(builder, "rollback_transaction", {}, "no-transaction");
  await trace.changes(observer, wallet);
  await trace.changes(observer, moved);
  await trace.keep(wallet);

  trace.section("every undo step");
  for (const file of [wallet, moved]) {
    // oxlint-disable-next-line no-await-in-loop -- one document after the other
    await undoAndRedoAll(host, trace, file);
  }

  trace.section("a file another program changes");
  await trace.save(wallet);
  const outside = JSON.parse(await host.text(wallet)) as Document;
  (outside.pages[pageId] as { name: string }).name = "Edited outside";
  const theirs = canonicalJson(outside as unknown as JsonValue);
  await trace.does("disk", "write", { file: wallet, pageName: "Edited outside" }, () =>
    host.disk.write(wallet, theirs),
  );
  // The document open is not theirs, and goes on.
  await trace.call(builder, "set_text", { nodeId: title, text: "Ours", file: wallet });
  await trace.does("human", "save", { file: wallet }, async () => ({
    ok: await host.save(wallet),
  }));
  await trace.call(builder, "get_document_info", { file: wallet });
  expectSame("their file", await host.disk.read(wallet), theirs);
  const close = () => host.human.close(wallet);
  await trace.does("human", "close", { file: wallet }, async () => ({ closed: await close() }));
  await trace.does("human", "close", { file: wallet }, async () => {
    const closed = await close();
    trace.gone(wallet);
    return { closed };
  });
  expectSame("their file after the close", await host.disk.read(wallet), theirs);
  await trace.refuse(builder, "get_tree", { file: wallet }, "file-not-open");
  await trace.call(builder, "open_file", { path: wallet });
  await trace.opened(wallet);
  await trace.changes(observer, wallet);
  expectSame("the document opened again", await host.text(wallet), theirs);
  // Its history went with it.
  await trace.does("human", "undo", { file: wallet }, () => host.human.undo(wallet));

  trace.section("a bundle with a missing image");
  const { src } = await trace.call<{ src: string }>(builder, "add_image", { source: PIXEL });
  await trace.call(builder, "insert_html", {
    parent: board,
    html:
      `<div data-od-name="Photos" style="display: flex">` +
      `<img src="${src}" alt="Here"><img src="${MISSING_IMAGE}" alt="Missing"></div>`,
    file: wallet,
  });
  await trace.save(wallet);
  const made = await trace.does("human", "export bundle", { file: wallet }, async () => {
    const path = await host.human.exportBundle(wallet);
    const { design, images } = await host.readBundle(path);
    expectSame("the bundle's design", design, await host.text(wallet));
    const used = listAssetReferences(parsed(design)).flatMap((each) => assetHash(each) ?? []);
    return { path, images, missing: used.filter((hash) => !images.includes(hash)) };
  });
  expectSame("the images of the bundle", [made.images.length, made.missing.length], [1, 1]);
  // In another folder, as one received from someone: its design is extracted there.
  const received = `${host.folder}/received/trace-wallet.opendesign`;
  await trace.does("disk", "copy", { from: made.path, to: `${received}.zip` }, () =>
    host.disk.copy(made.path, `${received}.zip`),
  );
  await trace.does("human", "open bundle", { path: `${received}.zip` }, async () => {
    expectSame("the design's path", await host.human.openBundle(`${received}.zip`), received);
    return { path: received };
  });
  await trace.opened(received);
  await trace.changes(observer, received);
  expectSame("the design of the bundle", await host.text(received), await host.text(wallet));
  await trace.call(builder, "get_document_info");
  // Still missing after the trip, and still said.
  await trace.call(builder, "set_styles", {
    nodeIds: [card],
    style: `background-image: url(${MISSING_IMAGE})`,
    file: received,
  });
  await trace.call(builder, "set_styles", {
    nodeIds: [card],
    style: `background-image: url(${src})`,
    file: received,
  });
  await trace.changes(observer, received);
  await trace.keep(received);

  trace.section("a file named only");
  const { path: untitled } = await trace.call<{ path: string }>(builder, "create_file", {
    name: "Trace, by name",
  });
  await trace.opened(untitled);
  await trace.call(builder, "get_document_info", { file: untitled });
}

/**
 * Undoes every step of `file` left, then redoes them all. Kept as one step each way, with the
 * fingerprint of the document after each: the history's steps, whoever made them.
 */
async function undoAndRedoAll(
  host: TraceHost,
  trace: ReturnType<typeof createRecorder>,
  file: string,
): Promise<void> {
  const last = await host.text(file);
  const walks: string[][] = [];
  for (const kind of ["undo", "redo"] as const) {
    // oxlint-disable-next-line no-await-in-loop -- every undo, then every redo
    const walk = await trace.does("human", `${kind} until nothing is left`, { file }, async () => {
      const after: string[] = [];
      // oxlint-disable-next-line no-await-in-loop -- one step after the other
      while ((await host.human[kind](file)).ok) after.push(await trace.fingerprintOf(file));
      return after;
    });
    walks.push(walk);
  }
  const [undone = [], redone = []] = walks;
  expectSame(`${file} once every step is done again`, await host.text(file), last);
  // The way back goes through the same documents.
  expectSame(
    "the documents of the way back",
    redone.slice(0, -1),
    undone.slice(0, -1).toReversed(),
  );
}

function parsed(text: string): Document {
  const read = openDocument(text);
  if (!read.ok) throw new Error(read.message);
  return read.document;
}

/** `promise`, or an error that says `late` after 10 s. */
async function inTime<T>(late: string, promise: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${late} within 10 s.`)), 10_000);
    });
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function pause(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
