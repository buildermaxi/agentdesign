/** @jsxImportSource preact */
import { actionById, type Platform, type RendererActionId, shortcutLabel } from "@opendesign/core";
import { type ReadonlySignal, useComputed } from "@preact/signals";
import {
  AlignCenterHorizontal,
  AlignCenterVertical,
  AlignEndHorizontal,
  AlignEndVertical,
  AlignHorizontalSpaceAround,
  AlignStartHorizontal,
  AlignStartVertical,
  AlignVerticalSpaceAround,
  Frame,
  Hand,
  ImagePlus,
  type LucideIcon,
  MessageCircle,
  MousePointer2,
  Type,
} from "lucide-preact";
import type { ArrangeActionId } from "./arrange.ts";
import { ActionMenu, type MenuAction } from "./action-menu.tsx";
import { Button } from "./controls.tsx";
import type { Arrangeable, CanvasTool } from "./editor.ts";
import { releaseFocus } from "./escape.ts";
import { FloatingBar, FloatingBarLine } from "./floating-bar.tsx";
import type { CanvasMessage } from "./insert.ts";
import { MessageBox } from "./message-box.tsx";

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
  has(id: RendererActionId): boolean;
  /** Whether `id` may run once the bar has the press: what is typed elsewhere ends with it. */
  available(id: RendererActionId): boolean;
  /** Whether the selection can be aligned, and why not. */
  arrangeable(): Arrangeable;
  run(id: RendererActionId): void;
  /** Closes the message. */
  dismiss(): void;
};

const TOOLS: readonly { id: RendererActionId; tool: CanvasTool; icon: LucideIcon }[] = [
  { id: "move-tool", tool: "move", icon: MousePointer2 },
  { id: "frame-tool", tool: "frame", icon: Frame },
  { id: "text-tool", tool: "text", icon: Type },
  { id: "comment-tool", tool: "comment", icon: MessageCircle },
  { id: "hand-tool", tool: "hand", icon: Hand },
];

const ARRANGE: readonly MenuAction<ArrangeActionId>[] = [
  { id: "align-left", icon: AlignStartVertical },
  { id: "align-center", icon: AlignCenterVertical },
  { id: "align-right", icon: AlignEndVertical },
  { id: "align-top", icon: AlignStartHorizontal, starts: true },
  { id: "align-middle", icon: AlignCenterHorizontal },
  { id: "align-bottom", icon: AlignEndHorizontal },
  { id: "distribute-horizontally", icon: AlignHorizontalSpaceAround, starts: true },
  { id: "distribute-vertically", icon: AlignVerticalSpaceAround },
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

/**
 * The canvas's toolbar (#171), floating at its bottom center: the tools, Place Image, the alignment
 * of the selection and the zoom. Every item is an action of the registry, so the menu, the palette
 * and the shortcut list have it too.
 */
export function Toolbar({ host }: { host: ToolbarHost }) {
  // Read, so that a change of what may run (a selection, a page) draws the bar again.
  void host.version.value;
  const { platform } = host;
  const tool = host.tool.value;
  const titled = (id: RendererActionId) => {
    const { title, shortcuts } = actionById(id);
    const shortcut = shortcuts[platform][0];
    const keys = shortcut === undefined ? "" : ` (${shortcutLabel(shortcut, platform)})`;
    // Space is a gesture of its own in the registry: the hand for as long as it is held.
    return id === "hand-tool" ? `${title} (H, or hold Space)` : `${title}${keys}`;
  };
  return (
    <FloatingBar
      label="Tools"
      role="toolbar"
      class="od-toolbar"
      // A press takes no focus, so the keys stay the canvas's: it only ends what is being typed.
      onPointerDown={(event) => {
        // A press in an open menu is the menu's.
        if ((event.target as Element).closest(".od-popup") !== null) return;
        releaseFocus(event.currentTarget);
        event.preventDefault();
      }}
      onMouseDown={(event) => event.preventDefault()}
      // On a button the keyboard went to, these two press it: they are not the canvas's.
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      {TOOLS.filter((item) => host.has(item.id)).map((item) => (
        <Button
          key={item.id}
          quiet
          icon={item.icon}
          aria-label={actionById(item.id).title}
          aria-pressed={tool === item.tool}
          title={titled(item.id)}
          disabled={!host.available(item.id)}
          onClick={() => host.run(item.id)}
        />
      ))}
      {host.has("place-image") ? (
        <>
          <FloatingBarLine />
          <Button
            quiet
            icon={ImagePlus}
            aria-label={actionById("place-image").title}
            title={titled("place-image")}
            disabled={!host.available("place-image")}
            onClick={() => host.run("place-image")}
          />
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
      <FloatingBarLine />
      <ZoomMenu host={host} />
    </FloatingBar>
  );
}

/** The zoom and its menu, apart: a zoom changes this text and nothing else of the bar. */
function ZoomMenu({ host }: { host: ToolbarHost }) {
  const percent = useComputed(() => Math.round(host.zoom.value * 100));
  return (
    <span class="od-toolbar-zoom">
      <ActionMenu
        label="Zoom"
        text={`${percent.value}%`}
        actions={ZOOMS}
        platform={host.platform}
        available={host.available}
        run={host.run}
      />
    </span>
  );
}

/** What the canvas says about the last drop or paste (#171), above the toolbar until it is closed. */
export function CanvasMessageArea({ host }: { host: ToolbarHost }) {
  const message = host.message.value;
  return (
    // Always there: a reader hears only of what changes in a region it knows.
    <div class="od-canvas-message-area" role="status">
      {message === null ? null : (
        <MessageBox title={message.title} lines={message.lines} onClose={host.dismiss} />
      )}
    </div>
  );
}
