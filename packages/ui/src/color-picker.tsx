/** @jsxImportSource preact */
import {
  type Document,
  formatHex,
  parseColor,
  resolveToken,
  type Rgba,
  type Tokens,
} from "@opendesign/core";
import { type ReadonlySignal, useSignal } from "@preact/signals";
import { useEffect, useMemo, useRef } from "preact/hooks";
import { formatHsl, formatRgb, type Hsva, hsvToRgb, rgbToHsv, sameColor } from "./color.ts";
import { onCancel, releaseFocus } from "./escape.ts";
import { mostUsedColors } from "./properties-model.ts";
import { TextField } from "./text-field.tsx";

/** How many of the document's colors the picker offers. */
export const USED_COLORS = 8;

const BLACK: Hsva = { h: 0, s: 0, v: 0, a: 1 };

export type ColorPickerProps = {
  /** The color shown: a literal value, `null` when there is none (unset, mixed). */
  value: string | null;
  tokens: Readonly<Tokens>;
  /** Read once, when the picker opens, for the document's most used colors. */
  doc: Document;
  /** Changes when the gesture of a drag is taken back by something else: the drag ends. */
  interrupted: ReadonlySignal<number>;
  /** A drag starts: a gesture still open elsewhere ends first. */
  onStart(): void;
  /** A color picked by dragging: applied live within a gesture. */
  onLive(value: string): boolean;
  /** The drag ended: `keep` commits its gesture, otherwise it is cancelled. */
  onEnd(keep: boolean): void;
  /** A color typed or picked in one go: its own history entry. */
  onSet(value: string): boolean;
  onClose(): void;
};

/**
 * An sRGB color picker with alpha: an area (saturation and value) and two sliders (hue, alpha),
 * hexadecimal, `rgb()` and `hsl()` fields, the color tokens and the document's most used colors.
 * A drag in the area or a slider is one gesture, so one history entry; Escape cancels it.
 */
export function ColorPicker(props: ColorPickerProps) {
  const start = props.value === null ? null : parseColor(props.value);
  const hsva = useSignal<Hsva>(start === null ? BLACK : rgbToHsv(start));
  const dragging = useRef<{
    pointerId: number;
    target: "area" | "hue" | "alpha";
    stopListening: () => void;
  } | null>(null);
  const message = useSignal<string | null>(null);
  // A change from elsewhere (an undo, a typed value) shows, unless a drag is under way. A hue the
  // color does not fix (a gray) is kept.
  useEffect(() => {
    if (dragging.current !== null || start === null) return;
    if (!sameColor(hsvToRgb(hsva.peek()), start)) hsva.value = rgbToHsv(start);
  }, [props.value]);
  const used = useMemo(() => mostUsedColors(Object.values(props.doc.nodes), USED_COLORS), []);
  const colorTokens = Object.keys(props.tokens.items)
    .toSorted()
    .filter((name) => props.tokens.items[name]?.type === "color");

  const current = hsvToRgb(hsva.value);
  const opaque = formatRgb({ ...current, a: 1 });

  function pick(target: "area" | "hue" | "alpha", event: PointerEvent, element: HTMLElement): void {
    const box = element.getBoundingClientRect();
    const x =
      box.width === 0 ? 0 : Math.min(1, Math.max(0, (event.clientX - box.left) / box.width));
    const y =
      box.height === 0 ? 0 : Math.min(1, Math.max(0, (event.clientY - box.top) / box.height));
    const next = { ...hsva.peek() };
    if (target === "area") {
      next.s = x;
      next.v = 1 - y;
    } else if (target === "hue") next.h = x * 360;
    else next.a = Math.round(x * 100) / 100;
    hsva.value = next;
    if (!props.onLive(formatHex(hsvToRgb(next)))) end(false);
  }

  function end(keep: boolean): void {
    const drag = dragging.current;
    if (drag === null) return;
    dragging.current = null;
    drag.stopListening();
    props.onEnd(keep);
  }
  // Unmounted mid-drag (the picker closed, the node deselected), the drag ends as it stands, and
  // its listeners go with it.
  const ending = useRef(end);
  ending.current = end;
  useEffect(() => () => ending.current(true), []);

  const surface = (target: "area" | "hue" | "alpha") => ({
    onPointerDown(event: PointerEvent) {
      // One drag at a time: a second pointer starts nothing.
      if (event.button !== 0 || dragging.current !== null) return;
      event.preventDefault();
      const element = event.currentTarget as HTMLElement;
      element.setPointerCapture?.(event.pointerId);
      releaseFocus(element);
      props.onStart();
      dragging.current = {
        pointerId: event.pointerId,
        target,
        stopListening: onCancel(element, props.interrupted, () => end(false)),
      };
      pick(target, event, element);
    },
    onPointerMove(event: PointerEvent) {
      const drag = dragging.current;
      if (drag === null || drag.pointerId !== event.pointerId) return;
      pick(drag.target, event, event.currentTarget as HTMLElement);
    },
    onPointerUp(event: PointerEvent) {
      if (dragging.current?.pointerId === event.pointerId) end(true);
    },
    onPointerCancel(event: PointerEvent) {
      if (dragging.current?.pointerId === event.pointerId) end(false);
    },
  });

  const set = (text: string) => {
    const color = parseColor(text);
    if (color === null) {
      message.value = `\`${text}\` is not a color the picker reads.`;
      return false;
    }
    message.value = null;
    // Refused by the command (a form `core` does not take, a held document), the picker keeps
    // the color it showed: the control shows why.
    if (!props.onSet(text)) return false;
    hsva.value = rgbToHsv(color);
    return true;
  };

  const { h, s, v, a } = hsva.value;
  return (
    <div
      class="od-picker"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.preventDefault();
        event.stopPropagation();
        if (dragging.current !== null) end(false);
        else props.onClose();
      }}
    >
      <div
        class="od-picker-area"
        role="slider"
        aria-label="Saturation and brightness"
        aria-valuetext={formatHex(current)}
        tabIndex={0}
        style={{ backgroundColor: `hsl(${Math.round(h)}deg 100% 50%)` }}
        {...surface("area")}
      >
        <span class="od-picker-thumb" style={{ left: `${s * 100}%`, top: `${(1 - v) * 100}%` }} />
      </div>
      <div
        class="od-picker-slider od-picker-hue"
        role="slider"
        aria-label="Hue"
        aria-valuenow={Math.round(h)}
        aria-valuemin={0}
        aria-valuemax={360}
        tabIndex={0}
        {...surface("hue")}
      >
        <span class="od-picker-thumb" style={{ left: `${(h / 360) * 100}%` }} />
      </div>
      <div
        class="od-picker-slider od-picker-alpha"
        role="slider"
        aria-label="Alpha"
        aria-valuenow={Math.round(a * 100)}
        aria-valuemin={0}
        aria-valuemax={100}
        tabIndex={0}
        style={{ backgroundImage: `linear-gradient(to right, transparent, ${opaque})` }}
        {...surface("alpha")}
      >
        <span class="od-picker-thumb" style={{ left: `${a * 100}%` }} />
      </div>
      <ColorText label="Hex" value={formatHex(current)} onCommit={set} />
      <ColorText label="RGB" value={formatRgb(current)} onCommit={set} />
      <ColorText label="HSL" value={formatHsl(current)} onCommit={set} />
      {message.value === null ? null : (
        <div class="od-field-message" role="status">
          {message.value}
        </div>
      )}
      {colorTokens.length > 0 ? (
        <div class="od-picker-swatches" aria-label="Color tokens">
          {colorTokens.map((name) => (
            <Swatch
              key={name}
              label={name}
              value={tokenValue(props.tokens, name)}
              onPick={() => props.onSet(`var(${name})`)}
            />
          ))}
        </div>
      ) : null}
      {used.length > 0 ? (
        <div class="od-picker-swatches" aria-label="Colors in this document">
          {used.map((value) => (
            <Swatch key={value} label={value} value={value} onPick={() => set(value)} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function Swatch(props: { label: string; value: string; onPick(): void }) {
  const color: Rgba | null = parseColor(props.value);
  return (
    <button
      type="button"
      class="od-swatch"
      title={props.label}
      aria-label={props.label}
      data-empty={color === null ? "" : undefined}
      style={color === null ? undefined : { "--od-swatch": props.value }}
      onClick={props.onPick}
    />
  );
}

/** A color written one way (hex, `rgb()`, `hsl()`): typed, it sets the color. */
function ColorText(props: { label: string; value: string; onCommit(text: string): boolean }) {
  return (
    <label class="od-row od-picker-text">
      <span class="od-label">{props.label}</span>
      <TextField
        label={props.label}
        value={props.value}
        // Emptied, the field sets nothing and refuses nothing: no close waits for it (#236).
        onCommit={(text) => text === "" || props.onCommit(text)}
      />
    </label>
  );
}

/** A token's literal value in the first mode of `tokens`, aliases followed. */
function tokenValue(tokens: Readonly<Tokens>, name: string): string {
  const resolved = resolveToken(tokens, name);
  return resolved.ok ? resolved.value : "";
}
