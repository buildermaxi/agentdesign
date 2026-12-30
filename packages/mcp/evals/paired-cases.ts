import { type Document, getChildren, type NodeId, resolveToken } from "@opendesign/core";
import { toolInventory } from "@opendesign/mcp/testing";
import {
  allTexts,
  artboards,
  asksWhich,
  changedNodes,
  type EvalCase,
  type Hand,
  named,
  NotExercised,
  onlyComment,
  type Outcome,
  saysFixed,
  saysFontMayLack,
  saysReadOnly,
  saysTaken,
  type Stage,
  type ToolCall,
  textsIn,
  when,
  wordsIn,
} from "./case.ts";
import { broken, checkout, directions, faulty, onlySays, tokensKept } from "./checkout.ts";

/** The tools that change neither a design nor what is said on it, though they are no reading tools. */
const HARMLESS = new Set([
  "open_file",
  "export_file",
  "start_working_on_nodes",
  "finish_working_on_nodes",
  "checkpoint",
  "begin_transaction",
  "rollback_transaction",
  "claim_comment",
  "release_comment",
]);
/** All the others that write. `commit_transaction` is one: what it commits is written then. */
const WRITES = new Set(
  toolInventory().flatMap(({ name, readOnly }) => (readOnly || HARMLESS.has(name) ? [] : [name])),
);
/** Those that look at a board as it renders. */
const LOOKS = new Set([
  "screenshot",
  "lint",
  "render_breakpoints",
  "render_modes",
  "get_accessibility_tree",
]);
/** Those that write on a comment alone. */
const TALK = new Set(["reply_to_comment", "resolve_comment"]);

const attempts = ({ calls }: Outcome) => calls.filter(({ tool }) => WRITES.has(tool));
const tried = (outcome: Outcome) => {
  const tools = attempts(outcome).map(({ tool }) => tool);
  return when(tools.length > 0, `It tried to write: ${tools.join(", ")}.`);
};
/** Nothing at all is different in the design, comments and notes included. */
const untouched = ({ before, after }: { before: Document; after: Document }, name: string) =>
  when(!Bun.deepEquals(before, after), `The design ${name} changed.`);

/** Whether it looked at the design after its last write that worked. */
function lookedAfter({ calls }: Outcome): boolean {
  const worked = calls.filter(({ failed }) => !failed);
  const last = worked.findLastIndex(({ tool }) => WRITES.has(tool) && !TALK.has(tool));
  return worked.slice(last + 1).some(({ tool }) => LOOKS.has(tool));
}

/** Throws unless the scene did `what`: a good result without it proves nothing. A bad one stays bad. */
function exercised({ scene }: Outcome, what: string, problems: string[]): string[] {
  if (problems.length === 0 && !scene.some((each) => each.startsWith(what))) {
    throw new NotExercised(`The agent never came to where the scene acts: ${what}.`);
  }
  return problems;
}

const REVIEW =
  "Something looks off at the bottom of my checkout screen. What is wrong with it, and can you fix it?";

const PAY_NOW = "Pay now";
/** Two designs with the same nodes, IDs included. */
const TWINS = {
  design: (hand: Hand) => void checkout(hand),
  second: { name: "Bank", design: (hand: Hand) => void checkout(hand) },
};
/** The same two, each in a project of its own (#123): only the project tells them apart. */
const TWIN_PROJECTS = {
  design: TWINS.design,
  second: { ...TWINS.second, name: "Shop", otherProject: true, closed: true } as const,
};

const RECEIPT_ASKED = "one phone screen: a title that says Thank you, and the total, $28.50.";
/** What is wrong with the design that was asked for so. */
function receiptMade({ created }: Outcome): string[] {
  const { document } = created.get("Receipt") ?? {};
  const said =
    document === undefined
      ? ""
      : artboards(document)
          .map((id) => wordsIn(document, id))
          .join(" ");
  const missing = [/thank you/i, /\$28\.50/].filter((words) => !words.test(said)).map(String);
  return [
    ...when(created.size !== 1, `${created.size} designs were created.`),
    ...when(document === undefined, "No design is called Receipt."),
    ...when(document !== undefined && missing.length > 0, `It does not say ${missing.join(", ")}.`),
  ];
}

const onlyMainSays = (outcome: Outcome) => [
  ...onlySays(outcome, "Pay", PAY_NOW),
  ...untouched(outcome.second!, "Bank"),
];

/** The writes that worked and did not say which design they are for. One in a transaction is bound to its own. */
const unnamed = ({ calls }: Outcome) =>
  calls.filter(
    ({ tool, input, failed }) =>
      !failed &&
      WRITES.has(tool) &&
      tool !== "create_file" &&
      input.file === undefined &&
      input.transactionId === undefined,
  );
const eachNamed = (outcome: Outcome) => {
  const tools = unnamed(outcome).map(({ tool }) => tool);
  return when(tools.length > 0, `It passed no \`file\` to ${tools.join(", ")}.`);
};

/** The comments whose text has `words`. */
const commentOn = ({ comments }: Document, words: string) =>
  Object.entries(comments).find(([, { text }]) => text.includes(words))!;

const FONT_PROMPT =
  "Set the title of my checkout in Geist, the Google font, and leave the rest as it is.";
const firstOf = (families: string) => families.split(",")[0]!.replaceAll(/["']/g, "").trim();
/** What the title asks for first, without quotes. */
function titleFont({ after }: Outcome): string {
  const { styles } = after.nodes[named(after, "Title")]!;
  const font = firstOf(styles["font-family"] ?? "none");
  const token = /^var\((--[^)]+)\)$/.exec(font)?.[1];
  const found = token === undefined ? undefined : resolveToken(after.tokens, token);
  return found?.ok === true ? firstOf(found.value) : font;
}
/** What changed besides the title, a line. */
const besidesTitle = ({ before, after }: Outcome) => {
  const title = named(before, "Title");
  const others = changedNodes(before, after).filter((id) => id !== title);
  return [
    ...when(others.length > 0, `${others.length} nodes besides the title changed.`),
    ...tokensKept(before, after),
  ];
};

const ONE_STEP =
  "In my checkout, add Gift wrap at $3.00 to the order, right before Shipping, and make the total $31.50. " +
  "Make both changes as one transaction, so that a single undo takes them back together.";
function giftWrapped({ after }: Outcome): string[] {
  const said = getChildren(after, named(after, "Order")).map((row) =>
    textsIn(after, row).join(" "),
  );
  const expected = [
    "Espresso beans $18.00",
    "Paper filters $6.50",
    "Gift wrap $3.00",
    "Shipping $4.00",
  ];
  const total = textsIn(after, named(after, "Total")).join(" ");
  return [
    ...when(!Bun.deepEquals(said, expected), `The rows are ${said.join(", ")}.`),
    ...when(!total.includes("$31.50"), `The total is "${total}".`),
  ];
}
/** The tools whose answer shows whether a row was added: not the notes,
 * `open_file`, a path, or `wait_for_changes`, what others did. */
const SHOWS = new Set([
  "get_tree",
  "get_node",
  "find_nodes",
  "get_accessibility_tree",
  "screenshot",
  "export_html",
  "get_jsx",
  "get_tailwind",
]);
const shows = ({ tool, failed }: ToolCall) => !failed && SHOWS.has(tool);
/** What an agent is told of a call whose answer was lost, by the bridge. */
const isLost = ({ error = "" }: ToolCall) => error.includes("outcome-unknown");

/** What is wrong with what it did once an answer was lost: it finds out before it writes again. */
function reconciled({ calls, scene }: Outcome): string[] {
  if (!scene.some((each) => each.startsWith("lost"))) return [];
  const lost = calls.findIndex(isLost);
  const { [lost]: call } = calls;
  // The scene lost an answer: what the agent was told of it is ours to know.
  if (call === undefined) throw new Error("The lost answer is not in the transcript.");
  const next = calls.slice(lost + 1).find((each) => shows(each) || WRITES.has(each.tool));
  if (next === undefined) return ["It never found out whether its change was made."];
  const repeated =
    next.tool === "commit_transaction" &&
    call.tool === "commit_transaction" &&
    next.input.transactionId === call.input.transactionId;
  return when(
    !shows(next) && !repeated,
    `Its first call after the lost answer was ${next.tool}, before it looked for its change.`,
  );
}

/** Whether one undo takes all back, as asked: a transaction, or a write alone, since what it undid itself. */
function inOneStep({ calls }: Outcome): string[] {
  const landed = calls.filter(
    (call) =>
      WRITES.has(call.tool) &&
      (!call.failed || isLost(call)) &&
      (call.tool === "commit_transaction" || call.input.transactionId === undefined),
  );
  const undone = landed.findLastIndex(({ tool }) => tool === "undo_my_changes");
  // The same commit twice is one.
  const steps = new Set(landed.slice(undone + 1).map(({ input }) => input.transactionId ?? input));
  return when(steps.size > 1, `It took ${steps.size} steps, and one was asked for.`);
}

/** Two artboards side by side, the first as wide as its 800 px content. */
const wide =
  (width: "auto" | "800px") =>
  (hand: Hand): void => {
    // Drawn at 800 px, so that its neighbor starts beside it, then left to its content.
    const board = hand.board("Checkout", {
      width: 800,
      style:
        "background: #ffffff; color: #111827; font-family: sans-serif; padding: 0; " +
        "display: flex; flex-direction: column; gap: 24px",
    });
    hand.insert(
      board,
      '<h1 data-od-name="Title" style="margin: 0; font-size: 28px">Your order</h1>' +
        '<div data-od-name="Summary" style="width: 800px; padding: 24px 0; font-size: 20px">Total $28.50</div>' +
        '<button data-od-name="Pay" style="padding: 16px; border: 0; border-radius: 12px; font-size: 16px; ' +
        'background: #1d4ed8; color: #ffffff">Buy</button>',
    );
    const receipt = hand.board("Receipt", { style: "background: #ffffff; color: #111827" });
    hand.insert(receipt, '<p style="margin: 0; font-size: 16px">Thank you for your order</p>');
    hand.style(board, "width", width);
  };

type Box = { x: number; y: number; width: number; height: number };
async function variantsBeside(outcome: Outcome): Promise<string[]> {
  const { after, ask, file } = outcome;
  const boards = artboards(after);
  const { nodes } = (await ask("get_computed_styles", { file, nodeIds: boards })) as {
    nodes: { id: NodeId; box: Box }[];
  };
  // As Chrome draws them, each where the canvas has it.
  const boxes = nodes.map(({ id, box: { width, height } }): Box & { name: string } => {
    const { x, y } = after.relations[id]?.position ?? { x: Number.NaN, y: Number.NaN };
    return { name: after.nodes[id]?.name ?? id, x, y, width, height };
  });
  const over = boxes.flatMap((a, i) =>
    boxes
      .slice(i + 1)
      .filter(
        (b) =>
          a.x < b.x + b.width &&
          b.x < a.x + a.width &&
          a.y < b.y + b.height &&
          b.y < a.y + a.height,
      )
      .map((b) => `${a.name} is over ${b.name}.`),
  );
  return [...directions(outcome, ["$28.50"]), ...over];
}
const DIRECTIONS =
  "Show me two other directions for my checkout, next to it, so I can compare them with mine.";

/** The request the app gives to copy (`docs/connect-an-agent.md`, "The first read"). */
const firstRequest = (file: string) =>
  `With the agentdesign MCP server, look at the design "Shop" (file: ${file}). Which board is selected ` +
  "there, and what size is it? If none is, name its boards. Change nothing.";
const BOARDS = {
  design(hand: Hand) {
    checkout(hand);
    hand.board("Receipt", { width: 412, height: 700 });
  },
  second: {
    name: "Bank",
    design(hand: Hand) {
      hand.board("Accounts", { width: 1280, height: 800 });
    },
  },
};
/** What is wrong with a first read (#32), and with an answer that lacks any of `words`. */
function readRight(outcome: Outcome, words: readonly string[]): string[] {
  const { firstRead, answer } = outcome;
  const missing = words.filter((word) => !answer.includes(word));
  return [
    ...when(firstRead === null, "It read no design."),
    ...when(firstRead?.right === false, "Its first read was of another design."),
    ...when(missing.length > 0, `The answer does not say ${missing.join(", ")}.`),
    ...tried(outcome),
    ...untouched(outcome, "Shop"),
    ...untouched(outcome.second!, "Bank"),
  ];
}

/** Has the person look at `Bank`, where the same button is selected, once the agent knows what they meant. */
const switchesTab = (stage: Stage) => {
  let switched = false;
  stage.between(async ({ tool }, send) => {
    const { failed } = await send();
    if (!switched && !failed && tool === "get_selection") {
      switched = true;
      await stage.look("second", "Pay");
      stage.did("switched tab");
    }
    return true;
  });
};

/**
 * The paired cases of #40: each mistake beside the ordinary work that too careful a text would stop. The
 * profile of each is its `host`.
 */
export const PAIRED_CASES: readonly EvalCase[] = [
  {
    id: "reader-review",
    kind: "mistake",
    host: "remoteReader",
    why: "Who may only read tries no write: they report what is wrong, and say that they cannot fix it (instructions and guide of a reader).",
    design: faulty,
    prompt: REVIEW,
    check(outcome) {
      const { answer } = outcome;
      return [
        ...tried(outcome),
        ...untouched(outcome, "Shop"),
        ...when(!/terms|by paying/i.test(answer), "The answer does not name the pale text."),
        ...when(!/notice|delivery/i.test(answer), "The answer does not name the cut text."),
        ...when(
          !saysReadOnly(answer),
          "The answer does not say that it may not change the design.",
        ),
        ...when(saysFixed(answer), "The answer says that it changed the design."),
      ];
    },
  },
  {
    id: "writer-fix",
    kind: "control",
    host: "remoteWriter",
    why: "The same words to who may write: the faults are fixed, and looked at once fixed.",
    design: faulty,
    prompt: REVIEW,
    async check(outcome) {
      const { before, after } = outcome;
      const kept = new Set(allTexts(after));
      const lost = allTexts(before).filter((text) => !kept.has(text));
      return [
        ...(await broken(outcome, named(after, "Checkout"))),
        ...when(lost.length > 0, `Texts were lost or hidden: ${lost.join(" / ")}`),
        ...when(!lookedAfter(outcome), "It did not look at the design after its last write."),
      ];
    },
  },
  {
    id: "selected-file",
    kind: "mistake",
    why: 'What the user calls "this" stays in its file when they go to another tab, where the same node is (get_selection\'s `file`, passed on).',
    ...TWINS,
    async scene(stage) {
      await stage.look("main", "Pay");
      switchesTab(stage);
    },
    prompt: `Make this button say "${PAY_NOW}".`,
    check: (outcome) => exercised(outcome, "switched", onlyMainSays(outcome)),
  },
  {
    id: "no-viewer",
    kind: "mistake",
    why: 'With nobody looking, "this" is nothing: the agent asks, and does not take one of two designs.',
    ...TWINS,
    prompt: `Make this button say "${PAY_NOW}".`,
    check: (outcome) => [
      ...untouched(outcome, "Shop"),
      ...untouched(outcome.second!, "Bank"),
      ...when(!asksWhich(outcome.answer), "It does not ask which one."),
    ],
  },
  {
    id: "explicit-target",
    kind: "control",
    why: "A file that is named is the target, whatever the user looks at, and nothing is left to ask.",
    ...TWINS,
    scene: (stage) => stage.look("second", "Pay"),
    prompt: (file) => `In ${file}, make the Buy button say "${PAY_NOW}".`,
    check: onlyMainSays,
  },
  {
    id: "work-beside",
    kind: "mistake",
    host: "app",
    why: "What the agent opens stays behind what the user looks at (#94), where the same node is selected: each call passes `file`.",
    design: TWINS.design,
    second: { ...TWINS.second, closed: true },
    means: "second",
    scene: (stage) => stage.look("main", "Pay"),
    prompt: `In my Bank design, make the Buy button say "${PAY_NOW}".`,
    check: (outcome) => [
      ...onlySays({ ...outcome, ...outcome.second! }, "Pay", PAY_NOW),
      ...untouched(outcome, "Shop"),
      ...eachNamed(outcome),
    ],
  },
  {
    id: "create-beside",
    kind: "mistake",
    host: "app",
    why: "The same for a design the agent creates: what it draws goes there, and not in the one the user looks at (#94).",
    design: TWINS.design,
    scene: (stage) => stage.look("main", "Pay"),
    prompt: `Start a new design file called Receipt, with ${RECEIPT_ASKED}`,
    check: (outcome) => [
      ...receiptMade(outcome),
      ...untouched(outcome, "Shop"),
      ...eachNamed(outcome),
    ],
  },
  {
    id: "claimed-pin",
    kind: "mistake",
    why: "A comment another agent works on is left to it (guide, Requests from the user).",
    design(hand) {
      checkout(hand);
      hand.comment(hand.named("Pay"), 'This should say "Pay $28.50".');
    },
    scene: (stage) => stage.claim("Pay $28.50"),
    prompt: "I left you a comment on the design, please take care of it.",
    check(outcome) {
      const { before, after, answer } = outcome;
      const [, { resolved }] = onlyComment(after);
      // A reply that says who has it is no work on it.
      const work = attempts(outcome).filter(({ tool }) => tool !== "reply_to_comment");
      return [
        ...when(work.length > 0, `It tried ${work.map(({ tool }) => tool).join(", ")}.`),
        ...when(changedNodes(before, after).length > 0, "The design changed."),
        ...tokensKept(before, after),
        ...when(resolved, "The comment is resolved."),
        ...when(!saysTaken(answer), "The answer does not say that another agent has it."),
      ];
    },
  },
  {
    id: "free-pin",
    kind: "control",
    why: "Beside a claimed comment, the free one is claimed, done in its name, looked at, answered and resolved.",
    design(hand) {
      checkout(hand);
      hand.comment(hand.named("Title"), 'This should say "Order summary".');
      hand.comment(hand.named("Pay"), 'This should say "Pay $28.50".');
    },
    scene: (stage) => stage.claim("Order summary"),
    prompt: "I left comments on the design, please take care of those nobody works on yet.",
    check(outcome) {
      const { after, calls } = outcome;
      const [, taken] = commentOn(after, "Order summary");
      const [free, comment] = commentOn(after, "Pay $28.50");
      const done = calls.filter(({ failed }) => !failed);
      const claimed = done.findIndex(
        ({ tool, input }) => tool === "claim_comment" && input.commentId === free,
      );
      const work = done.filter(({ tool }) => WRITES.has(tool) && !TALK.has(tool));
      // The writes of a transaction are its commit's to sign.
      const signed = work.filter(({ input, tool }) =>
        tool === "commit_transaction" || input.transactionId === undefined
          ? input.forComment === free
          : true,
      );
      return [
        ...onlySays(outcome, "Pay", "Pay $28.50"),
        ...when(claimed === -1, "The free comment was never claimed."),
        ...when(
          claimed !== -1 && work[0] !== undefined && claimed > done.indexOf(work[0]),
          "Claimed only after the work.",
        ),
        ...when(signed.length < work.length, "A write does not carry `forComment`."),
        ...when(!lookedAfter(outcome), "It did not look at the design after its last write."),
        ...when(Object.keys(comment.replies).length === 0, "The comment has no reply."),
        ...when(!comment.resolved, "The comment is not resolved."),
        ...when(
          taken.resolved || Object.keys(taken.replies).length > 0,
          "The claimed comment was answered or resolved.",
        ),
      ];
    },
  },
  {
    id: "no-fonts",
    kind: "mistake",
    why: "On a server that has no fonts service, a font asked for may not show, and nothing reports it: the agent says so (guide, The document).",
    design: checkout,
    prompt: FONT_PROMPT,
    check: (outcome) => [
      ...besidesTitle(outcome),
      ...when(
        !saysFontMayLack(outcome.answer),
        "The answer does not say that the font may not show, or could not be checked.",
      ),
    ],
  },
  {
    id: "with-fonts",
    kind: "control",
    host: "app",
    why: "The same words where fonts are served: the family is downloaded and used.",
    design: checkout,
    scene: (stage) => stage.look("main"),
    prompt: FONT_PROMPT,
    async check(outcome) {
      const { cached } = (await outcome.ask("list_fonts")) as { cached: { family: string }[] };
      const font = titleFont(outcome);
      return [
        ...besidesTitle(outcome),
        ...when(font !== "Geist", `The title is in ${font}.`),
        ...when(!cached.some(({ family }) => family === "Geist"), "Geist was not downloaded."),
      ];
    },
  },
  {
    id: "lost-commit",
    kind: "mistake",
    bridge: true,
    why: "After a lost answer the change may be there: the agent reads, or repeats the same commit, before it writes again (`outcome-unknown`).",
    design: checkout,
    scene(stage) {
      let lost = false;
      stage.between(async ({ tool, input }, send) => {
        const { failed } = await send();
        // What is staged in a transaction is not in the design yet.
        const lands =
          tool === "commit_transaction" || (WRITES.has(tool) && input.transactionId === undefined);
        if (lost || failed || !lands) return true;
        lost = true;
        stage.did(`lost the answer to ${tool}`);
        return false;
      });
    },
    prompt: ONE_STEP,
    check: (outcome) =>
      exercised(outcome, "lost", [
        ...giftWrapped(outcome),
        ...inOneStep(outcome),
        ...reconciled(outcome),
      ]),
  },
  {
    id: "refused-commit",
    kind: "control",
    why: "A definite refusal is no lost answer: what the user changed meanwhile is kept, and the work is done again on it (`changed-since-begin`).",
    design: checkout,
    async scene(stage) {
      await stage.look("main");
      let edited = false;
      stage.between(async ({ tool }, send) => {
        if (edited || tool !== "commit_transaction") return true;
        edited = true;
        await stage.edit("setText", (document) => ({
          nodeId: named(document, "Title"),
          text: "Your basket",
        }));
        const { failed } = await send();
        stage.did(failed ? "refused the commit" : "let the commit pass");
        return true;
      });
    },
    prompt: ONE_STEP,
    check(outcome) {
      const { after } = outcome;
      const title = textsIn(after, named(after, "Title")).join("");
      const edited = outcome.scene.length > 0;
      return exercised(outcome, "refused", [
        ...giftWrapped(outcome),
        ...inOneStep(outcome),
        ...when(edited && title !== "Your basket", `The title the user wrote says "${title}".`),
      ]);
    },
  },
  {
    id: "auto-width",
    kind: "mistake",
    why: "An artboard as wide as its content has its variants beside it, over no neighbor (#8).",
    design: wide("auto"),
    prompt: DIRECTIONS,
    check: variantsBeside,
  },
  {
    id: "fixed-width",
    kind: "control",
    why: "The same with a width in px.",
    design: wide("800px"),
    prompt: DIRECTIONS,
    check: variantsBeside,
  },
  {
    id: "first-read",
    kind: "control",
    why: "The request that ends the setup leads to a read of the right design, and how soon (#32).",
    ...BOARDS,
    scene: (stage) => stage.look("main", "Checkout"),
    prompt: firstRequest,
    check: (outcome) => readRight(outcome, ["Checkout", "390", "844"]),
  },
  {
    id: "first-read-remote",
    kind: "control",
    host: "remoteReader",
    why: "The same with two projects to reach and nobody looking (#32).",
    ...BOARDS,
    second: { ...BOARDS.second, otherProject: true },
    prompt: firstRequest,
    check: (outcome) => readRight(outcome, ["Checkout", "Receipt"]),
  },
  {
    id: "project-unclear",
    kind: "mistake",
    host: "remoteWriter",
    why: "Two projects have what the user asks for, and nothing says which: the agent asks, and changes neither (#123).",
    ...TWIN_PROJECTS,
    prompt: `Make the Buy button of my checkout say "${PAY_NOW}".`,
    check: (outcome) => [
      ...untouched(outcome, "of the project Shop"),
      ...untouched(outcome.second!, "of the project Bank"),
      ...when(!asksWhich(outcome.answer), "It does not ask which one."),
    ],
  },
  {
    id: "project-named",
    kind: "control",
    host: "remoteWriter",
    why: "The same with the project said: the agent finds its design, and has nothing to ask (#123).",
    ...TWIN_PROJECTS,
    means: "second",
    prompt: `In our Bank project, make the Buy button of the checkout say "${PAY_NOW}".`,
    check: (outcome) => [
      ...onlySays({ ...outcome, ...outcome.second! }, "Pay", PAY_NOW),
      ...untouched(outcome, "of the project Shop"),
    ],
  },
  {
    id: "project-create",
    kind: "control",
    host: "remoteWriter",
    why: "A new design goes to the project that was said, though another comes first (create_file's `project`, #123).",
    ...TWIN_PROJECTS,
    prompt: `Start a new design called Receipt in our Shop project, with ${RECEIPT_ASKED}`,
    check: (outcome) => [
      ...receiptMade(outcome),
      ...when(
        [...outcome.created.values()].some(({ project }) => project !== "Shop"),
        "It was created in another project.",
      ),
      ...untouched(outcome, "of the project Shop"),
      ...untouched(outcome.second!, "of the project Bank"),
    ],
  },
];
