import {
  actionById,
  type EditedSpan,
  normalizeText,
  type Platform,
  type RichText,
  type Shortcut,
  type Styles,
  type Tag,
  type TextActionId,
} from "@opendesign/core";
import { keymap } from "prosemirror-keymap";
import { EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import type { Point, Rect } from "./camera.ts";
import {
  collapsedSpaces,
  docMarks,
  documentSpan,
  type LayerMark,
  layerMarks,
  pastedText,
  replacedSpan,
  TEXT_SCHEMA,
  type TextToggle,
  textChange,
  textToDoc,
} from "./text-model.ts";

/**
 * On-canvas text editing: a ProseMirror instance in a transparent layer placed exactly over the
 * text of one `Text` node (#59). The scene keeps drawing the text, from the
 * document; the layer only takes the input and knows where the caret is, which the HUD draws.
 * Undo is not ProseMirror's: every change goes to the document, whose session owns the history.
 */
export type TextEditor = {
  /** The layer: the editable element, a child of the camera container. */
  readonly element: HTMLElement;
  /**
   * What the person typed, as typed: spaces not collapsed yet. The layer gives no room to those
   * the scene does not lay out (`collapsedSpaces`), so its glyphs are where the scene's are.
   */
  text(): string;
  /**
   * The text the layer shows. It is `text()`, except during a composition the editor has not read
   * yet: an input method writes to the layer first.
   */
  shown(): string;
  /**
   * Brings in the document's text when it is no longer what was typed (an agent's `set_text`, an
   * undo): only what differs is replaced, so the caret stays where it was, or moves with its text.
   * Its ranges show again wherever they changed.
   */
  sync(rich: RichText): void;
  /** Holds exactly `rich`'s text: the spaces typed that the document does not hold are dropped. */
  reset(rich: RichText): void;
  /** The selection, as offsets in `text()`: `from` equals `to` for a caret. */
  selected(): { from: number; to: number };
  /**
   * Whether the scene lays out the space the text starts with: it does not at the start of a line
   * (an inline tag's text keeps that space in the document).
   */
  dropLeading(dropped: boolean): void;
  /** Places and styles the layer: the whole `style` attribute. */
  setStyle(style: string): void;
  focus(): void;
  selectAll(): void;
  /** Puts the caret at the character nearest window point `at`, or at the end. */
  caretAt(at: Point): void;
  /**
   * Where the caret is, or the boxes of the selected text, in window coordinates: a caret has no
   * width. Both empty where the layer is not laid out.
   */
  selection(): { caret: Rect | null; ranges: Rect[] };
  destroy(): void;
};

export type TextEditorOptions = {
  /** Where the layer goes: the camera container, so it moves and zooms with the scene. */
  layer: HTMLElement;
  /** The node's tag now: it says which spaces the document keeps (`normalizeText`). */
  tag(): Tag;
  /** Whether the node keeps its whitespace as written (`white-space: pre` or `pre-wrap`) now. */
  preserve(): boolean;
  /** The node's text and ranges. */
  rich: RichText;
  /** A range's styles as the layer shows them: what places glyphs, tokens resolved. */
  rangeCss(styles: Styles): string;
  /** Mod+B, Mod+I or Mod+U: the person toggles a style on the selection. */
  onToggle(toggle: TextToggle): void;
  /**
   * The person changed the text: `text` is what the layer holds, not collapsed, and `edited` the
   * part of the document's text the change replaced (`setText`'s `edited`), when known.
   */
  onInput(text: string, edited: EditedSpan | undefined): void;
  /** The caret or the selection moved, or the text changed. */
  onSelect(): void;
  /** Escape or Mod+Enter: the person leaves the editor. */
  onLeave(): void;
  /** Undo or Redo from the keyboard: the session's, not the editor's. */
  onHistory(kind: "undo" | "redo"): void;
  /** Whose shortcuts the keymap takes from the registry of actions. */
  platform: Platform;
};

/** The class of the layer: the editor's stylesheet hides the browser's own selection on it. */
export const TEXT_LAYER_CLASS = "od-text";

/**
 * The class of the spaces the layer holds and gives no room to (`collapsedSpaces`): the editor's
 * stylesheet lays them out at no size.
 */
export const COLLAPSED_CLASS = "od-text-collapsed";

/** Whether the scene drops the space the text starts with: the state of the plugin below. */
const LEADING_DROPPED = new PluginKey<boolean>("od-leading-dropped");

/** Marks a transaction that brings the document's text in: it is not the person's input. */
const FROM_DOCUMENT = "od-from-document";

/** A key the editor takes and does nothing with. */
const swallow = () => true;

/** The actions the text editor runs on its keys: its own, and the menu's that act on the text. */
type TextKeyId = TextActionId | "undo" | "redo" | "select-all";

/**
 * The layer's keymap: each action's shortcuts on `platform`, from the registry, run its command.
 * Tab would move the focus out of the layer: it does nothing.
 */
export function textKeymap(
  platform: Platform,
  commands: Readonly<Record<TextKeyId, () => boolean>>,
): Record<string, () => boolean> {
  const keys: Record<string, () => boolean> = { Tab: swallow, "Shift-Tab": swallow };
  for (const [id, command] of Object.entries(commands) as [TextKeyId, () => boolean][]) {
    for (const shortcut of actionById(id).shortcuts[platform]) {
      keys[keymapName(shortcut, platform)] = command;
    }
  }
  return keys;
}

/**
 * `shortcut` as ProseMirror's keymap names it: `Shift-Ctrl-z`, `Shift-Meta-z` on a Mac. Never its
 * `Mod-`, which it resolves from `navigator`: the platform is the one the editor was given (#177).
 */
function keymapName(shortcut: Shortcut, platform: Platform): string {
  const key = shortcut.key.length === 1 ? shortcut.key.toLowerCase() : shortcut.key;
  const mod = platform === "mac" ? "Meta-" : "Ctrl-";
  return `${shortcut.alt === true ? "Alt-" : ""}${shortcut.shift === true ? "Shift-" : ""}${
    shortcut.mod === true ? mod : ""
  }${key === "Space" ? " " : key}`;
}

/** Input the browser would apply on its own: the history and formatting are the document's. */
function refusedInput(type: string): boolean {
  return type === "historyUndo" || type === "historyRedo" || type.startsWith("format");
}

/** Input that breaks the line, from a key the keymap did not see (an input method, a phone). */
function lineBreakInput(type: string): boolean {
  return type === "insertParagraph" || type === "insertLineBreak";
}

export function createTextEditor(options: TextEditorOptions): TextEditor {
  const dom = options.layer.ownerDocument;
  const element = dom.createElement("div");
  options.layer.append(element);
  let destroyed = false;

  const leave = () => {
    options.onLeave();
    return true;
  };
  const history = (kind: "undo" | "redo") => () => {
    options.onHistory(kind);
    return true;
  };
  /** A line break is a `\n` in the text, as typed: Enter and Shift+Enter. */
  const lineBreak = () => {
    view.dispatch(view.state.tr.insertText("\n"));
    return true;
  };
  const toggle = (kind: TextToggle) => () => {
    options.onToggle(kind);
    return true;
  };

  /**
   * The layer shows what the scene shows while it holds what was typed: the spaces the scene does
   * not lay out are decorated to take no room. They stay in the text, or a word typed before a
   * space would join the next one.
   */
  const collapsed = new Plugin<boolean>({
    key: LEADING_DROPPED,
    state: {
      init: () => false,
      apply(transaction, dropped) {
        const meta: unknown = transaction.getMeta(LEADING_DROPPED);
        return typeof meta === "boolean" ? meta : dropped;
      },
    },
    props: {
      decorations(state) {
        const ranges = collapsedSpaces(
          state.doc.textContent,
          options.tag(),
          LEADING_DROPPED.getState(state) ?? false,
          options.preserve(),
        );
        return DecorationSet.create(
          state.doc,
          ranges.map(({ from, to }) => Decoration.inline(from, to, { class: COLLAPSED_CLASS })),
        );
      },
    },
  });

  const view: EditorView = new EditorView(
    { mount: element },
    {
      state: EditorState.create({
        doc: textToDoc(
          options.rich.text,
          layerMarks(
            options.rich.text,
            options.tag(),
            options.preserve(),
            options.rich,
            options.rangeCss,
          ),
        ),
        plugins: [
          keymap(
            textKeymap(options.platform, {
              // Enter breaks the line, as in a design tool; Escape or Mod+Enter leaves.
              "line-break": lineBreak,
              "leave-text": leave,
              bold: toggle("bold"),
              italic: toggle("italic"),
              underline: toggle("underline"),
              // The menu's actions, in the text: the session's history, the text's Select All.
              undo: history("undo"),
              redo: history("redo"),
              "select-all": () => {
                selectAll();
                return true;
              },
            }),
          ),
          collapsed,
        ],
      }),
      attributes: { class: TEXT_LAYER_CLASS, spellcheck: "false" },
      dispatchTransaction(transaction) {
        if (destroyed) return;
        const state = view.state.apply(transaction);
        view.updateState(state);
        if (transaction.docChanged && transaction.getMeta(FROM_DOCUMENT) !== true) {
          options.onInput(state.doc.textContent, edited(transaction, state.doc.textContent));
        }
        options.onSelect();
      },
      // The camera owns the view: the editor never scrolls anything.
      handleScrollToSelection: () => true,
      handleDOMEvents: {
        // Pasted as plain text, line breaks kept, whatever the clipboard holds.
        paste(target, event) {
          event.preventDefault();
          const text = pastedText(
            event.clipboardData?.getData("text/plain") ?? "",
            options.preserve(),
          );
          if (text !== "") target.dispatch(target.state.tr.insertText(text));
          return true;
        },
        drop(_target, event) {
          event.preventDefault();
          return true;
        },
        dragstart(_target, event) {
          event.preventDefault();
          return true;
        },
        beforeinput(_target, event) {
          if (lineBreakInput(event.inputType)) {
            event.preventDefault();
            return lineBreak();
          }
          if (!refusedInput(event.inputType)) return false;
          event.preventDefault();
          return true;
        },
      },
    },
  );

  function selectAll(): void {
    const { doc, tr } = view.state;
    view.dispatch(tr.setSelection(TextSelection.create(doc, 0, doc.content.size)));
  }

  /**
   * Where the caret is at `position`, in window coordinates. Beside a space that takes no room,
   * the browser gives a place and no height: the height is the nearest laid out character's.
   */
  function caretBox(position: number): Rect {
    const at = view.coordsAtPos(position);
    let line = at;
    const size = view.state.doc.content.size;
    for (let distance = 0; line.bottom - line.top < 1 && distance <= size; distance++) {
      const before = position - distance;
      const after = position + distance;
      if (before >= 1) line = view.coordsAtPos(before, -1);
      if (line.bottom - line.top < 1 && after < size) line = view.coordsAtPos(after, 1);
    }
    if (line.bottom - line.top < 1) line = at;
    return { x: at.left, y: line.top, width: 0, height: line.bottom - line.top };
  }

  /**
   * The part of the document's text that `transaction` replaced: where the person's change was
   * made, which the text it leaves does not always say (#241). The typed text before it gives the
   * document's text once collapsed: `sync` keeps them so.
   */
  function edited(transaction: Transaction, after: string): EditedSpan | undefined {
    const before = transaction.before.textContent;
    const span = replacedSpan(transaction.mapping.maps, before.length, after.length);
    if (span === null) return undefined;
    return documentSpan(before, options.tag(), options.preserve(), span.from, span.to);
  }

  function reset(rich: RichText): void {
    const transaction = replacing(view.state.tr, view.state.doc.textContent, rich.text);
    if (transaction !== null) view.dispatch(transaction.setMeta(FROM_DOCUMENT, true));
    showRanges(rich);
  }

  /** Marks the typed text with `rich`'s ranges where what it shows differs: nothing else moves. */
  function showRanges(rich: RichText): void {
    const typed = view.state.doc.textContent;
    const wanted = layerMarks(typed, options.tag(), options.preserve(), rich, options.rangeCss);
    if (sameMarks(wanted, docMarks(view.state.doc))) return;
    const { tr } = view.state;
    const type = TEXT_SCHEMA.marks.range!;
    tr.removeMark(0, view.state.doc.content.size, type);
    for (const { from, to, css } of wanted) tr.addMark(from, to, type.create({ css }));
    view.dispatch(tr.setMeta(FROM_DOCUMENT, true));
  }

  return {
    element,
    text: () => view.state.doc.textContent,
    shown: () => element.textContent ?? "",
    sync(rich) {
      // What was typed already gives this text once collapsed: a trailing space stays typed.
      const typed = view.state.doc.textContent;
      if (normalizeText(typed, options.tag(), options.preserve()) !== rich.text) reset(rich);
      else showRanges(rich);
    },
    reset,
    selected() {
      const { from, to } = view.state.selection;
      return { from, to };
    },
    dropLeading(dropped) {
      if (LEADING_DROPPED.getState(view.state) === dropped) return;
      view.dispatch(view.state.tr.setMeta(LEADING_DROPPED, dropped));
    },
    setStyle(style) {
      if (element.getAttribute("style") !== style) element.setAttribute("style", style);
    },
    focus: () => view.focus(),
    selectAll,
    caretAt(at) {
      const { doc, tr } = view.state;
      let position = doc.content.size;
      try {
        position = view.posAtCoords({ left: at.x, top: at.y })?.pos ?? position;
      } catch {
        // Not laid out (a test's DOM): the caret goes to the end.
      }
      view.dispatch(tr.setSelection(TextSelection.create(doc, position)));
    },
    selection() {
      const { from, to, head, empty } = view.state.selection;
      try {
        if (empty) return { caret: caretBox(head), ranges: [] };
        const start = view.domAtPos(from);
        const end = view.domAtPos(to);
        const range = dom.createRange();
        range.setStart(start.node, start.offset);
        range.setEnd(end.node, end.offset);
        return {
          caret: null,
          ranges: Array.from(range.getClientRects(), (rect) => ({
            x: rect.left,
            y: rect.top,
            width: rect.width,
            height: rect.height,
          })),
        };
      } catch {
        // Not laid out (a test's DOM): nothing to draw.
        return { caret: null, ranges: [] };
      }
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      view.destroy();
      element.remove();
    },
  };
}

function sameMarks(a: readonly LayerMark[], b: readonly LayerMark[]): boolean {
  return (
    a.length === b.length &&
    a.every((mark, i) => {
      const other = b[i] as LayerMark;
      return mark.from === other.from && mark.to === other.to && mark.css === other.css;
    })
  );
}

/**
 * `transaction` turning the text `before` into `after`, or `null` when they are the same: only
 * what differs is replaced, so the caret and the selection map through it.
 */
function replacing(transaction: Transaction, before: string, after: string): Transaction | null {
  const change = textChange(before, after);
  if (change === null) return null;
  // Not `insertText`, which collapses a selected range: the selection is only mapped.
  if (change.insert === "") return transaction.delete(change.from, change.to);
  return transaction.replaceWith(change.from, change.to, TEXT_SCHEMA.text(change.insert));
}

/**
 * Where the layer goes, in scene coordinates. A block's is its border box. An inline box has no
 * box of its own: `indent` is then where its first line starts within `box`, the lines of the
 * block that holds it, from the top of its first line.
 */
export type TextPlacement = { box: Rect; indent: number | null };

/** The computed styles that decide where each glyph goes, whatever sets them. */
const TEXT_PROPERTIES = [
  "font-family",
  "font-size",
  "font-weight",
  "font-style",
  "font-stretch",
  "font-kerning",
  "font-optical-sizing",
  "font-feature-settings",
  "font-variation-settings",
  "font-variant-caps",
  "font-variant-ligatures",
  "font-variant-numeric",
  "font-variant-east-asian",
  "font-synthesis",
  "line-height",
  "letter-spacing",
  "word-spacing",
  "text-transform",
  "text-wrap-mode",
  "text-wrap-style",
  "word-break",
  "overflow-wrap",
  "line-break",
  "hyphens",
  "tab-size",
  "direction",
  "text-rendering",
  "-webkit-font-smoothing",
] as const;

/** Those of a box of its own: where its content box is, and how it places its text in it. */
const BOX_PROPERTIES = [
  "padding-top",
  "padding-right",
  "padding-bottom",
  "padding-left",
  "border-top-width",
  "border-right-width",
  "border-bottom-width",
  "border-left-width",
  "text-align",
  "text-align-last",
  "text-indent",
  "flex-direction",
  "flex-wrap",
  "justify-content",
  "align-items",
  "align-content",
  "justify-items",
  "grid-template-columns",
  "grid-template-rows",
  "grid-auto-flow",
  "grid-auto-columns",
  "grid-auto-rows",
] as const;

/**
 * The layer's whole style: at `placement`, with the text styles `computed` gives the node's
 * element, and nothing that paints. Nothing is inherited from the editor (`all: initial`), as in
 * the scene; spaces are kept as typed (`white-space-collapse: preserve`), so the browser neither
 * drops one being typed nor writes a no-break space in its place.
 */
export function textLayerStyle(
  computed: { getPropertyValue(property: string): string },
  placement: TextPlacement,
): string {
  const { box, indent } = placement;
  const out = [
    "all: initial",
    "position: absolute",
    `left: ${px(box.x)}`,
    `top: ${px(box.y)}`,
    `width: ${px(box.width)}`,
    `height: ${px(box.height)}`,
    "margin: 0",
    "overflow: visible",
    "color: transparent",
    "caret-color: transparent",
    "background: transparent",
    "outline: none",
    "cursor: text",
    "user-select: text",
    "pointer-events: auto",
  ];
  const copy = (property: string) => {
    const value = computed.getPropertyValue(property);
    if (value !== "") out.push(`${property}: ${value}`);
  };
  for (const property of TEXT_PROPERTIES) copy(property);
  out.push("white-space-collapse: preserve");
  if (indent === null) {
    out.push(`display: ${layerDisplay(computed.getPropertyValue("display"))}`);
    for (const property of BOX_PROPERTIES) copy(property);
    // The layer's size is the node's border box, whatever its `box-sizing`.
    out.push("box-sizing: border-box", "border-style: solid", "border-color: transparent");
  } else {
    // An inline box: its lines are laid out again from where its first one starts.
    out.push("display: block", `text-indent: ${px(indent)}`, "text-align: left");
  }
  return out.join("; ");
}

/** A Text that is a flex or grid container places its text as one: the layer is one too. */
function layerDisplay(display: string): string {
  if (display.includes("flex")) return "flex";
  if (display.includes("grid")) return "grid";
  return "block";
}

/**
 * A length of the scene as CSS: on Chrome's layout grid of 1/64 px, which a box measured through
 * the camera's zoom misses by a rounding error. A width a hair short would wrap the last word.
 */
function px(length: number): string {
  const snapped = Math.round(length * 64) / 64;
  return `${snapped === 0 ? 0 : snapped}px`;
}
