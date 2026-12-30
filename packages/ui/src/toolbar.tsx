/** @jsxImportSource preact */
import { actionById, type Platform, type RendererActionId, shortcutLabel } from "@opendesign/core";
import { type ReadonlySignal, useComputed } from "@preact/signals";
import { AlignStartVertical } from "lucide-preact";
import type { TargetedPointerEvent } from "preact";
import type { ArrangeActionId } from "./arrange.ts";
import { ActionMenu, type MenuAction } from "./action-menu.tsx";
import type { ReviewedDesign } from "./agent-review.tsx";
import { AwayCard } from "./away-card.tsx";
import { Button } from "./controls.tsx";
import type { Arrangeable, CanvasTool } from "./editor.ts";
import { ACTION_ICONS } from "./action-icons.ts";
import { releaseFocus } from "./escape.ts";
import { FloatingBar, FloatingBarLine } from "./floating-bar.tsx";
import type { CanvasMessage } from "./insert.ts";
import { MessageBox } from "./message-box.tsx";

/** What the bars run: Undo and Redo are the main process's. */
type BarActionId = RendererActionId | "undo" | "redo";

export type ToolbarHost = {
  readonly platform: Platform;
  readonly tool: ReadonlySignal<CanvasTool>;
  /** The canvas's zoom, `1` for 100%. */
  readonly zoom: ReadonlySignal<number>;
  /** What the canvas says about the last drop or paste. */
  readonly message: ReadonlySignal<CanvasMessage | null>;
  /** Changes when what may run might have: the bar is drawn again. */
  readonly version: ReadonlySignal<number>;
  /** Whether `id` exists here: what does not is not drawn. */
  has(id: BarActionId): boolean;
  /** Whether `id` may run once the bar has the press: what is typed elsewhere ends with it. */
  available(id: BarActionId): boolean;
  /** Whether the selection can be aligned, and why not. */
  arrangeable(): Arrangeable;
  run(id: BarActionId): void;
  /** Closes the message. */
  dismiss(): void;
  /** The design, for what agents did in it since the person last saw it. */
  readonly design: ReadonlySignal<ReviewedDesign | null>;
  /** Opens the Agents panel; `null` where there is none. */
  readonly openAgents: (() => void) | null;
};

type ToolItem = { id: RendererActionId; tool?: CanvasTool };

/** The tools, in two groups: what moves over the design, and what adds to it. */
const TOOLS: readonly (readonly ToolItem[])[] = [
  [
    { id: "move-tool", tool: "move" },
    { id: "hand-tool", tool: "hand" },
  ],
  [
    { id: "frame-tool", tool: "frame" },
    { id: "text-tool", tool: "text" },
    { id: "place-image" },
    { id: "comment-tool", tool: "comment" },
  ],
];

/** The side of the tools' icons, in pixels. */
const TOOL_ICON_PX = 19;

const ARRANGE: readonly MenuAction<ArrangeActionId>[] = [
  { id: "align-left", icon: ACTION_ICONS["align-left"] },
  { id: "align-center", icon: ACTION_ICONS["align-center"] },
  { id: "align-right", icon: ACTION_ICONS["align-right"] },
  { id: "align-top", icon: ACTION_ICONS["align-top"], starts: true },
  { id: "align-middle", icon: ACTION_ICONS["align-middle"] },
  { id: "align-bottom", icon: ACTION_ICONS["align-bottom"] },
  { id: "distribute-horizontally", icon: ACTION_ICONS["distribute-horizontally"], starts: true },
  { id: "distribute-vertically", icon: ACTION_ICONS["distribute-vertically"] },
];

/** Why the selection cannot be aligned now. */
const ARRANGE_NOTES: Readonly<Record<Arrangeable, string | null>> = {
  ok: null,
  few: "Select two or more artboards or absolutely positioned layers.",
  flow:
    "Some of these layers are placed by their container's layout. Select the container and use " +
    "its alignment, in the properties.",
};

const ZOOMS: readonly MenuAction<RendererActionId>[] = [
  { id: "zoom-in" },
  { id: "zoom-out" },
  { id: "zoom-to-100", starts: true },
  { id: "zoom-to-fit" },
  { id: "zoom-to-selection" },
];

/** What the menu says below its actions: why some cannot run. */
function arrangeNote(host: ToolbarHost): string | null {
  const state = host.arrangeable();
  if (state === "ok" && !host.available("distribute-horizontally")) {
    return "Select three or more to distribute them.";
  }
  return ARRANGE_NOTES[state];
}

/** What an item's tooltip says: its action and its shortcut. */
function titled(id: BarActionId, platform: Platform): string {
  const { title, shortcuts } = actionById(id);
  const shortcut = shortcuts[platform][0];
  const keys = shortcut === undefined ? "" : ` (${shortcutLabel(shortcut, platform)})`;
  // Space is a gesture of its own in the registry: the hand for as long as it is held.
  return id === "hand-tool" ? `${title} (H, or hold Space)` : `${title}${keys}`;
}

/** What every bar of the canvas does with the pointer and the keys. */
const BAR_EVENTS = {
  // A press takes no focus, so the keys stay the canvas's: it only ends what is being typed.
  onPointerDown(event: TargetedPointerEvent<HTMLDivElement>) {
    // A press in an open menu is the menu's.
    if ((event.target as Element).closest(".od-popup") !== null) return;
    releaseFocus(event.currentTarget);
    event.preventDefault();
  },
  onMouseDown: (event: MouseEvent) => event.preventDefault(),
  // On a button the keyboard went to, these two press it: they are not the canvas's.
  onKeyDown(event: KeyboardEvent) {
    if (event.key === "Enter" || event.key === " ") event.stopPropagation();
  },
};

/**
 * The canvas's bars (#171), over its bottom: Undo and Redo, the tools with the alignment of the
 * selection, and the zoom. Every item is an action of the registry, so the menu, the palette and the
 * shortcut list have it too.
 */
export function CanvasBars({ host }: { host: ToolbarHost }) {
  // Read, so that a change of what may run (a selection, a page) draws the bars again.
  void host.version.value;
  const { platform } = host;
  const tool = host.tool.value;
  const button = ({ id, tool: own }: ToolItem) => (
    <Button
      key={id}
      quiet
      icon={ACTION_ICONS[id]}
      iconSize={TOOL_ICON_PX}
      aria-label={actionById(id).title}
      aria-pressed={own === undefined ? undefined : tool === own}
      title={titled(id, platform)}
      disabled={!host.available(id)}
      onClick={() => host.run(id)}
    />
  );
  const groups = TOOLS.map((group) => group.filter(({ id }) => host.has(id)));
  return (
    <div class="od-bars">
      <div class="od-canvas-message-area">
        <AwayCard design={host.design} openPanel={host.openAgents} />
        <CanvasMessageArea host={host} />
      </div>
      <div class="od-bars-side">
        {host.has("undo") ? (
          <FloatingBar label="History" class="od-history" {...BAR_EVENTS}>
            {(["undo", "redo"] as const).map((id) => (
              <Button
                key={id}
                quiet
                icon={ACTION_ICONS[id]}
                iconSize={18}
                aria-label={actionById(id).title}
                title={titled(id, platform)}
                disabled={!host.available(id)}
                onClick={() => host.run(id)}
              />
            ))}
          </FloatingBar>
        ) : null}
      </div>
      <FloatingBar label="Tools" role="toolbar" class="od-toolbar" {...BAR_EVENTS}>
        {groups[0]!.map(button)}
        {groups[1]!.length === 0 ? null : (
          <>
            <FloatingBarLine />
            {groups[1]!.map(button)}
          </>
        )}
        {host.has("align-left") ? (
          <>
            <FloatingBarLine />
            <ActionMenu
              label="Align and distribute"
              icon={AlignStartVertical}
              actions={ARRANGE}
              platform={platform}
              available={host.available}
              run={host.run}
              note={arrangeNote(host)}
            />
          </>
        ) : null}
      </FloatingBar>
      <div class="od-bars-side">
        <FloatingBar label="Zoom" class="od-toolbar-zoom" {...BAR_EVENTS}>
          <ZoomMenu host={host} />
        </FloatingBar>
      </div>
    </div>
  );
}

/** The zoom and its menu, apart: a zoom changes this text and nothing else of the bars. */
function ZoomMenu({ host }: { host: ToolbarHost }) {
  const percent = useComputed(() => Math.round(host.zoom.value * 100));
  return (
    <ActionMenu
      label="Zoom"
      text={`${percent.value}%`}
      actions={ZOOMS}
      platform={host.platform}
      available={host.available}
      run={host.run}
    />
  );
}

/** What the canvas says about the last drop or paste (#171), above the bars, however tall, until it is closed. */
function CanvasMessageArea({ host }: { host: ToolbarHost }) {
  const message = host.message.value;
  return (
    // Always there: a reader hears only of what changes in a region it knows.
    <div class="od-canvas-message" role="status">
      {message === null ? null : (
        <MessageBox title={message.title} lines={message.lines} onClose={host.dismiss} />
      )}
    </div>
  );
}
