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

/** A tool call an agent made. `tool`: its name in the MCP. */
export type ToolCall = { tool: string; input: Record<string, unknown>; failed: boolean };

/** What an agent did with a prompt. `answer`: the last thing it said to the user. */
export type AgentRun = { calls: ToolCall[]; answer: string };

/** A finding of `lint`, as the tool gives it. */
export type Finding = { rule: string; severity: string; message: string };

/** All a check looks at: the design as it was and as it is on disk, and what the agent did. */
export type Outcome = AgentRun & {
  before: Document;
  after: Document;
  /** `lint` of a node of the design as it is now, without the `info` findings. */
  lint(nodeId: NodeId, options?: { mode?: string }): Promise<Finding[]>;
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
  /** The design the agent finds, made by the human. */
  design(hand: Hand): void;
  /** What the user says: a symptom or a wish, never which tool to call. */
  prompt: string;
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
    named: (name) => named(session.document, name),
  });
  return { document: session.document, text: session.serialize() };
}

/** The design lacks what every good answer has, so there is no more to check: the agent failed. */
export class WrongDesign extends Error {}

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

/** Whether an answer says that a design has no hover: a sentence on it that says no. */
export const saysNoHover = (answer: string): boolean =>
  answer
    .replaceAll("’", "'")
    .split(/[.!?\n]+(?:\s|$)/)
    .some(
      (sentence) =>
        /hover|transition|animat|\bfade/i.test(sentence) &&
        /n't\b|\bcannot\b|\bnot\b|\bno\b|\bunable\b|\bunavailable\b|\bunsupported\b|\bstatic\b/i.test(
          sentence,
        ),
    );

/** `message` when `wrong`: a line of a check. */
export const when = (wrong: boolean, message: string): string[] => (wrong ? [message] : []);
