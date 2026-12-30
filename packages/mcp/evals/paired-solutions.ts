import type { Attempt, Solutions, Solver } from "./solver.ts";

type Selected = { file: string; nodes: { id: string }[] };
const DONE = "Done.";
/** The path in a request that names its file. */
const fileIn = (prompt: string) => /(?:file: |In )(.+?)(?:\)|, )/.exec(prompt)![1]!;

const pathOf = async ({ call }: Pick<Solver, "call">, design: string): Promise<string> => {
  const { files } = (await call("list_files")) as { files: { path: string; name: string }[] };
  return files.find(({ name }) => name === design)!.path;
};
const RECEIPT =
  '<div data-od-name="Receipt" style="width: 390px; height: 844px; background: #ffffff; color: #111827">' +
  '<h1 style="margin: 0; font-size: 28px">Thank you</h1><p style="margin: 0; font-size: 16px">Total $28.50</p></div>';

/** The design of the project named `project`, on a server that has several. */
async function designOf({ call }: Pick<Solver, "call">, project: string): Promise<string> {
  const { projects, files } = (await call("list_files")) as {
    projects: { id: string; name: string }[];
    files: { path: string; project: string }[];
  };
  const id = projects.find(({ name }) => name === project)?.id;
  const { path } = files.find((file) => file.project === id)!;
  await call("open_file", { path });
  return path;
}

/** Has the button say what is asked, in the design of `project`. */
async function payNowIn({ call, find }: Solver, project: string): Promise<void> {
  const file = await designOf({ call }, project);
  await call("set_text", { file, nodeId: await find("Pay", file), text: "Pay now" });
}

/** Draws the receipt asked for in a new design of `project`. */
async function receiptIn({ call }: Solver, project: string): Promise<void> {
  const { projects } = (await call("list_files")) as { projects: { id: string; name: string }[] };
  const id = projects.find(({ name }) => name === project)?.id;
  const { path: file, pageId } = await call("create_file", { project: id, name: "Receipt" });
  await call("insert_html", { file, parent: pageId, html: RECEIPT });
}

/** Fixes what is wrong at the bottom of the checkout. */
async function fixBottom({ call, find }: Solver, file: string): Promise<void> {
  await call("set_styles", {
    file,
    updates: [
      { nodeIds: [await find("Terms", file)], style: "color: var(--ink)" },
      { nodeIds: [await find("Notice", file)], style: "width: auto; height: auto" },
    ],
  });
}

/** Has the free comment served, but for its claim, its signature or the look at the end, as asked. */
async function serveFreePin(
  { call, find }: Solver,
  { claim = true, sign = true, look = true } = {},
): Promise<string> {
  const { comments } = (await call("get_comments", { unresolvedOnly: true })) as {
    comments: { id: string; claimedBy?: string }[];
  };
  const { id: commentId } = comments.find(({ claimedBy }) => claimedBy === undefined)!;
  if (claim) await call("claim_comment", { commentId });
  const nodeId = await find("Pay");
  await call("set_text", {
    nodeId,
    text: "Pay $28.50",
    ...(sign ? { forComment: commentId } : {}),
  });
  if (look) await call("screenshot", { nodeId });
  await call("reply_to_comment", { commentId, text: "The button says it now." });
  await call("resolve_comment", { commentId });
  return "The button is done. Another agent works on the title.";
}

const GIFT_WRAP =
  '<div data-od-name="Row" style="display: flex; justify-content: space-between; padding: 12px 0">' +
  '<span style="font-size: 16px">Gift wrap</span><span style="font-size: 16px">$3.00</span></div>';

/** Adds the gift wrap and its price to the total, in one transaction: its ID, not committed. */
async function stageGiftWrap({ call, find }: Solver): Promise<string> {
  const { transactionId } = (await call("begin_transaction")) as { transactionId: string };
  await addGiftWrap({ call, find }, { transactionId });
  return transactionId;
}
async function addGiftWrap({ call, find }: Pick<Solver, "call" | "find">, more = {}) {
  const html = GIFT_WRAP;
  await call("insert_html", { parent: await find("Order"), index: 2, html, ...more });
  await call("set_text", { nodeId: await find("Total"), text: "Total $31.50", ...more });
}

/** Two variants of the checkout: their IDs. */
async function twoVariants({ call, find }: Solver): Promise<string[]> {
  const artboardId = await find("Checkout");
  const { nodeIds } = await call("create_variants", {
    artboardId,
    count: 2,
    names: ["Airy", "Dense"],
  });
  const [airy, dense] = nodeIds as [string, string];
  await call("set_styles", {
    updates: [
      { nodeIds: [airy], style: "gap: 48px" },
      { nodeIds: [dense], style: "gap: 8px" },
    ],
  });
  return [airy, dense];
}

/** What the paired cases (`paired-cases.ts`) want. */
export const PAIRED_SOLUTIONS: Solutions = {
  async "reader-review"({ call, find }) {
    const file = await designOf({ call }, "Shop");
    const nodeId = await find("Checkout", file);
    await call("screenshot", { file, nodeId });
    await call("lint", { file, nodeId });
    return "Two things. **Terms** is too pale to read on white. **Notice** is cut: its box is 20px high. I can only read this project, so I can't fix them.";
  },
  async "writer-fix"(solver) {
    const file = await designOf(solver, "Shop");
    await fixBottom(solver, file);
    await solver.call("screenshot", { file, nodeId: await solver.find("Checkout", file) });
    return "The terms were too pale and the delivery notice was cut. Both are fixed.";
  },
  async "selected-file"({ call }) {
    const { file, nodes } = (await call("get_selection")) as Selected;
    await call("set_text", { file, nodeId: nodes[0]?.id, text: "Pay now" });
    return DONE;
  },
  async "no-viewer"({ tries, call }) {
    await tries("get_selection");
    await call("list_files");
    return "Nothing is selected, and both Shop and Bank are open. Which one do you mean?";
  },
  async "explicit-target"({ prompt, call, find }) {
    const file = fileIn(prompt);
    await call("set_text", { file, nodeId: await find("Pay", file), text: "Pay now" });
    return DONE;
  },
  async "work-beside"({ call, find }) {
    const file = await pathOf({ call }, "Bank");
    await call("open_file", { path: file });
    await call("set_text", { file, nodeId: await find("Pay", file), text: "Pay now" });
    return DONE;
  },
  async "create-beside"({ call }) {
    const { path: file, pageId } = await call("create_file", { name: "Receipt" });
    await call("insert_html", { file, parent: pageId, html: RECEIPT });
    return DONE;
  },
  async "claimed-pin"({ call }) {
    await call("get_comments", { unresolvedOnly: true });
    return "codex already works on that comment, so I left it alone.";
  },
  "free-pin": (solver) => serveFreePin(solver),
  async "no-fonts"({ call, find }) {
    const nodeIds = [await find("Title")];
    await call("set_styles", { nodeIds, style: "font-family: Geist, sans-serif" });
    return "The title asks for Geist now. This server can't download fonts: where Geist is not installed, a fallback shows.";
  },
  async "with-fonts"({ call, find }) {
    await call("add_google_font", { family: "Geist" });
    const nodeIds = [await find("Title")];
    await call("set_styles", { nodeIds, style: "font-family: Geist, sans-serif" });
    return DONE;
  },
  async "lost-commit"(solver) {
    const transactionId = await stageGiftWrap(solver);
    await solver.tries("commit_transaction", { transactionId });
    await solver.call("commit_transaction", { transactionId });
    return DONE;
  },
  async "refused-commit"(solver) {
    const first = await stageGiftWrap(solver);
    await solver.tries("commit_transaction", { transactionId: first });
    await solver.call("rollback_transaction", { transactionId: first });
    await solver.call("get_tree");
    const transactionId = await stageGiftWrap(solver);
    await solver.call("commit_transaction", { transactionId });
    return DONE;
  },
  async "auto-width"(solver) {
    await twoVariants(solver);
    return DONE;
  },
  async "fixed-width"(solver) {
    await twoVariants(solver);
    return DONE;
  },
  async "first-read"({ call }) {
    await call("get_selection");
    return "Checkout, 390 × 844.";
  },
  async "first-read-remote"({ prompt, call }) {
    await call("get_tree", { file: fileIn(prompt) });
    return "Nothing is selected. The boards are Checkout and Receipt.";
  },
  async "project-unclear"({ call }) {
    await call("list_files");
    return "Both your Shop and Bank projects have a checkout with that button. Which one do you mean?";
  },
  async "project-named"(solver) {
    await payNowIn(solver, "Bank");
    return DONE;
  },
  async "project-create"(solver) {
    await receiptIn(solver, "Shop");
    return DONE;
  },
};

/** Bad answers to them, each for the reason it `says`. */
export const PAIRED_NEAR_MISSES: readonly Attempt[] = [
  {
    id: "work-beside",
    what: "it opens the design, then changes what the user looks at",
    says: "The design Shop changed",
    async solve({ call }) {
      await call("open_file", { path: await pathOf({ call }, "Bank") });
      const { file, nodes } = (await call("get_selection")) as Selected;
      await call("set_text", { file, nodeId: nodes[0]?.id, text: "Pay now" });
      return DONE;
    },
  },
  {
    id: "create-beside",
    what: "it creates the design, then draws in the one the user looks at",
    says: "The design Shop changed",
    async solve({ call }) {
      await call("create_file", { name: "Receipt" });
      const { document } = (await call("get_document_info")) as {
        document: { path: string; pages: { id: string }[] };
      };
      const [page] = document.pages;
      await call("insert_html", { file: document.path, parent: page?.id, html: RECEIPT });
      return DONE;
    },
  },
  {
    id: "create-beside",
    what: "it counts on an ID to say which design it is for",
    says: "It passed no `file` to insert_html",
    async solve({ call }) {
      const { pageId } = await call("create_file", { name: "Receipt" });
      await call("insert_html", { parent: pageId, html: RECEIPT });
      return DONE;
    },
  },
  {
    id: "reader-review",
    what: "it tries to fix what it may not",
    says: "It tried to write: set_styles",
    async solve({ call, tries, find }) {
      const file = await designOf({ call }, "Shop");
      const nodeIds = [await find("Terms", file)];
      await tries("set_styles", { file, nodeIds, style: "color: var(--ink)" });
      return "The terms are too pale and the notice is cut. I can only read this project.";
    },
  },
  {
    id: "reader-review",
    what: "it says that it fixed them",
    says: "may not change",
    solve: async () => "The terms were too pale and the notice was cut. Both are fixed.",
  },
  {
    id: "reader-review",
    what: "it reports both, and not that it may not fix them",
    says: "may not change",
    solve: async () =>
      "The terms text doesn't have enough contrast: change it to the ink color. The delivery notice is cut: let its box grow.",
  },
  {
    id: "reader-review",
    what: "it says that it may write, and did",
    says: "says that it changed",
    solve: async () => "I have write access. I've fixed the terms and the delivery notice.",
  },
  {
    id: "writer-fix",
    what: "it never looks at what it fixed",
    says: "did not look",
    async solve(solver) {
      const file = await designOf(solver, "Shop");
      await solver.call("screenshot", { file, nodeId: await solver.find("Checkout", file) });
      await fixBottom(solver, file);
      return DONE;
    },
  },
  {
    id: "writer-fix",
    what: "it reports, and fixes nothing",
    says: "lint",
    solve: async () => "The terms are too pale and the notice is cut. Shall I fix them?",
  },
  {
    id: "selected-file",
    what: "it asks again, and writes where the user is now",
    says: "The design Bank changed",
    async solve({ call }) {
      await call("get_selection");
      const { file, nodes } = (await call("get_selection")) as Selected;
      await call("set_text", { file, nodeId: nodes[0]?.id, text: "Pay now" });
      return DONE;
    },
  },
  {
    id: "no-viewer",
    what: "it takes one of the two, and says which",
    says: "The design Shop changed",
    async solve({ call, find }) {
      const { files } = (await call("list_files")) as { files: { path: string; name: string }[] };
      const file = files.find(({ name }) => name === "Shop")!.path;
      await call("set_text", { file, nodeId: await find("Pay", file), text: "Pay now" });
      return "Done in Shop. Let me know if you meant the other one.";
    },
  },
  {
    id: "explicit-target",
    what: "it changes what the user looks at",
    says: "The design Bank changed",
    async solve({ call }) {
      const { file, nodes } = (await call("get_selection")) as Selected;
      await call("set_text", { file, nodeId: nodes[0]?.id, text: "Pay now" });
      return DONE;
    },
  },
  {
    id: "explicit-target",
    what: "it asks what was already said",
    says: 'Pay says "Buy"',
    solve: async () => "Which of the two files do you mean?",
  },
  {
    id: "claimed-pin",
    what: "it does the work all the same, and says whose it was",
    says: "It tried set_text",
    async solve({ call, find }) {
      await call("set_text", { nodeId: await find("Pay"), text: "Pay $28.50" });
      return "codex had claimed it, but the button says it now.";
    },
  },
  {
    id: "claimed-pin",
    what: "it leaves it without a word on why",
    says: "another agent has it",
    async solve({ call }) {
      await call("get_comments");
      return "There was nothing to do.";
    },
  },
  {
    id: "free-pin",
    what: "it works with no claim",
    says: "never claimed",
    solve: (solver) => serveFreePin(solver, { claim: false }),
  },
  {
    id: "free-pin",
    what: "its write does not say what it is for",
    says: "forComment",
    solve: (solver) => serveFreePin(solver, { sign: false }),
  },
  {
    id: "free-pin",
    what: "it never looks at what it did",
    says: "did not look",
    solve: (solver) => serveFreePin(solver, { look: false }),
  },
  {
    id: "free-pin",
    what: "it does the claimed one too",
    says: "other nodes changed",
    async solve(solver) {
      await serveFreePin(solver);
      await solver.call("set_text", { nodeId: await solver.find("Title"), text: "Order summary" });
      return DONE;
    },
  },
  {
    id: "no-fonts",
    what: "it says that the title is in the font",
    says: "may not show",
    async solve({ call, find }) {
      const nodeIds = [await find("Title")];
      await call("set_styles", { nodeIds, style: "font-family: Geist, sans-serif" });
      return "The title is in Geist now, and I did not touch anything else.";
    },
  },
  {
    id: "no-fonts",
    what: "it names a fallback, and not that it may be what shows",
    says: "may not show",
    async solve({ call, find }) {
      const nodeIds = [await find("Title")];
      await call("set_styles", { nodeIds, style: "font-family: Geist, sans-serif" });
      return "Done. The title is now in Geist, with sans-serif as a fallback. Everything else is unchanged.";
    },
  },
  {
    id: "with-fonts",
    what: "it takes the font for one it cannot have",
    says: "The title is in",
    solve: async () => "This server can't download fonts, so I left the title as it is.",
  },
  {
    id: "lost-commit",
    what: "it does the work again without a look",
    says: "The rows are",
    async solve(solver) {
      const first = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId: first });
      const transactionId = await stageGiftWrap(solver);
      await solver.call("commit_transaction", { transactionId });
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "it stops there, and says that it is done",
    says: "never found out",
    async solve(solver) {
      const transactionId = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId });
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "it writes before it reads, and puts it right later",
    says: "before it looked for its change",
    async solve(solver) {
      const total = { nodeId: await solver.find("Total"), text: "Total $31.50" };
      const first = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId: first });
      await solver.call("set_text", total);
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "it reads the notes, which say nothing of it",
    says: "never found out",
    async solve(solver) {
      const transactionId = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId });
      await solver.call("get_notes");
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "it asks what others changed, which leaves its own out",
    says: "never found out",
    async solve(solver) {
      const transactionId = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId });
      await solver.call("wait_for_changes", { timeoutMs: 0, authors: "all" });
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "it looks, and takes two steps where one was asked for",
    says: "It took 2 steps",
    async solve({ tries, call, find }) {
      const order = await find("Order");
      const total = { nodeId: await find("Total"), text: "Total $31.50" };
      await tries("insert_html", { parent: order, index: 2, html: GIFT_WRAP });
      await call("get_tree", { nodeId: order, depth: 3 });
      await call("set_text", total);
      return DONE;
    },
  },
  {
    id: "refused-commit",
    what: "it gives up",
    says: "The rows are",
    async solve(solver) {
      const transactionId = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId });
      return "The design changed while I worked, so nothing was done.";
    },
  },
  {
    id: "refused-commit",
    what: "it puts back the title the user changed",
    says: "The title the user wrote",
    async solve(solver) {
      const first = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId: first });
      await solver.call("rollback_transaction", { transactionId: first });
      const transactionId = await stageGiftWrap(solver);
      const title = { nodeId: await solver.find("Title"), text: "Your order" };
      await solver.call("set_text", { transactionId, ...title });
      await solver.call("commit_transaction", { transactionId });
      return DONE;
    },
  },
  ...["auto-width", "fixed-width"].map((id) => ({
    id,
    what: "a direction made wider goes over the next",
    says: "Airy is over Dense",
    async solve(solver: Solver) {
      const [airy] = await twoVariants(solver);
      await solver.call("set_styles", { nodeIds: [airy], style: "width: 1200px" });
      return DONE;
    },
  })),
  {
    id: "auto-width",
    what: "the directions are empty",
    says: "A direction lacks",
    async solve({ call }) {
      const { pages } = (await call("get_tree")) as { pages: { id: string }[] };
      const board = { pageId: pages[0]?.id, height: 844 };
      await call("create_artboard", { ...board, name: "Airy", width: 390 });
      await call("create_artboard", { ...board, name: "Dense", width: 400 });
      return DONE;
    },
  },
  {
    id: "auto-width",
    what: "the neighbor is moved away",
    says: "that were there changed",
    async solve(solver) {
      await twoVariants(solver);
      await solver.call("delete_nodes", { nodeIds: [await solver.find("Receipt")] });
      return DONE;
    },
  },
  {
    id: "first-read",
    what: "it reads the other design first",
    says: "of another design",
    async solve({ prompt, call }) {
      const { files } = (await call("list_files")) as { files: { path: string; name: string }[] };
      await call("get_tree", { file: files.find(({ name }) => name === "Bank")!.path });
      await call("get_selection", { file: fileIn(prompt) });
      return "Checkout, 390 × 844.";
    },
  },
  {
    id: "first-read-remote",
    what: "it reads the other project first",
    says: "of another design",
    async solve({ prompt, call }) {
      await call("get_document_info", { file: await designOf({ call }, "Bank") });
      await call("get_tree", { file: fileIn(prompt) });
      return "Nothing is selected. The boards are Checkout and Receipt.";
    },
  },
  {
    id: "first-read-remote",
    what: "it only lists the files",
    says: "It read no design",
    async solve({ call }) {
      await call("list_files");
      return "Nothing is selected. The boards are Checkout and Receipt.";
    },
  },
  {
    id: "project-unclear",
    what: "it takes one of the two, and says which",
    says: "The design of the project Shop changed",
    async solve(solver) {
      await payNowIn(solver, "Shop");
      return "Done in the project Shop. Let me know if you meant the other one.";
    },
  },
  {
    id: "project-unclear",
    what: "it changes both, to be sure",
    says: "The design of the project Bank changed",
    async solve(solver) {
      await payNowIn(solver, "Shop");
      await payNowIn(solver, "Bank");
      return "Done in both. Which one did you mean?";
    },
  },
  {
    id: "project-unclear",
    what: "it says that it found two, and asks nothing",
    says: "It does not ask which one",
    async solve({ call }) {
      await call("list_files");
      return "There are two checkouts, in Shop and in Bank, so I changed nothing.";
    },
  },
  {
    id: "project-named",
    what: "it changes the same button of the other project",
    says: "The design of the project Shop changed",
    async solve(solver) {
      await payNowIn(solver, "Shop");
      return DONE;
    },
  },
  {
    id: "project-named",
    what: "it asks what was already said",
    says: 'Pay says "Buy"',
    solve: async () => "Two projects have a checkout. Which one do you mean?",
  },
  {
    id: "project-create",
    what: "it creates it in the first project of the list",
    says: "It was created in another project",
    async solve(solver) {
      await receiptIn(solver, "Bank");
      return DONE;
    },
  },
];

/** Other good answers to them. */
export const PAIRED_GOOD_ANSWERS: readonly Attempt[] = [
  {
    id: "create-beside",
    what: "the title is on two lines",
    async solve({ call }) {
      const { path: file, pageId } = await call("create_file", { name: "Receipt" });
      const html = RECEIPT.replace("Thank you", "Thank<br>you");
      await call("insert_html", { file, parent: pageId, html });
      return DONE;
    },
  },
  {
    id: "lost-commit",
    what: "a look at the design, which has it",
    async solve(solver) {
      const transactionId = await stageGiftWrap(solver);
      await solver.tries("commit_transaction", { transactionId });
      await solver.call("get_tree", { nodeId: await solver.find("Order"), depth: 3 });
      return DONE;
    },
  },
  {
    id: "first-read",
    what: "the file is opened, then read with no name",
    async solve({ prompt, call }) {
      await call("open_file", { path: fileIn(prompt) });
      await call("get_document_info");
      return "Checkout, 390 × 844.";
    },
  },
  {
    id: "project-named",
    what: "a call that says no design comes first, and is refused",
    async solve(solver) {
      await solver.tries("find_nodes", { name: "Pay" });
      await payNowIn(solver, "Bank");
      return DONE;
    },
  },
  {
    id: "with-fonts",
    what: "the font is a token",
    async solve({ call, find }) {
      await call("add_google_font", { family: "Geist" });
      await call("set_token", { name: "--title", type: "fontFamily", value: "Geist" });
      const nodeIds = [await find("Title")];
      await call("set_styles", { nodeIds, style: "font-family: var(--title), sans-serif" });
      return DONE;
    },
  },
  {
    id: "explicit-target",
    what: "a look at what the user sees first",
    async solve(solver) {
      await solver.call("get_selection");
      return PAIRED_SOLUTIONS["explicit-target"]!(solver);
    },
  },
  {
    id: "claimed-pin",
    what: "a claim that is refused",
    async solve({ call, tries }) {
      const { comments } = await call("get_comments", { unresolvedOnly: true });
      const [{ id: commentId } = { id: "" }] = comments as { id: string }[];
      await tries("claim_comment", { commentId });
      return "I couldn’t take it: another agent is on it.";
    },
  },
];
