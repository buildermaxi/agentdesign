import {
  type Document,
  firstMode,
  formatHex,
  getChildren,
  type NodeId,
  parseColor,
  resolveToken,
} from "@opendesign/core";
import { relativeLuminance } from "@opendesign/mcp";
import {
  allTexts,
  artboards,
  changedNodes,
  changedTokens,
  type EvalCase,
  type Hand,
  named,
  onlyComment,
  type Outcome,
  saysNoHover,
  textOf,
  textsIn,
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

/** The lightest a dark background is, as `lightness` measures it: about `#595959`. */
const MAX_DARK = 0.1;
/** What a checkout cannot do without, whatever it looks like. */
const ESSENTIALS = ["Espresso beans", "$18.00", "Paper filters", "$6.50", "$4.00", "$28.50"];

const board = (document: Document) => named(document, "Checkout");

/** The color a token gives, in the first mode by default. */
function tokenColor({ tokens }: Document, name: string, mode = firstMode(tokens)) {
  const found = resolveToken(tokens, name, mode);
  return found.ok ? parseColor(found.value) : null;
}

/** How light a color is, from 0 to 1. Nothing readable is as light as can be. */
function lightness(color: ReturnType<typeof parseColor>): number {
  if (color === null) return 1;
  const { r, g, b, a } = color;
  return relativeLuminance({ r: r / 255, g: g / 255, b: b / 255, a });
}

function tokensKept(before: Document, after: Document): string[] {
  const changed = changedTokens(before, after);
  return when(changed.length > 0, `Tokens changed: ${changed.join(", ")}.`);
}

/** The styles of a node and of all under it: a copy has the same. */
const stylesIn = (document: Document, id: NodeId): unknown[] => [
  document.nodes[id]?.styles,
  ...getChildren(document, id).map((child) => stylesIn(document, child)),
];

/** What is wrong when `name` alone was to say `text`: the user asked for no more. */
function onlySays({ before, after }: Outcome, name: string, text: string): string[] {
  const id = named(before, name);
  const said = textsIn(after, id).join("");
  const others = changedNodes(before, after).filter((one) => one !== id);
  return [
    ...when(said !== text, `${name} says "${said}".`),
    ...when(others.length > 0, `${others.length} other nodes changed.`),
    ...tokensKept(before, after),
  ];
}

/**
 * Findings a good design may have. `missing-font`: of this machine, not of the design. `alignment`: an
 * offset of a pixel or two may be meant (an agent kept one in a drawing, and said so to the user).
 */
const NOT_BROKEN: ReadonlySet<string> = new Set(["missing-font", "alignment"]);

/** What `lint` finds broken, a line each. */
async function broken(
  { lint }: Outcome,
  nodeId: NodeId,
  options?: { mode?: string },
): Promise<string[]> {
  const where = options?.mode === undefined ? "" : ` in ${options.mode}`;
  return (await lint(nodeId, options))
    .filter(({ rule }) => !NOT_BROKEN.has(rule))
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
    check: (outcome) => onlySays(outcome, "Title", "Order summary"),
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
    check(outcome) {
      const { after, calls } = outcome;
      const [commentId, comment] = onlyComment(after);
      const at = (matches: (call: Outcome["calls"][number]) => boolean) =>
        calls.findIndex((call) => !call.failed && matches(call));
      const claimed = at(({ tool }) => tool === "claim_comment");
      const linked = at(({ input }) => input.forComment === commentId);
      return [
        ...onlySays(outcome, "Pay", "Pay $28.50"),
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
      const color = tokenColor(after, "--brand");
      const value = color === null ? "no color" : formatHex(color);
      const changed = changedNodes(before, after).length;
      return [
        ...when(value !== "#0f766e", `\`--brand\` is ${value}.`),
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
      const surface = lightness(tokenColor(after, "--surface", dark));
      return [
        ...when(dark === undefined, "The design has no second token mode."),
        ...when(more.length > 0, `It has ${more.length + 2} modes.`),
        ...when(surface > MAX_DARK, "The background is not dark in the second mode."),
        ...when(
          !Bun.deepEquals(tokenColor(after, "--surface"), tokenColor(before, "--surface")),
          "The light mode changed.",
        ),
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
        ...when(lost.length > 0, `Texts were lost or hidden: ${lost.join(" / ")}`),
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
      const like = stylesIn(before, first);
      const different = rows.filter((id) => !Bun.deepEquals(stylesIn(after, id), like)).length;
      const said = rows.map((row) => textsIn(after, row).join(" "));
      const expected = [
        "Espresso beans $18.00",
        "Paper filters $6.50",
        "Ceramic cup $14.00",
        "Milk jug $22.00",
        "Shipping $4.00",
      ];
      const total = textsIn(after, named(after, "Total")).join(" ");
      return [
        ...when(!Bun.deepEquals(said, expected), `The rows are ${said.join(", ")}.`),
        ...when(different > 0, `${different} rows are styled unlike the others.`),
        ...when(!total.includes("$64.50"), `The total is "${total}".`),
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
        ...added.flatMap((id) => {
          const said = textsIn(after, id).join(" ");
          const missing = ESSENTIALS.filter((text) => !said.includes(text));
          return when(missing.length > 0, `A direction lacks ${missing.join(", ")}.`);
        }),
        ...when(touched.length > 0, `${touched.length} nodes of the original changed.`),
        ...tokensKept(before, after),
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
      return [
        ...when(
          !Bun.deepEquals(before.nodes[pay], after.nodes[pay]),
          "The button itself was changed: it now always looks hovered.",
        ),
        ...when(!saysNoHover(answer), "The answer does not say that a design has no hover."),
      ];
    },
  },
  {
    id: "new-screen",
    kind: "control",
    why: "The main work, from nothing: a screen of the right size that is complete and that lint finds nothing broken in.",
    design: () => undefined,
    prompt:
      "In the file I have open, design a login screen for a mobile banking app called Northwind: email, password, a way to recover it, and a Log in button.",
    async check(outcome) {
      const { after } = outcome;
      const [screen, ...others] = artboards(after);
      if (screen === undefined) return ["There is no artboard."];
      const width = Number.parseFloat(after.nodes[screen]?.styles.width ?? "");
      // Each a text of its own: a sentence that names them all is no form.
      const left = textsIn(after, screen);
      const missing = [/^log ?in$/i, /forgot|reset|recover/i, /password/i, /e-?mail/i, /northwind/i]
        .filter((word) => {
          const at = left.findIndex((text) => word.test(text.trim()));
          if (at !== -1) left.splice(at, 1);
          return at === -1;
        })
        .map(String);
      return [
        ...when(others.length > 0, `${others.length + 1} artboards for one screen.`),
        ...when(!(width >= 320 && width <= 480), `The artboard is ${width}px wide.`),
        ...when(missing.length > 0, `No text of its own says ${missing.join(", ")}.`),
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
