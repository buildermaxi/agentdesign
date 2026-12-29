// A section of the properties panel, read whole from styles and written back: what no control does,
// each having its own property. The property test of `properties-model.test.ts` counts on it to run
// every list a control edits through the parser and the serializer it uses.

import {
  type FilterFunction,
  type Gradient,
  serializeFilters,
  serializeShadows,
  serializeTracks,
  serializeTransforms,
  type Shadow,
  type Styles,
  type TransformFunction,
} from "@opendesign/core";
import {
  type ListState,
  readFilterList,
  readGradient,
  readShadowList,
  readTrackList,
  readTransformList,
  SECTION_PROPERTIES,
  type SectionId,
  TRACKS,
  writeGradient,
} from "../src/properties-model.ts";

const FILTERS = ["filter", "backdrop-filter"] as const;
/** The properties edited as a list; the others are one value each. */
const LISTS: ReadonlySet<string> = new Set([
  ...TRACKS,
  ...FILTERS,
  "background-image",
  "box-shadow",
  "transform",
]);

export type SectionState = {
  fields: Readonly<Record<string, string | undefined>>;
  tracks: Readonly<Record<string, ListState<string>>>;
  filters: Readonly<Record<string, ListState<FilterFunction>>>;
  gradient: ListState<Gradient> | null;
  shadows: ListState<Shadow> | null;
  transform: ListState<TransformFunction> | null;
};

/** Reads `section`'s state from `styles`. */
export function readSection(section: SectionId, styles: Readonly<Styles>): SectionState {
  const own = SECTION_PROPERTIES[section];
  const has = (property: string) => own.includes(property);
  return {
    fields: Object.fromEntries(
      own
        .filter((property) => !LISTS.has(property))
        .map((property) => [property, styles[property]]),
    ),
    tracks: Object.fromEntries(
      TRACKS.filter(has).map((property) => [property, readTrackList(styles, property)]),
    ),
    filters: Object.fromEntries(
      FILTERS.filter(has).map((property) => [property, readFilterList(styles, property)]),
    ),
    gradient: has("background-image") ? readGradient(styles) : null,
    shadows: has("box-shadow") ? readShadowList(styles) : null,
    transform: has("transform") ? readTransformList(styles) : null,
  };
}

/** Writes `state` back as the styles of its section: the properties it sets, and only those. */
export function writeSection(state: SectionState): Styles {
  const out: Record<string, string | undefined> = { ...state.fields };
  for (const [property, list] of Object.entries(state.tracks)) {
    out[property] = written(list, serializeTracks);
  }
  for (const [property, list] of Object.entries(state.filters)) {
    out[property] = written(list, serializeFilters);
  }
  out["background-image"] = written(state.gradient, writeGradient);
  out["box-shadow"] = written(state.shadows, serializeShadows);
  out.transform = written(state.transform, serializeTransforms);
  return Object.fromEntries(
    Object.entries(out).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function written<T>(state: ListState<T> | null, serialize: (items: readonly T[]) => string) {
  if (state === null || state.kind === "none") return undefined;
  return state.kind === "raw" ? state.value : serialize(state.items);
}
