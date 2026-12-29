// The padding and the radius as the panel ships them (`QuadControl`), on generated styles: which fields
// show, what each says, and what an edit of each changes in the document. What is expected is written here
// by hand, never asked of `properties-model.ts`, and the last test proves that a wrong edit is caught.

import { describe, expect, test } from "bun:test";
import type { Document, Styles } from "@opendesign/core";
import { chance, CSS_EXAMPLES, pick, type Rng, seededRandom } from "@opendesign/core/testing";
import { signal } from "@preact/signals";
import { h, render } from "preact";
import type { PanelHost } from "../src/panel-host.ts";
import { Properties } from "../src/properties.tsx";
import { page, panelHost, settle } from "./helpers.ts";

type Fields = Readonly<Record<string, readonly string[]>>;
type Quad = {
  /** The button that opens the four. */
  toggle: string;
  /** Each field by its name, and the properties it stands for. */
  simple: Fields;
  four: Fields;
};
const QUADS: readonly Quad[] = [
  {
    toggle: "Padding: each side",
    simple: {
      "Padding horizontal": ["padding-left", "padding-right"],
      "Padding vertical": ["padding-top", "padding-bottom"],
    },
    four: {
      "Padding top": ["padding-top"],
      "Padding right": ["padding-right"],
      "Padding bottom": ["padding-bottom"],
      "Padding left": ["padding-left"],
    },
  },
  {
    toggle: "Radius: each corner",
    simple: {
      Radius: [
        "border-top-left-radius",
        "border-top-right-radius",
        "border-bottom-right-radius",
        "border-bottom-left-radius",
      ],
    },
    four: {
      "Radius top left": ["border-top-left-radius"],
      "Radius top right": ["border-top-right-radius"],
      "Radius bottom right": ["border-bottom-right-radius"],
      "Radius bottom left": ["border-bottom-left-radius"],
    },
  },
];
const TOKENS: Readonly<Record<string, string>> = { "--space": "8px", "--wide": "24px" };
/** How far a scrub goes: a pixel each. */
const SCRUB_PX = 6;

/** A value the four take, or none. */
function someValue(rng: Rng, property: string): string | undefined {
  if (chance(rng, 0.2)) return undefined;
  if (chance(rng, 0.35)) return `var(${pick(rng, Object.keys(TOKENS))})`;
  if (chance(rng, 0.5)) return `${1 + Math.floor(rng() * 40)}px`;
  return pick(rng, CSS_EXAMPLES[property]!.accepted)![1];
}

/** Values for the four of `quad`: often one for each field of the simple mode, else four apart. */
function someStyles(rng: Rng, { simple, four }: Quad): Styles {
  const styles: Styles = {};
  for (const properties of Object.values(chance(rng, 0.65) ? simple : four)) {
    const value = someValue(rng, properties[0]!);
    if (value !== undefined) for (const property of properties) styles[property] = value;
  }
  return styles;
}

type Shown =
  | { kind: "unset" | "mixed" }
  | { kind: "value"; value: string }
  | { kind: "token"; name: string };

/** What a field that stands for `properties` must show, `nodes` being selected. */
function expectedOf(nodes: readonly Styles[], properties: readonly string[]): Shown {
  const values = new Set(nodes.map((styles) => styles[properties[0]!]));
  const [value] = values;
  if (values.size > 1) return { kind: "mixed" };
  if (value === undefined) return { kind: "unset" };
  const name = /^var\((--\w+)\)$/.exec(value)?.[1];
  return name === undefined ? { kind: "value", value } : { kind: "token", name };
}

async function press(button: Element | null): Promise<void> {
  if (button === null) throw new Error("nothing to press");
  (button as HTMLElement).click();
  await settle();
}

/** The panel of `selected`, and what a person does in it. */
function mount(host: PanelHost) {
  const { window, container } = page();
  render(h(Properties, { host, folded: signal<ReadonlySet<string>>(new Set()) }), container);
  const find = (selector: string, within: Element = container) =>
    within.querySelector<HTMLElement>(selector);
  const input = (label: string) => find(`input[aria-label="${label}"]`) as HTMLInputElement | null;
  const chip = (label: string) => find(`.od-token-bound[aria-label^="${label}: --"]`);
  const boxOf = (label: string) => {
    const box = (input(label) ?? chip(label))?.closest(".od-cell, .od-row");
    if (!box) throw new Error(`no field ${label}`);
    return box;
  };
  return {
    toggle: (label: string) => find(`[aria-label="${label}"]`) as HTMLButtonElement | null,
    press,
    has: (label: string) => input(label) !== null || chip(label) !== null,
    shown(label: string): Shown {
      const bound = chip(label);
      if (bound !== null) {
        return { kind: "token", name: find(".od-token-name", bound)!.textContent };
      }
      const { value, placeholder } = input(label)!;
      if (value !== "") return { kind: "value", value };
      return { kind: placeholder === "Mixed" ? "mixed" : "unset" };
    },
    async type(label: string, text: string) {
      const field = input(label)!;
      field.value = text;
      field.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
      const enter = new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true });
      field.dispatchEvent(enter as unknown as Event);
      await settle();
    },
    async bind(label: string, token: string) {
      await press(chip(label) ?? find('[aria-label="Use a token"]', boxOf(label)));
      await press(find(`.od-popup .od-option[data-value="${token}"]`));
    },
    detach: (label: string) => press(find('[aria-label^="Detach "]', boxOf(label))),
    async scrub(label: string) {
      const handle = find(".od-cell-icon, .od-label-box .od-label", boxOf(label))!;
      for (const [kind, clientX] of [
        ["pointerdown", 100],
        ["pointermove", 100 + SCRUB_PX],
        ["pointerup", 100 + SCRUB_PX],
      ] as const) {
        const buttons = kind === "pointerup" ? 0 : 1;
        const init = { bubbles: true, cancelable: true, button: 0, buttons, pointerId: 1, clientX };
        handle.dispatchEvent(new window.PointerEvent(kind, init) as unknown as Event);
      }
      await settle();
    },
    unmount: () => render(null, container),
  };
}

/** An edit a person may make of a field that shows `shown`, and the value it leaves (`null`: none). */
type Edit = {
  kind: "type" | "clear" | "bind" | "detach" | "scrub";
  value: string | null;
};
function someEdit(rng: Rng, shown: Shown, property: string): Edit {
  const bind: Edit = { kind: "bind", value: `var(${pick(rng, Object.keys(TOKENS))})` };
  if (shown.kind === "token") {
    return chance(rng, 0.5) ? bind : { kind: "detach", value: TOKENS[shown.name]! };
  }
  // Neither a value it has already, nor one a scrub could leave.
  const typed: Edit = { kind: "type", value: chance(rng, 0.5) ? "77px" : "7.5%" };
  const edits: Edit[] = [typed, bind];
  if (shown.kind === "value") {
    edits.push({ kind: "clear", value: null });
    const pixels = /^(\d+)px$/.exec(shown.value)?.[1];
    if (pixels !== undefined) {
      edits.push({ kind: "scrub", value: `${Number(pixels) + SCRUB_PX}px` });
    }
  }
  if (!CSS_EXAMPLES[property]) throw new Error(`${property} is no property.`);
  return pick(rng, edits)!;
}

/** What a broken control would do of the command it runs. */
type Sabotage = (input: SetStyles) => SetStyles;
type SetStyles = {
  nodeIds: string[];
  declarations: { property: string; value: string | null }[];
};

/**
 * Edits generated quads through the panel, `count` times, and throws at the first field, value or
 * document that is not the one expected. Gives how often each thing worth covering came up.
 */
async function exercise(seed: number, count: number, sabotage?: Sabotage) {
  const rng = seededRandom(seed);
  const seen: Record<string, number> = {};
  const saw = (what: string) => void (seen[what] = (seen[what] ?? 0) + 1);
  /* oxlint-disable no-await-in-loop -- one panel at a time, each edit rendered */
  for (let i = 0; i < count; i++) {
    const quad = pick(rng, QUADS)!;
    const p = panelHost();
    const { pageId } = p.execute("createPage", { name: "Page" });
    const board = p.execute("createArtboard", { pageId, name: "A", width: 300, height: 200 });
    for (const [name, value] of Object.entries(TOKENS)) {
      p.execute("setToken", { name, type: "dimension", value });
    }
    // The last is never selected: nothing of it may change.
    const ids = ["F", "G", "H"].map((name) => {
      const at = { parent: board.nodeId, type: "Frame", tag: "div", name };
      const nodeId = p.execute("createNode", at).nodeId!;
      const own = QUADS.map((one) => someStyles(rng, one));
      const styles: Styles = Object.assign({ width: "120px", opacity: "0.5" }, ...own);
      const declarations = Object.entries(styles).map(([property, value]) => ({ property, value }));
      p.execute("setStyles", { nodeIds: [nodeId], declarations });
      return nodeId;
    });
    const selected = ids.slice(0, chance(rng, 0.5) ? 1 : 2);
    saw(`${selected.length} selected`);
    p.host.select(selected);
    const broken = (run: PanelHost["run"]): PanelHost["run"] =>
      sabotage === undefined
        ? run
        : (name, input) => run(name, name === "setStyles" ? sabotage(input as SetStyles) : input);
    const { gesture } = p.host;
    const m = mount({
      ...p.host,
      run: broken(p.host.run),
      gesture: { ...gesture, run: broken(gesture.run) },
    });
    await settle();

    const stylesNow = () => selected.map((id) => p.doc.nodes[id]!.styles);
    let opened = false;
    /** Every field that must show does, and says what the nodes have; no other does. */
    const check = (): Fields => {
      const styles = stylesNow();
      const differ = Object.values(quad.simple).some((properties) =>
        styles.some((own) => properties.some((one) => own[one] !== own[properties[0]!])),
      );
      const [fields, hidden] =
        opened || differ ? [quad.four, quad.simple] : [quad.simple, quad.four];
      const button = m.toggle(quad.toggle);
      expect([button?.getAttribute("aria-pressed"), button?.disabled]).toEqual([
        String(opened || differ),
        differ,
      ]);
      expect(Object.keys(hidden).filter(m.has)).toEqual([]);
      for (const [label, properties] of Object.entries(fields)) {
        const expected = expectedOf(styles, properties);
        expect([label, m.has(label) && m.shown(label)]).toEqual([label, expected]);
        saw(expected.kind);
      }
      saw(differ ? "sides that differ" : opened ? "opened" : "simple");
      return fields;
    };

    if (!m.toggle(quad.toggle)!.disabled && chance(rng, 0.4)) {
      await m.press(m.toggle(quad.toggle));
      opened = true;
    }
    const [label, properties] = pick(rng, Object.entries(check()))!;
    const edit = someEdit(rng, m.shown(label), properties[0]!);
    const before = structuredClone(p.doc) as Document;
    const after = structuredClone(p.doc) as Document;
    for (const id of selected) {
      for (const property of properties) {
        if (edit.value === null) delete after.nodes[id]!.styles[property];
        else after.nodes[id]!.styles[property] = edit.value;
      }
    }
    if (edit.kind === "type") await m.type(label, edit.value!);
    else if (edit.kind === "clear") await m.type(label, "");
    else if (edit.kind === "bind") await m.bind(label, edit.value!.slice(4, -1));
    else await m[edit.kind](label);
    saw(edit.kind);
    expect(p.doc).toEqual(after);
    check();
    // One step of the history, whatever the number of nodes and sides.
    if (JSON.stringify(after) !== JSON.stringify(before)) {
      const undone = p.session.undo();
      if (undone.ok) p.host.store.applyPatches(undone.patches);
      await settle();
      expect(p.doc).toEqual(before);
      check();
    }
    m.unmount();
  }
  /* oxlint-enable no-await-in-loop */
  return seen;
}

describe("the padding and the radius of the panel", () => {
  test("200 generated selections: each field shows what it stands for, and writes that alone", async () => {
    const seen = await exercise(44, 200);
    const wanted = ["1 selected", "2 selected", "simple", "opened", "sides that differ"];
    wanted.push("unset", "mixed", "value", "token", "type", "clear", "bind", "detach", "scrub");
    // None of it by chance alone.
    expect(wanted.filter((what) => (seen[what] ?? 0) < 10)).toEqual([]);
  }, 60_000);

  const NEXT: Readonly<Record<string, string>> = Object.fromEntries(
    QUADS.flatMap(({ four }) => {
      const all = Object.values(four).flat();
      return all.map((property, i) => [property, all[(i + 1) % all.length]!]);
    }),
  );
  test.each<[string, Sabotage]>([
    [
      "an edit of the side next to the one shown",
      ({ declarations, ...rest }) => ({
        ...rest,
        declarations: declarations.map(({ property, value }) => ({
          property: NEXT[property] ?? property,
          value,
        })),
      }),
    ],
    [
      "a side left out of the edit",
      ({ declarations, ...rest }) => ({ ...rest, declarations: declarations.slice(0, -1) }),
    ],
    [
      "a side written besides",
      ({ declarations, ...rest }) => ({
        ...rest,
        declarations: [
          ...declarations,
          { property: NEXT[declarations.at(-1)!.property]!, value: "3px" },
        ],
      }),
    ],
    [
      "one node of the selection left out",
      ({ nodeIds, ...rest }) => ({ ...rest, nodeIds: nodeIds.slice(0, 1) }),
    ],
  ])("%s is caught", async (_, sabotage) => {
    expect(await exercise(44, 40, sabotage).then(() => "passed", String)).toContain("toEqual");
  });
});
