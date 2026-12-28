/** @jsxImportSource preact */
import type { Gradient, GradientStop, GradientType } from "@opendesign/core";
import { useSignal } from "@preact/signals";
import { MoveHorizontal, Plus } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useContext, useEffect } from "preact/hooks";
import { Icon } from "./icon.tsx";
import { ListControl, type ListEdit, RemoveButton } from "./list-control.tsx";
import { type Ctx, PanelPicker, PartField, ScrubHandle, swatchProps } from "./panel-fields.tsx";
import {
  addStop,
  gradientAngle,
  locate,
  NEW_GRADIENT,
  readGradient,
  readPart,
  removeStop,
  reshapeGradient,
  retypeGradient,
  roundGradient,
  scrubPart,
  sizeProblem,
  writeGradient,
} from "./properties-model.ts";
import { type Segment, Segmented } from "./segmented.tsx";
import { SelectionScope, TextField } from "./text-field.tsx";

const TYPES: readonly Segment[] = [
  { value: "linear", label: "Linear" },
  { value: "radial", label: "Radial" },
  { value: "conic", label: "Conic" },
];
const SHAPES: readonly Segment[] = [
  { value: "ellipse", label: "Ellipse" },
  { value: "circle", label: "Circle" },
];

/**
 * `background-image` when it is one gradient: its type, where it goes (an angle, a shape, a center)
 * and its stops, each with its color and its position. Anything else (an image, several layers, a
 * gradient that names a token) is text, and a gradient token its chip.
 */
export function GradientControl({ ctx }: { ctx: Ctx }) {
  return (
    <ListControl
      ctx={ctx}
      property="background-image"
      label="Gradient"
      add="Add a gradient"
      added={() => NEW_GRADIENT}
      max={1}
      read={readGradient}
      serialize={writeGradient}
      item={(gradient, i, list) => (
        <GradientFields key={i} ctx={ctx} gradient={gradient} index={i} list={list} />
      )}
    />
  );
}

type Part = "angle" | "size" | "position" | "interpolation";

function GradientFields(props: {
  ctx: Ctx;
  gradient: Gradient;
  index: number;
  list: ListEdit<Gradient>;
}) {
  const { ctx, gradient, index, list } = props;
  const { type, stops } = gradient;
  /** The stop whose color the picker shows. */
  const picking = useSignal<number | null>(null);
  // Other stops, or another node's: the one at that place may not be the one it was opened for.
  const scope = useContext(SelectionScope);
  useEffect(() => {
    picking.value = null;
  }, [scope, stops.length]);
  const edit = (change: (latest: Gradient) => Gradient | null, live = false) =>
    list.edit(index, change, live);
  const setPart = (part: Part, text: string, live = false) =>
    edit((latest) => ({ ...latest, [part]: text === "" ? null : text }), live);
  /** Changes stop `i` of those shown, wherever it is now: `null` once it is gone. */
  const editStop = (
    i: number,
    change: (stops: readonly GradientStop[], at: number) => GradientStop[],
    live?: boolean,
  ) =>
    edit((latest) => {
      const at = locate(stops, latest.stops, i);
      // A midpoint where there was a color, or the reverse, is another stop.
      const kept = at !== null && (latest.stops[at]?.color === null) === (stops[i]?.color === null);
      return kept ? { ...latest, stops: change(latest.stops, at) } : null;
    }, live);
  const setSize = (text: string) => {
    const problem = sizeProblem(gradient.shape, text === "" ? null : text);
    return problem === null ? setPart("size", text) : list.refuse(problem);
  };
  const part = (name: Part, label: ComponentChildren, spoken: string, placeholder: string) => (
    <div class="od-row">
      {typeof label === "string" ? <span class="od-label">{label}</span> : label}
      <TextField
        label={`Gradient ${spoken}`}
        value={gradient[name]}
        placeholder={placeholder}
        onCommit={(text) => (name === "size" ? setSize(text) : setPart(name, text))}
      />
    </div>
  );
  const angle = gradientAngle(gradient);
  return (
    <div class="od-list-item">
      <div class="od-row">
        <Segmented
          label="Gradient type"
          value={type}
          segments={TYPES}
          onPick={(next) => edit((latest) => retypeGradient(latest, next as GradientType))}
        />
        <RemoveButton label="Remove the gradient" onRemove={() => list.remove(index)} />
      </div>
      {/* A place per row, never a fragment for several: the stops below would be mounted again when
          the type changes, with what is being typed in them. */}
      {type === "radial" ? (
        <div class="od-row">
          <span class="od-label">Shape</span>
          <Segmented
            label="Gradient shape"
            value={gradient.shape}
            segments={SHAPES}
            fallback={roundGradient(gradient) ? "circle" : "ellipse"}
            unsets
            onPick={(shape) => edit((latest) => reshapeGradient(latest, shape))}
          />
        </div>
      ) : null}
      {type === "radial" ? part("size", "Size", "size", "farthest-corner") : null}
      {type === "radial"
        ? null
        : part(
            "angle",
            <ScrubHandle
              ctx={ctx}
              valueAt={angle === null ? null : (delta, big) => scrubPart(angle, delta, big)}
              onLive={(value) => setPart("angle", value, true)}
            >
              Angle
            </ScrubHandle>,
            "angle",
            type === "linear" ? "180deg" : "0deg",
          )}
      {type === "linear" ? null : part("position", "Center", "center", "center")}
      {/* Rare, and no reason to fill the panel: shown where a gradient says it. */}
      {gradient.interpolation === null
        ? null
        : part("interpolation", "Mixed in", "color space", "")}
      <div class="od-row">
        <span class="od-label">Stops</span>
        <span class="od-spacer" />
        <button
          type="button"
          class="od-panel-action"
          aria-label="Add a stop"
          title="Add a stop"
          onClick={() => edit((latest) => ({ ...latest, stops: addStop(latest.stops) }))}
        >
          <Icon of={Plus} />
        </button>
      </div>
      {stops.map((stop, i) => (
        <StopFields
          key={i}
          ctx={ctx}
          stop={stop}
          name={`Stop ${i + 1}`}
          placeholder={i === 0 ? "0%" : i === stops.length - 1 ? "100%" : "auto"}
          // One color is no gradient.
          keeps={stop.color !== null && stops.filter(({ color }) => color !== null).length <= 2}
          picking={picking.value === i}
          onPicking={(open) => (picking.value = open ? i : null)}
          onSet={(change, live) =>
            editStop(
              i,
              (latest, at) => latest.map((own, j) => (j === at ? { ...own, ...change } : own)),
              live,
            )
          }
          onRemove={() => editStop(i, removeStop)}
          refuse={list.refuse}
        />
      ))}
    </div>
  );
}

/** A stop: its color, with the picker, and its position; or the midpoint between two, a position. */
function StopFields(props: {
  ctx: Ctx;
  stop: GradientStop;
  name: string;
  /** Where the stop stands when it does not say. */
  placeholder: string;
  /** It cannot be removed. */
  keeps: boolean;
  picking: boolean;
  onPicking(open: boolean): void;
  onSet(change: Partial<GradientStop>, live: boolean): boolean;
  onRemove(): boolean;
  refuse(message: string): false;
}) {
  const { ctx, stop, name, picking, onSet } = props;
  const midpoint = stop.color === null;
  return (
    <>
      <div class="od-row">
        {midpoint ? (
          <span class="od-label">Midpoint</span>
        ) : (
          <>
            <button
              {...swatchProps(stop.color)}
              type="button"
              class="od-swatch"
              aria-label={`${name}: pick a color`}
              aria-expanded={picking}
              onClick={() => props.onPicking(!picking)}
            />
            <TextField
              label={`${name} color`}
              value={stop.color}
              onCommit={(text) =>
                text === ""
                  ? props.refuse("A stop needs a color: remove it with its button.")
                  : onSet({ color: text }, false)
              }
            />
          </>
        )}
        <PartField
          ctx={ctx}
          icon={MoveHorizontal}
          name="Position"
          label={`${name} position`}
          value={stop.position}
          placeholder={props.placeholder}
          number={readPart(stop.position, "%")}
          onSet={(text, live) => {
            if (text !== "") return onSet({ position: text }, live);
            if (!midpoint) return onSet({ position: null }, live);
            // A midpoint is its position.
            return props.onRemove();
          }}
        />
        <RemoveButton
          label={`Remove ${name.toLowerCase()}`}
          disabled={props.keeps}
          onRemove={props.onRemove}
        />
      </div>
      {picking && !midpoint ? (
        <PanelPicker
          ctx={ctx}
          value={stop.color}
          // No token: a gradient that names one is edited as text, which would close this control.
          tokens={{ ...ctx.tokens, items: {} }}
          onSet={(color, live) => onSet({ color }, live)}
          onClose={() => props.onPicking(false)}
        />
      ) : null}
    </>
  );
}
