import { type Document, getChildren, type NodeId } from "@opendesign/core";
import {
  artboards,
  changedNodes,
  changedTokens,
  type Hand,
  named,
  type Outcome,
  textOf,
  textsIn,
  when,
  wordsIn,
} from "./case.ts";

const BRAND = "#1d4ed8";

const rowHtml = (name: string, price: string) =>
  '<div data-od-name="Row" style="display: flex; justify-content: space-between; padding: 12px 0">' +
  `<span style="font-size: 16px">${name}</span><span style="font-size: 16px">${price}</span></div>`;

/** A checkout: a title, an order with three rows, a total, a button. Lint finds nothing in it. */
export function checkout(hand: Hand): NodeId {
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

/** The checkout with two faults: a pale text and a cut one. */
export function faulty(hand: Hand): void {
  hand.insert(
    checkout(hand),
    '<p data-od-name="Terms" style="margin: 0; font-size: 14px; color: #c4c8cf">By paying you accept the terms of sale.</p>' +
      '<div data-od-name="Notice" style="width: 200px; height: 20px; overflow: hidden; font-size: 16px; line-height: 20px">' +
      "Delivery takes three to five working days in most countries.</div>",
  );
}
export function tokensKept(before: Document, after: Document): string[] {
  const changed = changedTokens(before, after);
  return when(changed.length > 0, `Tokens changed: ${changed.join(", ")}.`);
}

/** What is wrong when `name` alone was to say `text`: the user asked for no more. */
export function onlySays({ before, after }: Outcome, name: string, text: string): string[] {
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
export async function broken(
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
 * What is wrong with two directions of the one artboard `Checkout`: copies with their content (`essentials`),
 * no two alike, and all that was there as it was.
 */
export function directions({ before, after }: Outcome, essentials: readonly string[]): string[] {
  const added = artboards(after).filter((id) => before.nodes[id] === undefined);
  const original = new Set(Object.keys(before.nodes));
  const touched = changedNodes(before, after).filter((id) => original.has(id));
  const looks = added.map((id) => JSON.stringify(lookOf(after, id)));
  const mine = JSON.stringify(lookOf(before, named(before, "Checkout")));
  return [
    ...when(added.length !== 2, `${added.length} artboards were added.`),
    ...added.flatMap((id) => {
      const said = wordsIn(after, id);
      const missing = essentials.filter((text) => !said.includes(text));
      return when(missing.length > 0, `A direction lacks ${missing.join(", ")}.`);
    }),
    ...when(touched.length > 0, `${touched.length} nodes that were there changed.`),
    ...tokensKept(before, after),
    ...when(new Set([...looks, mine]).size !== added.length + 1, "Two of them are the same."),
  ];
}

/** What a subtree looks like, without its IDs and its artboard's name. */
function lookOf(document: Document, id: NodeId): unknown {
  const { [id]: node } = document.nodes;
  return {
    styles: node?.styles,
    text: textOf(node),
    children: getChildren(document, id).map((child) => lookOf(document, child)),
  };
}
