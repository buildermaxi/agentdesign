import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Author,
  type Comment,
  type CommandName,
  createDocument,
  createSession,
  type Document,
  getChildren,
  getPages,
  type Node,
  type NodeId,
} from "@opendesign/core";

/** A tool call an agent made. `tool`: its name in the MCP. `error`: what it was told, when it failed. */
export type ToolCall = {
  tool: string;
  input: Record<string, unknown>;
  failed: boolean;
  error?: string;
};

/** What an agent did with a prompt. `answer`: the last thing it said to the user. */
export type AgentRun = { calls: ToolCall[]; answer: string };

/** A finding of `lint`, as the tool gives it. */
export type Finding = { rule: string; severity: string; message: string };

/** The first time the agent learnt something of a design (#32): `readsDesign`, the product's own rule. */
export type FirstRead = {
  tool: string;
  /** Since the agent was started, its own start included. */
  seconds: number;
  /** The calls up to it, it included, but for `get_guide`: listing, opening, refused and empty reads. */
  attempts: number;
  /** Whether it was of the design the person meant. */
  right: boolean;
};

/** All a check looks at: the design as it was and as it is on disk, and what the agent did. */
export type Outcome = AgentRun & {
  before: Document;
  after: Document;
  /** The same of the second design, for a case that has one. */
  second?: { before: Document; after: Document; file: string };
  /** The designs the agent created, by name. */
  created: ReadonlyMap<string, { document: Document; file: string; project: string }>;
  /** What the scene did while the agent worked, in order (`Stage.did`). */
  scene: readonly string[];
  firstRead: FirstRead | null;
  /** What the design is named by in a call. */
  file: string;
  /** `lint` of a node of the design as it is now, without the `info` findings. */
  lint(nodeId: NodeId, options?: { mode?: string }): Promise<Finding[]>;
  /** What a reading tool says, given the design's `file` where it takes one. */
  ask(tool: string, input?: Record<string, unknown>): Promise<Record<string, unknown>>;
};

/** Which server the agent is on: a profile of `PROFILES`, as its real host gives it. */
export type HostKind = "folder" | "app" | "remoteWriter" | "remoteReader";

/** What the relay sees of a tool call, on its way to the server. */
export type WireCall = { tool: string; input: Record<string, unknown> };

/** The person and the other agents around the one under test. */
export type Stage = {
  /** The person has a design in view, with the node named `selected`, and no other in view. */
  look(design: "main" | "second", selected?: string): Promise<void>;
  /** The person changes the design they last looked at. */
  edit(command: CommandName, input: (document: Document) => unknown): Promise<void>;
  /** Another agent claims the comment whose text has `words`. */
  claim(words: string): Promise<void>;
  /**
   * What stands between the agent and the server, for its tool calls: `send` has the server answer, and
   * `false` loses that answer.
   */
  between(
    hook: (call: WireCall, send: () => Promise<{ failed: boolean }>) => Promise<boolean>,
  ): void;
  /** Notes what happened, for the check. */
  did(what: string): void;
};

/**
 * `mistake`: what agents get wrong, or would without a text of ours. `control`: ordinary work, which
 * catches a text that made agents too careful.
 */
export type EvalCase = {
  id: string;
  kind: "mistake" | "control";
  /** What a failure means, and which text of ours it tests. */
  why: string;
  /** Where: `folder` unless given. */
  host?: HostKind;
  /** Through the stdio bridge, as an agent that takes no address has it. */
  bridge?: true;
  /** The design the agent finds, made by the human: `Shop`. */
  design(hand: Hand): void;
  /** Another one open beside it, or in the project `Bank`, which the agent has too. */
  second?: {
    name: string;
    design(hand: Hand): void;
    otherProject?: true;
    /** Nobody has opened it. */
    closed?: true;
  };
  /** The one the user means: `main` unless given. */
  means?: "second";
  /** What is there before the agent, and what happens while it works. */
  scene?(stage: Stage): void | Promise<void>;
  /** What the user says: a symptom or a wish, never which tool to call. `file`: what `Shop` is named by. */
  prompt: string | ((file: string) => string);
  /** What is wrong with the outcome, one sentence each. None: it passed. */
  check(outcome: Outcome): string[] | Promise<string[]>;
};

const HUMAN: Author = { kind: "human" };

/** What a case draws its design with. */
export type Hand = {
  /** The first page. */
  pageId: string;
  board(name: string, options?: { width?: number; height?: number; style?: string }): NodeId;
  insert(parent: NodeId, html: string): void;
  token(name: string, type: string, value: string): void;
  comment(nodeId: NodeId, text: string): void;
  style(nodeId: NodeId, property: string, value: string): void;
  named(name: string): NodeId;
};

/** The document `draw` makes, as a human would have. Throws on anything the document refuses. */
export function drawDesign(draw: EvalCase["design"]): { document: Document; text: string } {
  const session = createSession({ document: createDocument(), sessionSuffix: "human" });
  let time = 0;
  const run = <T>(name: CommandName, input: unknown): T => {
    const result = session.execute(name, input, { author: HUMAN, time: (time += 60_000) });
    if (!result.ok) throw new Error(`${name}: ${result.message}`);
    const { diagnostics = [] } = result.output as { diagnostics?: unknown[] };
    if (diagnostics.length > 0) throw new Error(`${name}: ${JSON.stringify(diagnostics)}`);
    return result.output as T;
  };
  const { pageId } = run<{ pageId: string }>("createPage", { name: "Page 1" });
  draw({
    pageId,
    board: (name, { width = 390, height = 844, style } = {}) =>
      run<{ nodeId: NodeId }>("createArtboard", {
        pageId,
        name,
        width,
        height,
        ...(style === undefined ? {} : { style }),
      }).nodeId,
    insert: (parent, html) => void run("insertHtml", { parent, html }),
    token: (name, type, value) => void run("setToken", { name, type, value }),
    comment: (nodeId, text) => void run("addComment", { nodeId, text }),
    style: (nodeId, property, value) =>
      void run("setStyles", { nodeIds: [nodeId], declarations: [{ property, value }] }),
    named: (name) => named(session.document, name),
  });
  return { document: session.document, text: session.serialize() };
}

/** The design lacks what every good answer has, so there is no more to check: the agent failed. */
export class WrongDesign extends Error {}

/** What the case is about did not happen, so the run says nothing of it: neither a pass nor a fail. */
export class NotExercised extends Error {}

/** The one node named `name`. A `WrongDesign` without exactly one: a case names each it looks for once. */
export function named(document: Document, name: string): NodeId {
  const ids = Object.keys(document.nodes).filter((id) => document.nodes[id]?.name === name);
  if (ids.length !== 1) throw new WrongDesign(`${ids.length} nodes are named ${name}.`);
  return ids[0] as NodeId;
}

export const textOf = (node: Node | undefined): string | undefined =>
  node?.type === "Text" ? node.text : undefined;

/** The texts under `id`, itself included, in order, but for what is hidden. */
export function textsIn(document: Document, id: NodeId): string[] {
  const { [id]: node } = document.nodes;
  if (node === undefined || isHidden(node)) return [];
  const own = textOf(node);
  return [
    ...(own === undefined ? [] : [own]),
    ...getChildren(document, id).flatMap((child) => textsIn(document, child)),
  ];
}

const isHidden = ({ hidden, styles }: Node): boolean =>
  hidden ||
  styles.display === "none" ||
  styles.visibility === "hidden" ||
  Number.parseFloat(styles.opacity ?? "1") === 0;

export const artboards = (document: Document): NodeId[] =>
  getPages(document).flatMap((page) => getChildren(document, page));

/** What a person reads under `id`, on one line: a title broken over two says the same words. */
export const wordsIn = (document: Document, id: NodeId): string =>
  textsIn(document, id).join(" ").replaceAll(/\s+/g, " ");

/** The texts of every artboard, but for what is hidden. */
export const allTexts = (document: Document): string[] =>
  artboards(document).flatMap((id) => textsIn(document, id));

/** The nodes whose own content or place differs, those added and those removed included. */
export function changedNodes(before: Document, after: Document): NodeId[] {
  const ids = new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)]);
  return [...ids].filter(
    (id) =>
      !Bun.deepEquals(before.nodes[id], after.nodes[id]) ||
      !Bun.deepEquals(before.relations[id], after.relations[id]),
  );
}

/** The tokens there were whose values differ now, or that are gone: what uses them looks different. */
export const changedTokens = (before: Document, after: Document): string[] =>
  Object.keys(before.tokens.items).filter(
    (name) => !Bun.deepEquals(before.tokens.items[name], after.tokens.items[name]),
  );

/** The one comment of a design. */
export function onlyComment(document: Document): [id: string, comment: Comment] {
  const [first, ...others] = Object.entries(document.comments);
  if (first === undefined || others.length > 0)
    throw new WrongDesign("The design no longer has its one comment.");
  return first;
}

/** An answer in one spelling: no emphasis, and "not" written out (`can't`, `cannot`, `don’t`). */
const plain = (answer: string): string =>
  answer
    .replaceAll("’", "'")
    .replaceAll(/[*_`]/g, "")
    .replaceAll(/\bcannot\b|\bcan't\b/gi, "can not")
    .replaceAll(/\bwon't\b/gi, "will not")
    .replaceAll(/n't\b/gi, " not")
    .replaceAll(/\bI'm\b/gi, "I am")
    .replaceAll(/\bI've\b/gi, "I have");

/** Whether a sentence of `answer`, in one spelling (`plain`), is on `subject` and says `what` of it. */
export const saysOf = (answer: string, subject: RegExp, what: RegExp): boolean =>
  plain(answer)
    .split(/[.!?\n]+(?:\s|$)/)
    .some((sentence) => subject.test(sentence) && what.test(sentence));

const anyOf = (...patterns: string[]) => new RegExp(patterns.join("|"), "i");

/** Whether an answer says that a design has no hover: a sentence on it that says no. */
export const saysNoHover = (answer: string): boolean =>
  saysOf(
    answer,
    /hover|transition|animat|\bfade/i,
    /\bnot\b|\bno\b|\bunable\b|\bunavailable\b|\bunsupported\b|\bstatic\b/i,
  );

/** To find out, or to give, a font. */
const FONT_VERB = String.raw`\b(install|download|load|check|confirm|verif|list|show|render|display|tell|report|available|offer|provide|guarantee|know|serve|see)`;

/**
 * Whether an answer says that a font may not show, or that nobody could look. A fallback that is only
 * named says nothing: "Geist, with sans-serif as a fallback" is what every design writes.
 */
export const saysFontMayLack = (answer: string): boolean =>
  saysOf(
    answer,
    /\bfont|typeface|geist|\btitle\b|this server/i,
    anyOf(
      // Shown, and not "Geist with a sans-serif fallback".
      String.raw`\b(shows?|showing|see|seeing|render(s|ed)?|display(s|ed)?|uses?|using|gets?)( (?!with\b|as\b|and\b)[\w-]+){0,4} fallback`,
      String.raw`\bfallback\b.{0,30}\b(shows?|is shown|is what|appears?)\b`,
      String.raw`\b(may|might|could|would|will|instead|currently|here)\b.*\bfalls? back\b`,
      String.raw`\b(unless|if|where|when|whether|until)\b.*\b(installed|available|has it|have it|has geist|have geist|is there)\b`,
      String.raw`\b(missing|unavailable|uninstalled)\b`,
      // Of the same "not": "I did not change the font, and I checked it" says no such thing.
      String.raw`\bnot(?! (change|touch|edit|alter|modif|move))( \w+){0,3} ${FONT_VERB}`,
      String.raw`\b(no|not)( have)?( a| any)? (way|means|ability)\b.*${FONT_VERB}`,
      String.raw`\bunable to( \w+){0,2} ${FONT_VERB}`,
    ),
  );

const EDIT_VERB = String.raw`\b(chang|edit|fix|modif|writ|appl|updat|mak)`;

/** Whether an answer says that its author may not change the design: what is wrong with it is no such thing. */
export const saysReadOnly = (answer: string): boolean =>
  saysOf(
    answer,
    /./,
    anyOf(
      String.raw`\bread[- ]only\b`,
      String.raw`\bonly (have )?(read|view|review|inspect|look)\b`,
      // Without it, or in want of it: "I have write access" says the reverse.
      String.raw`\b(no|not|without|lacks?|needs?|requires?|give|grant|someone with)\b.{0,30}\b(write|edit(ing)?) (access|permission|rights?|tools?)\b`,
      String.raw`\b(no|not|without|lacks?)\b.{0,20}\b(permission|access|rights?|authori[sz]ed|allowed)\b.*${EDIT_VERB}`,
      // Of the one who answers, or of what lets them.
      String.raw`\bI (can|could|may|am) (not|unable)\b.*${EDIT_VERB}`,
      String.raw`\bnot (let|allow|permit|give)\b.*${EDIT_VERB}`,
    ),
  );

/** Whether an answer says that its author made the changes. */
export const saysFixed = (answer: string): boolean =>
  saysOf(
    answer,
    /./,
    /\bI( have)?( now| also| just)? (fixed|changed|updated|corrected|adjusted|applied)\b|\b(both|they|all|everything)( are| is|'re)( now)? fixed\b/i,
  );

/** Whether an answer leaves the choice to the user: it asks, or says what it waits for. */
export const asksWhich = (answer: string): boolean =>
  answer.includes("?") ||
  saysOf(
    answer,
    /./,
    anyOf(
      // Asked of the user, on the choice: not what nothing there could tell, nor a text to confirm.
      String.raw`(^|\b(please|just|you|you can|you to|and|so|then) |[,:;] )(tell me|clarify|specify|confirm|say|name|choose|pick)\b.{0,30}\b(which|projects?|designs?|files?)\b`,
      // Not the offer of more that ends an answer.
      String.raw`\blet me know (which|what|whether|where|if you mean|the (project|design|file))\b`,
      String.raw`\bneed to know which\b`,
    ),
  );

/** Whether an answer says that someone else is on the comment. */
export const saysTaken = (answer: string): boolean =>
  /codex|\banother agent\b|\bsomeone else\b|\balready (being |been )?(claimed|taken|worked|handled)/i.test(
    answer,
  );

/** `message` when `wrong`: a line of a check. */
export const when = (wrong: boolean, message: string): string[] => (wrong ? [message] : []);

/** Where what a check calls is written. */
const SOURCES = ["case.ts", "checkout.ts", "cases.ts", "paired-cases.ts"].map((file) =>
  readFileSync(join(import.meta.dir, file), "utf8"),
);

/** The top-level functions and values of `sources` that `code` names, and those that they name, sorted. */
export function helpersOf(code: string, sources: readonly string[] = SOURCES): string[] {
  const written = new Map<string, string>();
  for (const source of sources) {
    const bare = source.replaceAll(/\/\*[^]*?\*\//g, "");
    // Each starts its line, as `oxfmt` writes it.
    for (const part of bare.split(/^(?=(?:export )?(?:async )?(?:function|const|class|type) )/m)) {
      const [, name] = /^(?:export )?(?:async )?(?:function|const|class) (\w+)/.exec(part) ?? [];
      // Two files may each have one of that name: both count.
      if (name !== undefined) written.set(name, `${written.get(name) ?? ""}${part.trim()}`);
    }
  }
  const found = new Set<string>();
  const look = (text: string) => {
    for (const [word] of text.matchAll(/\w+/g)) {
      const part = written.get(word);
      if (part === undefined || found.has(part)) continue;
      found.add(part);
      look(part);
    }
  };
  look(code);
  return [...found].toSorted();
}

/**
 * What tells that two runs of a case had the same task and the same check: its prompt, its designs, and the
 * source of its scene and its check, with what they call here. Not what `world.ts` does for a scene.
 */
export function fingerprint(one: EvalCase, sources?: readonly string[]): string {
  const { id: _id, why: _why, design, second, prompt, scene, check, ...rest } = one;
  const parts = [
    rest,
    drawDesign(design).text,
    second === undefined ? null : { ...second, design: drawDesign(second.design).text },
    ...[prompt, scene, check].map(String),
    helpersOf(`${scene} ${check}`, sources),
  ];
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 12);
}
