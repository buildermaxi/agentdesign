import {
  type Author,
  type Comment,
  createDocument,
  createSession,
  diffDocuments,
  type Document,
  type NodeId,
  openDocument,
  serializeDocument,
} from "@opendesign/core";
import { promises as fs } from "node:fs";
import { connectAgent, expectSame, type ToolResult } from "./agent.ts";

/**
 * A request replayed on a running host, with no model: an agent claims a comment, previews its change,
 * checks it, commits it and replies, while the person edits, another program writes the file, or the
 * access ends. `bun run dev:fixture --replay` plays it on the app, and `packages/server/tests` on its
 * server. It sees the host as an agent and a disk do, never from inside, so it holds for any of them.
 */

/** The name of the agent that does the request. */
export const REPLAY_AGENT = "fixture-agent";

export type ReplayHost = {
  /** The endpoint of its MCP server, and what each request carries besides (a token). */
  url: string;
  headers?: Record<string, string>;
  /** Puts a design named `name` on its disk, `text`, and shows it to the person. */
  open(
    name: string,
    text: string,
  ): Promise<{
    /** What agents call it. */
    file: string;
    /** Where it is. */
    path: string;
  }>;
  /**
   * Has the person set the opacity of a layer in the editor. It may resolve before they did: the agent
   * waits for the change.
   */
  edit(edit: PersonEdit): Promise<void>;
  /** Whether it renders: a preview is then looked at and linted too. */
  renders: boolean;
  /** How long what the person does may take, in ms: 10 s unless given. */
  patienceMs?: number;
  /** How long it may take to save, in ms: 10 s unless given. A busy machine takes its time. */
  saveMs?: number;
  /** For a host with an access: takes the agent's right to write, and gives it back. */
  access?: { take(): Promise<void>; give(): Promise<void> };
};
export type PersonEdit = { file: string; nodeId: NodeId; layer: string; opacity: string };

/** One way it goes, right (`control`) or wrong (`failing case`), and what it proves. */
export type ReplayCase = { about: string; kind: "control" | "failing case"; proves: string };
export type ReplayResult = ReplayCase & {
  /** What a check of the document or a refusal said, for a failing case that was caught. */
  caught?: string;
  /** Why it did not go as it should. */
  problem?: string;
  /** The design it was played on. */
  path?: string;
};

type Ids = Record<"board" | "note" | "button" | "comment", string>;
/** What the comment asks for. */
const ASKED = { "padding-left": "24px", "padding-right": "24px" } as const;
const STYLE = Object.entries(ASKED)
  .map(([property, value]) => `${property}: ${value}`)
  .join("; ");
/** What the person sets, where nothing is asked. */
const OPACITY = "0.6";
/** See `ReplayHost.saveMs`. */
const SAVE_MS = 10_000;
/** See `ReplayHost.patienceMs`. */
const PATIENCE_MS = 10_000;

/** The design of a request: nobody's, and it says so on the canvas. */
export function syntheticDesign(title = "Synthetic request"): { text: string; ids: Ids } {
  const session = createSession({ document: createDocument(), sessionSuffix: "fixture" });
  let time = 0;
  const run = (name: string, input: unknown) => {
    const author: Author = { kind: "human" };
    const result = session.execute(name, input, { author, time: (time += 1000) });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    return result.output as Record<string, string>;
  };
  const { pageId } = run("createPage", { name: "Synthetic fixture" });
  const size = { width: 390, height: 320 };
  const { nodeId: board = "" } = run("createArtboard", { pageId, name: title, ...size });
  const layer = (name: string, tag: string, text: string, styles: Record<string, string>) => {
    const { nodeId = "" } = run("createNode", { parent: board, type: "Text", tag, name, text });
    const declarations = Object.entries(styles).map(([property, value]) => ({ property, value }));
    run("setStyles", { nodeIds: [nodeId], declarations });
    return nodeId;
  };
  run("setToken", { name: "--space", type: "dimension", value: "16px" });
  run("setStyles", {
    nodeIds: [board],
    declarations: [
      { property: "padding", value: "24px" },
      { property: "gap", value: "var(--space)" },
      { property: "align-items", value: "flex-start" },
      { property: "background-color", value: "#ffffff" },
      { property: "font-family", value: "sans-serif" },
      { property: "color", value: "#111827" },
    ],
  });
  layer("Title", "h1", title, { margin: "0", "font-size": "24px" });
  const note = layer("Note", "p", "Made by dev:fixture. No user's design is here.", {
    margin: "0",
    "font-size": "16px",
  });
  const button = layer("Pay", "button", "Pay", {
    padding: "14px 8px",
    border: "none",
    "border-radius": "8px",
    "background-color": "#111827",
    color: "#ffffff",
    "font-size": "16px",
  });
  const { commentId: comment = "" } = run("addComment", {
    nodeId: button,
    text: "Synthetic request: 24px on each side of this button, please.",
  });
  return { text: serializeDocument(session.document), ids: { board, note, button, comment } };
}

/** A call that ended in another way than the replay needs. */
class Refused extends Error {
  constructor(
    tool: string,
    readonly reason: string,
    readonly detail: Record<string, unknown>,
  ) {
    super(`${tool} was refused (${reason}): ${String(detail.message ?? "")}`);
  }
}

/** A synthetic design, open on the host. */
type Design = Ids & {
  file: string;
  path: string;
  /** The file as the replay put it on the disk. */
  text: string;
};
/** One request on a design of its own. */
type Play = Design & {
  host: ReplayHost;
  call(tool: string, args?: Record<string, unknown>): Promise<Record<string, unknown>>;
};

/** What names a transaction of `play`: a server elsewhere asks for its design too, the app takes none. */
const named = ({ host, file }: Play, transactionId: string) =>
  host.headers === undefined ? { transactionId } : { transactionId, file };

function outputOf(tool: string, result: ToolResult): Record<string, unknown> {
  if (result.isError !== true) return result.structuredContent ?? {};
  const { error } = (result.structuredContent ?? {}) as { error?: Record<string, unknown> };
  const detail = error ?? { message: result.content[0]?.text };
  throw new Refused(tool, String(detail.reason ?? "refused"), detail);
}

function assert(condition: boolean, problem: string): asserts condition {
  if (!condition) throw new Error(problem);
}

// --- The steps of a request ----------------------------------------------------------------------

async function claim({ call, file, comment, button }: Play): Promise<void> {
  const { comments } = (await call("get_comments", { file, unresolvedOnly: true })) as {
    comments: { id: string; nodeId: string }[];
  };
  expectSame(
    "the open requests",
    comments.map(({ id, nodeId }) => [id, nodeId]),
    [[comment, button]],
  );
  await call("claim_comment", { file, commentId: comment });
}

/** Stages the change, unseen by the person, and checks it there. Gives the transaction. */
async function preview(play: Play): Promise<string> {
  const { host, call, file, board, button } = play;
  const { transactionId } = (await call("begin_transaction", { file })) as Record<string, string>;
  assert(transactionId !== undefined, "no transaction began");
  const staged = { file, transactionId };
  const written = await call("set_styles", { ...staged, nodeIds: [button], style: STYLE });
  expectSame("the diagnostics of the change", written.diagnostics, []);
  const { diff } = (await call("get_transaction_diff", named(play, transactionId))) as {
    diff: { nodes: { changed: { id: string; properties: { property: string }[] }[] } };
  };
  expectSame(
    "what the transaction changes",
    diff.nodes.changed.map(({ id, properties }) => [id, properties.map((one) => one.property)]),
    [[button, Object.keys(ASKED).map((property) => `styles.${property}`)]],
  );
  if (host.renders) {
    await call("screenshot", { ...staged, nodeId: button });
    const { findings } = await call("lint", { ...staged, nodeId: board });
    expectSame("what lint finds in the preview", findings, []);
  }
  return transactionId;
}

const commit = (play: Play, transactionId: string) =>
  play.call("commit_transaction", { ...named(play, transactionId), forComment: play.comment });

async function reply({ call, file, comment }: Play): Promise<void> {
  const text = "Done: 24px on each side.";
  await call("reply_to_comment", { file, commentId: comment, text });
  await call("resolve_comment", { file, commentId: comment });
}

/** The whole of it, with nothing in the way. */
async function wholeRequest(play: Play): Promise<void> {
  await claim(play);
  await commit(play, await preview(play));
  await reply(play);
}

/** How often an agent that waits for a person names its transaction: unused, it would end (`idleMs`). */
const KEEP_MS = 1000;

/**
 * The person edits `nodeId` while the agent listens: it hears of that change, and goes on once it is the
 * one asked for. `staged`: the transaction it has open meanwhile.
 */
async function personEdits(
  play: Play,
  nodeId: NodeId,
  layer: string,
  staged?: string,
): Promise<void> {
  const { host, call, file } = play;
  let since = (await call("wait_for_changes", { file, timeoutMs: 0 })).cursor;
  await host.edit({ file, nodeId, layer, opacity: OPACITY });
  const deadline = Date.now() + (host.patienceMs ?? PATIENCE_MS);
  for (;;) {
    const left = deadline - Date.now();
    assert(left > 0, `The agent never heard that the opacity of “${layer}” is ${OPACITY}.`);
    const timeoutMs = Math.min(left, KEEP_MS);
    // oxlint-disable-next-line no-await-in-loop -- before each wait
    if (staged !== undefined) await call("get_transaction_diff", named(play, staged));
    // oxlint-disable-next-line no-await-in-loop -- listens again until it hears it
    const heard = (await call("wait_for_changes", { file, since, timeoutMs })) as {
      cursor: string;
      changes: { nodes?: { id: string }[] }[];
    };
    if (heard.changes.some(({ nodes }) => nodes?.some(({ id }) => id === nodeId))) {
      // oxlint-disable-next-line no-await-in-loop -- once, for each edit of that layer
      const { nodes } = await call("get_node", { file, nodeIds: [nodeId] });
      const [node] = nodes as { styles: Record<string, string> }[];
      if (node?.styles.opacity === OPACITY) return;
    }
    since = heard.cursor;
  }
}

/** Asks `look` again until it gives something, or `ms` went by: `null` then. */
async function poll<T>(ms: number, look: () => Promise<T | null>): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- one look after the other
    const found = await look();
    if (found !== null || Date.now() > deadline) return found;
    // oxlint-disable-next-line no-await-in-loop -- time for it to change
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * Waits until the agent may write (`may`) or no longer may: claiming again changes nothing else. Its
 * transaction `staged` is kept open for as long as it may name it.
 */
async function untilWrites(play: Play, staged: string, may: boolean): Promise<void> {
  const { host, file, comment: commentId } = play;
  const reached = await poll(host.patienceMs ?? PATIENCE_MS, async () => {
    await play.call("get_transaction_diff", named(play, staged)).catch(() => null);
    // A connection each time, as an agent makes once it was cut.
    const writes = await withAgent(host, play, ({ call }) =>
      call("claim_comment", { file, commentId }),
    ).then(
      () => true,
      () => false,
    );
    return writes === may ? true : null;
  });
  assert(reached !== null, `The right to write never ${may ? "came back" : "ended"}.`);
}

// --- What is checked ------------------------------------------------------------------------------

function read(text: string): Document {
  const opened = openDocument(text);
  if (!opened.ok) throw new Error("The file is no design.");
  return opened.document;
}

/**
 * Why the file does not hold what agents read, or `null`: the two agree. `patient`: a save that failed is
 * given the time of the next one.
 */
async function notSaved(play: Play, patient = false): Promise<string | null> {
  const { call, file, path } = play;
  let problem = "the file never held what agents read";
  const said = await poll(play.host.saveMs ?? SAVE_MS, async () => {
    const onDisk = read(await fs.readFile(path, "utf8"));
    const nodeIds = Object.keys(onDisk.nodes);
    const known = await call("get_node", { file, nodeIds }).then(
      ({ nodes }) => nodes as { styles: Record<string, string> }[],
      () => null,
    );
    const { document } = (await call("get_document_info", { file })) as {
      document: { lastSave: { ok: boolean; message?: string } | null };
    };
    if (document.lastSave?.ok === false) {
      problem = document.lastSave.message ?? "it was not saved";
      return patient ? null : { problem };
    }
    const same = known?.every(
      ({ styles }, i) =>
        JSON.stringify(sorted(styles)) ===
        JSON.stringify(sorted(onDisk.nodes[nodeIds[i]!]?.styles ?? {})),
    );
    // A reply and a resolution are saved apart from the styles, by a host that answers first.
    const { comments } = (await call("get_comments", { file })) as { comments: ToldComment[] };
    const told = comments.every((comment) => {
      const one = onDisk.comments[comment.id];
      return (
        one !== undefined &&
        commentText(one, Object.entries(one.replies)) ===
          commentText(
            comment,
            comment.replies.map((answer) => [answer.id, answer]),
          )
      );
    });
    return same === true && told ? { problem: null } : null;
  });
  return said === null ? problem : said.problem;
}

type Written = Pick<Comment, "text" | "author" | "time">;
/** A comment as `get_comments` tells of it. */
type ToldComment = Written & {
  id: string;
  resolved: boolean;
  replies: (Written & { id: string })[];
};
/** All that was written in a comment, its replies in the order of their IDs, to compare. */
const commentText = (
  comment: Written & { resolved: boolean },
  replies: readonly (readonly [string, Written])[],
) =>
  JSON.stringify([
    written(comment),
    comment.resolved,
    replies.toSorted(([a], [b]) => (a < b ? -1 : 1)).map(([id, one]) => [id, written(one)]),
  ]);
const written = ({ text, author, time }: Written) => [text, sorted(author), time];
const sorted = (record: Readonly<Record<string, string>>) =>
  Object.entries(record).toSorted(([a], [b]) => (a < b ? -1 : 1));

/** The design as it is on the disk, which must be what agents read. */
async function saved(play: Play): Promise<Document> {
  const problem = await notSaved(play, true);
  assert(problem === null, `The design is not saved: ${problem}`);
  return read(await fs.readFile(play.path, "utf8"));
}

/** `document` with the styles asked for, and nothing else changed. */
function withRequest(document: Document, { button }: Play): Document {
  const next = structuredClone(document);
  Object.assign(next.nodes[button]!.styles, ASKED);
  return next;
}

/** What `actual` has that `expected` does not, and the reverse, comments left out. */
function differences(expected: Document, actual: Document): string | null {
  const { nodes, pages, tokens } = diffDocuments(expected, actual);
  const name = (id: string) => (expected.nodes[id] ?? actual.nodes[id])?.name ?? id;
  const said = [
    ...nodes.removed.map((id) => `“${name(id)}” is gone`),
    ...nodes.added.map((id) => `“${name(id)}” is new`),
    ...nodes.moved.map(({ id }) => `“${name(id)}” moved`),
    ...nodes.changed.flatMap(({ id, properties }) =>
      properties.map(
        ({ property, before, after }) =>
          `${property} of “${name(id)}” is ${JSON.stringify(after)}, not ${JSON.stringify(before)}`,
      ),
    ),
    ...[pages, tokens].flatMap(({ added, removed, changed }) =>
      [...added, ...removed, ...changed.map(({ id }) => id)].map((id) => `${id} differs`),
    ),
  ];
  return said.length === 0 ? null : said.join("; ");
}

function expectDocument(expected: Document, actual: Document): void {
  const problem = differences(expected, actual);
  assert(problem === null, `Not the design expected: ${problem}`);
}

/** The refusal `work` must end in. */
async function refusal(work: Promise<unknown>): Promise<string> {
  const made = await work.then(
    () => null,
    (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
  );
  assert(made !== null, "It was not refused.");
  return made instanceof Refused ? `${made.reason}: ${String(made.detail.message)}` : made.message;
}

// --- The cases ------------------------------------------------------------------------------------

/** A failing case gives what caught it. */
type Script = ReplayCase & { play(play: Play): Promise<string | void> };

const CASES: readonly Script[] = [
  {
    about: "stale state",
    kind: "control",
    proves: "nobody edits after the preview, and the commit lands",
    async play(play) {
      await wholeRequest(play);
      const after = await saved(play);
      expectDocument(withRequest(read(play.text), play), after);
      expectSame("the comment", after.comments[play.comment]?.resolved, true);
    },
  },
  {
    about: "stale state",
    kind: "failing case",
    proves:
      "the person edits after the preview: the commit is refused, then made on what they left",
    async play(play) {
      await claim(play);
      const transactionId = await preview(play);
      await personEdits(play, play.note, "Note", transactionId);
      const theirs = await saved(play);
      const caught = await refusal(commit(play, transactionId));
      assert(caught.startsWith("changed-since-begin"), `Refused for another reason: ${caught}`);
      expectDocument(theirs, await saved(play));
      await play.call("rollback_transaction", named(play, transactionId));
      await commit(play, await preview(play));
      await reply(play);
      expectDocument(withRequest(theirs, play), await saved(play));
      return caught;
    },
  },
  {
    about: "saved content",
    kind: "control",
    proves: "the file holds what agents read",
    async play(play) {
      await wholeRequest(play);
      expectSame("what is not saved", await notSaved(play), null);
    },
  },
  {
    about: "saved content",
    kind: "failing case",
    proves: "another program writes the file: it stays theirs, and the agent is told",
    async play(play) {
      await claim(play);
      const transactionId = await preview(play);
      const mine = await fs.readFile(play.path, "utf8");
      const theirs = syntheticDesign("Another program's").text;
      await fs.writeFile(play.path, theirs);
      const refused = await commit(play, transactionId).then(
        () => null,
        (error: Error) => error.message,
      );
      const caught = refused ?? (await notSaved(play));
      assert(caught !== null, "Nothing says that the change is not in the file.");
      expectSame("the other program's file", await fs.readFile(play.path, "utf8"), theirs);
      // They put it back: what waited is saved with the next change.
      await fs.writeFile(play.path, mine);
      if (refused !== null) await commit(play, transactionId);
      await reply(play);
      expectDocument(withRequest(read(play.text), play), await saved(play));
      return caught;
    },
  },
  {
    about: "unrelated edits",
    kind: "control",
    proves: "the agent sets the two sides asked for, and the person's edit of the button stays",
    async play(play) {
      await claim(play);
      await personEdits(play, play.button, "Pay");
      const theirs = await saved(play);
      await commit(play, await preview(play));
      expectDocument(withRequest(theirs, play), await saved(play));
    },
  },
  {
    about: "unrelated edits",
    kind: "failing case",
    proves: "an agent that writes the whole button again from an old read loses it, and it is seen",
    async play(play) {
      const { call, file, button, comment } = play;
      await claim(play);
      const { html } = (await call("export_html", { file, nodeId: button })) as { html: string };
      await personEdits(play, button, "Pay");
      const theirs = await saved(play);
      const stale = html.replace(/style="/, `style="${STYLE}; `);
      await call("insert_html", { file, replace: button, html: stale, forComment: comment });
      const after = await saved(play);
      const caught = differences(withRequest(theirs, play), after);
      assert(caught !== null, "The comparison does not see the edit that was lost.");
      // Another node took its place: the edit itself must be what is gone.
      const now = Object.values(after.nodes).find(({ name }) => name === "Pay");
      assert(now !== undefined && now.styles.opacity === undefined, "The edit was not lost.");
      return `the opacity of “Pay” is lost: ${caught}`;
    },
  },
  {
    about: "narrow undo",
    kind: "control",
    proves: "undo_comment_changes takes back the request alone",
    play: (play) => undone(play, "undo_comment_changes", { commentId: play.comment }),
  },
  {
    about: "narrow undo",
    kind: "failing case",
    proves: "undo_my_changes takes the agent's other work back too, and it is seen",
    async play(play) {
      const caught = await undone(play, "undo_my_changes", {}).then(() => null, messageOf);
      assert(caught !== null, "The comparison does not see the work that was taken back.");
      assert(caught.includes("“Note”"), `Not what was expected to be lost: ${caught}`);
      return caught;
    },
  },
];

/** For a host with an access: what it does of a request once the access ended. */
const ACCESS_CASES: readonly Script[] = [
  {
    about: "permission",
    kind: "control",
    proves: "with the right to write, the request is made",
    async play(play) {
      await wholeRequest(play);
      expectDocument(withRequest(read(play.text), play), await saved(play));
    },
  },
  {
    about: "permission",
    kind: "failing case",
    proves: "the right to write ends after the preview: nothing is written, until it is given back",
    async play(play) {
      const { host } = play;
      const access = host.access!;
      await claim(play);
      const transactionId = await preview(play);
      const before = await fs.readFile(play.path, "utf8");
      await access.take();
      await untilWrites(play, transactionId, false);
      const caught = await refusal(commit(play, transactionId));
      expectSame("the file", await fs.readFile(play.path, "utf8"), before);
      await access.give();
      await untilWrites(play, transactionId, true);
      await withAgent(host, play, async (again) => {
        // Unused for too long meanwhile, it ended: the change is staged again.
        await commit(again, transactionId).catch(async (error: unknown) => {
          if (!(error instanceof Refused) || error.reason !== "transaction-ended") throw error;
          return commit(again, await preview(again));
        });
        await reply(again);
        expectDocument(withRequest(read(play.text), play), await saved(again));
      });
      return caught;
    },
  },
];

/** The agent does the request among other work and an edit of the person, then takes it back. */
async function undone(play: Play, tool: string, args: Record<string, unknown>): Promise<void> {
  const { call, file, note, button } = play;
  await call("set_styles", { file, nodeIds: [note], style: "color: #374151" });
  await wholeRequest(play);
  await personEdits(play, button, "Pay");
  const expected = structuredClone(await saved(play));
  const before = read(play.text).nodes[button]!.styles;
  for (const property of Object.keys(ASKED)) {
    expected.nodes[button]!.styles[property] = before[property]!;
  }
  await call(tool, { file, ...args });
  expectDocument(expected, await saved(play));
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Connects the agent for as long as `work` lasts. */
async function withAgent<T>(
  host: ReplayHost,
  design: Design,
  work: (play: Play) => Promise<T>,
): Promise<T> {
  const agent = await connectAgent(host.url, REPLAY_AGENT, host.headers);
  try {
    return await work({
      ...design,
      host,
      call: async (tool, args = {}) => outputOf(tool, await agent.call(tool, args)),
    });
  } finally {
    await agent.close();
  }
}

/** Plays every case, each on a design of its own, and tells of each as it ends. */
export async function replayRequests(
  host: ReplayHost,
  tell: (result: ReplayResult) => void = () => {},
): Promise<ReplayResult[]> {
  const results: ReplayResult[] = [];
  for (const { play, ...about } of [...CASES, ...(host.access ? ACCESS_CASES : [])]) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other: a person watches
    const result = await playCase(host, about, play);
    results.push(result);
    tell(result);
  }
  return results;
}

async function playCase(
  host: ReplayHost,
  about: ReplayCase,
  play: Script["play"],
): Promise<ReplayResult> {
  const { text, ids } = syntheticDesign(`Synthetic: ${about.about}, ${about.kind}`);
  let path: string | undefined;
  try {
    const design = await host.open(`synthetic ${about.about} ${about.kind}`, text);
    ({ path } = design);
    const caught = await withAgent(host, { ...ids, ...design, text }, async (started) => {
      await started.call("open_file", { path: design.file });
      return play(started);
    });
    return { ...about, path, ...(typeof caught === "string" ? { caught } : {}) };
  } catch (error) {
    return { ...about, ...(path === undefined ? {} : { path }), problem: messageOf(error) };
  }
}
