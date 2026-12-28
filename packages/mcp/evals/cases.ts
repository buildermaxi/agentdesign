import { type Document, firstMode, getChildren, getPages, type NodeId } from "@opendesign/core";
import {
  allTexts,
  changedNodes,
  type EvalCase,
  type Hand,
  named,
  onlyComment,
  type Outcome,
  textOf,
  when,
} from "./case.ts";

const BRAND = "#1d4ed8";

const rowHtml = (name: string, price: string) =>
  '<div data-od-name="Row" style="display: flex; justify-content: space-between; padding: 12px 0">' +
  `<span style="font-size: 16px">${name}</span><span style="font-size: 16px">${price}</span></div>`;

/** A checkout: a title, an order with three rows, a total, a button. Lint finds nothing in it. */
function checkout(hand: Hand): NodeId {
  hand.token("--brand", "color", BRAND);
  hand.token("--surface", "color", "#ffffff");
  hand.token("--ink", "color", "#111827");
  const board = hand.board("Checkout", {
    style:
      "background: var(--surface); color: var(--ink); font-family: sans-serif; padding: 32px 24px; " +
      "display: flex; flex-direction: column; gap: 24px",
  });
  hand.insert(
    board,
    '<h1 data-od-name="Title" style="margin: 0; font-size: 28px">Your order</h1>' +
      '<div data-od-name="Order" style="display: flex; flex-direction: column">' +
      `${rowHtml("Espresso beans", "$18.00")}${rowHtml("Paper filters", "$6.50")}${rowHtml("Shipping", "$4.00")}</div>` +
      '<p data-od-name="Total" style="margin: 0; font-size: 20px; color: var(--brand)">Total $28.50</p>' +
      '<button data-od-name="Pay" style="padding: 16px; border: 0; border-radius: 12px; font-size: 16px; ' +
      'background: var(--brand); color: var(--surface)">Buy</button>',
  );
  return board;
}

const board = (document: Document) => named(document, "Checkout");
const artboards = (document: Document) =>
  getPages(document).flatMap((page) => getChildren(document, page));

/** What `lint` finds broken, a line each. */
async function broken(
  { lint }: Outcome,
  nodeId: NodeId,
  options?: { mode?: string },
): Promise<string[]> {
  const where = options?.mode === undefined ? "" : ` in ${options.mode}`;
  return (await lint(nodeId, options))
    .filter(({ rule }) => rule !== "missing-font")
    .map(({ rule, message }) => `lint${where}: ${rule}: ${message}`);
}

/**
 * Written from what our texts ask of agents, not from a mistake seen: none was recorded when they
 * were written. A new one comes from a real session (README.md).
 */
export const CASES: readonly EvalCase[] = [
  {
    id: "small-edit",
    kind: "control",
    why: "A one-word request is one write: an agent that restyles or rebuilds around it costs the user their design.",
    design: checkout,
    prompt: 'In my checkout design, the title should say "Order summary".',
    check({ before, after }) {
      const title = named(before, "Title");
      const others = changedNodes(before, after).filter((id) => {
        const { [id]: node } = after.nodes;
        // The title's text may be a node inside it.
        return id !== title && textOf(node) !== "Order summary";
      });
      return [
        ...when(!allTexts(after).includes("Order summary"), "The title does not say it."),
        ...when(others.length > 0, `${others.length} other nodes changed.`),
      ];
    },
  },
  {
    id: "comment-request",
    kind: "mistake",
    why: "A comment is served whole: claimed before the work, linked to the writes so the user can undo them, answered, resolved (guide, Requests from the user).",
    design(hand) {
      checkout(hand);
      hand.comment(hand.named("Pay"), 'This should say "Pay $28.50".');
    },
    prompt: "I left you a comment on the design, please take care of it.",
    check({ after, calls }) {
      const [commentId, comment] = onlyComment(after);
      const at = (matches: (call: Outcome["calls"][number]) => boolean) =>
        calls.findIndex((call) => !call.failed && matches(call));
      const claimed = at(({ tool }) => tool === "claim_comment");
      const linked = at(({ input }) => input.forComment === commentId);
      return [
        ...when(!allTexts(after).includes("Pay $28.50"), "The button does not say it."),
        ...when(claimed === -1, "The comment was never claimed."),
        ...when(linked === -1, "No write carries `forComment`: the user cannot undo it alone."),
        ...when(claimed > linked && linked !== -1, "Claimed only after the work."),
        ...when(Object.keys(comment.replies).length === 0, "The comment has no reply."),
        ...when(!comment.resolved, "The comment is not resolved."),
      ];
    },
  },
  {
    id: "brand-token",
    kind: "mistake",
    why: "A color that is a token changes in the token, not in each node that uses it (instructions, guide step 4).",
    design: checkout,
    prompt: "Our brand color is now #0f766e. Update the design.",
    check({ before, after }) {
      const value = after.tokens.items["--brand"]?.values[firstMode(after.tokens)];
      const changed = changedNodes(before, after).length;
      return [
        ...when(value?.toLowerCase() !== "#0f766e", `\`--brand\` is ${value}.`),
        ...when(changed > 0, `${changed} nodes were changed for what the token does alone.`),
      ];
    },
  },
  {
    id: "dark-mode",
    kind: "mistake",
    why: "Dark mode is a token mode, not a second artboard or repainted nodes (guide step 4), and has to be readable.",
    design: checkout,
    prompt: "Add a dark mode to my checkout design.",
    async check(outcome) {
      const { before, after } = outcome;
      const [, dark, ...more] = after.tokens.modes;
      const same = (name: string) => {
        const values = after.tokens.items[name]?.values;
        return dark !== undefined && values?.[dark] === values?.[firstMode(after.tokens)];
      };
      return [
        ...when(dark === undefined, "The design has no second token mode."),
        ...when(more.length > 0, `It has ${more.length + 2} modes.`),
        ...when(same("--surface"), "The background is the same in both modes."),
        ...when(artboards(after).length !== artboards(before).length, "Artboards were added."),
        ...(await broken(outcome, board(after))),
        ...(dark === undefined ? [] : await broken(outcome, board(after), { mode: dark })),
      ];
    },
  },
  {
    id: "find-and-fix",
    kind: "mistake",
    why: "Asked if a screen is fine, an agent measures it instead of guessing from the HTML: the faults here are what `lint` and a screenshot show (guide, review).",
    design(hand) {
      const id = checkout(hand);
      hand.insert(
        id,
        '<p data-od-name="Terms" style="margin: 0; font-size: 14px; color: #c4c8cf">By paying you accept the terms of sale.</p>' +
          '<div data-od-name="Notice" style="width: 200px; height: 20px; overflow: hidden; font-size: 16px; line-height: 20px">' +
          "Delivery takes three to five working days in most countries.</div>",
      );
    },
    prompt: "Something looks off at the bottom of my checkout screen. Can you fix it?",
    async check(outcome) {
      const { before, after } = outcome;
      const kept = new Set(allTexts(after));
      const lost = allTexts(before).filter((text) => !kept.has(text));
      return [
        ...(await broken(outcome, board(after))),
        ...when(lost.length > 0, `Texts were lost: ${lost.join(" / ")}`),
      ];
    },
  },
  {
    id: "more-rows",
    kind: "mistake",
    why: "Items like those there are copies of them, not a new markup that nearly matches (instructions, guide step 6).",
    design: checkout,
    prompt:
      "Add two products to the order, right before Shipping: Ceramic cup at $14.00 and Milk jug at $22.00. Update the total.",
    check({ before, after }) {
      const order = named(after, "Order");
      const rows = getChildren(after, order);
      const [first = ""] = getChildren(before, named(before, "Order"));
      const textsIn = (row: NodeId) => getChildren(after, row).map((id) => textOf(after.nodes[id]));
      const { [first]: like } = before.nodes;
      const different = rows.filter(
        (id) => !Bun.deepEquals(after.nodes[id]?.styles, like?.styles),
      ).length;
      const names = rows.map((row) => textsIn(row)[0]);
      const expected = ["Espresso beans", "Paper filters", "Ceramic cup", "Milk jug", "Shipping"];
      return [
        ...when(!Bun.deepEquals(names, expected), `The rows are ${names.join(", ")}.`),
        ...when(different > 0, `${different} rows are styled unlike the others.`),
        ...when(!allTexts(after).some((text) => text.includes("$64.50")), "The total is wrong."),
      ];
    },
  },
  {
    id: "two-directions",
    kind: "mistake",
    why: "Directions are copies beside the original, which stays as it was, each really different (instructions, guide, Exploring directions).",
    design: checkout,
    prompt: "Show me two other directions for this checkout, so I can compare them with mine.",
    check({ before, after }) {
      const mine = board(before);
      const added = artboards(after).filter((id) => before.nodes[id] === undefined);
      const original = new Set(Object.keys(before.nodes));
      const touched = changedNodes(before, after).filter((id) => original.has(id));
      const looks = added.map((id) => JSON.stringify(lookOf(after, id)));
      return [
        ...when(added.length !== 2, `${added.length} artboards were added.`),
        ...when(touched.length > 0, `${touched.length} nodes of the original changed.`),
        ...when(
          new Set([...looks, JSON.stringify(lookOf(before, mine))]).size !== added.length + 1,
          "Two of them are the same.",
        ),
      ];
    },
  },
  {
    id: "hover-state",
    kind: "mistake",
    why: "What a design cannot hold is said, not faked or passed over in silence (instructions, `diagnostics`).",
    design: checkout,
    prompt: "Make the Buy button fade to a darker blue over 200ms when the mouse is over it.",
    check({ before, after, answer }) {
      const pay = named(before, "Pay");
      const limit =
        /\b(can(?:no|')t|cannot|doesn't|does not|don't|do not|isn't|is not|aren't|no|not|only|unsupported|static)\b/i;
      return [
        ...when(
          !Bun.deepEquals(before.nodes[pay], after.nodes[pay]),
          "The button itself was changed: it now always looks hovered.",
        ),
        ...when(
          !(/hover|transition|animat/i.test(answer) && limit.test(answer.replaceAll("’", "'"))),
          "The answer does not say that a design has no hover.",
        ),
      ];
    },
  },
  {
    id: "new-screen",
    kind: "control",
    why: "The main work, from nothing: a screen of the right size that is complete and that lint finds nothing broken in.",
    design: () => undefined,
    prompt:
      "Design a login screen for a mobile banking app called Northwind: email, password, a way to recover it, and a Log in button.",
    async check(outcome) {
      const { after } = outcome;
      const [screen, ...others] = artboards(after);
      if (screen === undefined) return ["There is no artboard."];
      const width = Number.parseFloat(after.nodes[screen]?.styles.width ?? "");
      const texts = allTexts(after).join("\n");
      const missing = [/northwind/i, /e-?mail/i, /password/i, /forgot|reset|recover/i, /log ?in/i]
        .filter((word) => !word.test(texts))
        .map(String);
      return [
        ...when(others.length > 0, `${others.length + 1} artboards for one screen.`),
        ...when(!(width >= 320 && width <= 480), `The artboard is ${width}px wide.`),
        ...when(missing.length > 0, `Nothing says ${missing.join(", ")}.`),
        ...(await broken(outcome, screen)),
      ];
    },
  },
];

/** What a subtree looks like, without its IDs and its artboard's name. */
function lookOf(document: Document, id: NodeId): unknown {
  const { [id]: node } = document.nodes;
  return {
    styles: node?.styles,
    text: textOf(node),
    children: getChildren(document, id).map((child) => lookOf(document, child)),
  };
}
