/** @jsxImportSource preact */
import type { AlignmentCell, Place } from "./properties-model.ts";

const PLACES = [0, 1, 2] as const;
const ROWS = ["Top", "Middle", "Bottom"] as const;
const COLUMNS = ["left", "center", "right"] as const;

/** Whether a place of the children covers `index` of the three. */
const covers = (place: Place, index: 0 | 1 | 2) => place === "all" || place === index;

/**
 * Where a container puts its children, as a 3×3 grid of buttons: each sets both axes at once. The
 * ones the children are at are marked: one, or a whole line when they are stretched or spread out
 * along it. `cell` is `null` when the grid cannot say (the values differ, `baseline`).
 */
export function AlignmentGrid(props: {
  label: string;
  cell: AlignmentCell | null;
  onPick(x: 0 | 1 | 2, y: 0 | 1 | 2): void;
}) {
  const { cell } = props;
  return (
    <span class="od-align" role="group" aria-label={props.label}>
      {PLACES.map((y) =>
        PLACES.map((x) => {
          const name = y === 1 && x === 1 ? "Center" : `${ROWS[y]} ${COLUMNS[x]}`;
          return (
            <button
              key={`${x}${y}`}
              type="button"
              class="od-align-cell"
              aria-label={`${props.label}: ${name.toLowerCase()}`}
              aria-pressed={cell?.x === x && cell.y === y}
              data-on={cell !== null && covers(cell.x, x) && covers(cell.y, y) ? "" : undefined}
              title={name}
              onClick={() => props.onPick(x, y)}
            />
          );
        }),
      )}
    </span>
  );
}
