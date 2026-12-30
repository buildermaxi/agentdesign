import { isLibraryHash } from "./library.ts";
import { exactKeys, isFields, readList } from "./message-fields.ts";
import { readRemotePlace, type RemotePlace } from "./places.ts";
import { MAX_PROJECTS, type ProjectEntry, readProjectEntry } from "./projects.ts";

/** A design of a list, with the last thumbnail of it that was had: it may be of an earlier version. */
export type ListedDesign = ProjectEntry & {
  /** When `thumbnail` was last known to be how the design is, ISO 8601; `null` with none. */
  pictured: string | null;
};

/**
 * What Home shows of a place besides the one it lists (#108): in a search, which looks in all of them, and
 * in place of its list while its server does not answer. Only in the memory of the app: it goes with it,
 * and as soon as the person is no longer let in.
 */
export type PlaceList = {
  /** `null`: this machine. */
  place: RemotePlace | null;
  /**
   * `asking`: it was not said yet. `there`: `designs` is what it has. `away`: it does not answer, and
   * `designs` is what it had. `closed`: it lets the person in no more, or asks who they are. `unasked`: too
   * many designs are listed already.
   */
  state: "asking" | "there" | "away" | "closed" | "unasked";
  /** When it had `designs`, ISO 8601; `null`: it never said. */
  listed: string | null;
  designs: ListedDesign[];
};

const MAX_LISTS = 100_000;
const STATES: ReadonlySet<unknown> = new Set(["asking", "there", "away", "closed", "unasked"]);

export function readPlaceLists(value: unknown): PlaceList[] | undefined {
  return readList(value, MAX_LISTS, (one) => {
    if (!isFields(one)) return undefined;
    if (exactKeys(one, ["place", "state", "listed", "designs"]) !== undefined) return undefined;
    const place = one.place === null ? null : readRemotePlace(one.place);
    const designs = readList(one.designs, MAX_PROJECTS, readListedDesign);
    const { state, listed } = one;
    if (place === undefined || designs === undefined || !STATES.has(state)) return undefined;
    if (!isDateOrNull(listed)) return undefined;
    return { place, state: state as PlaceList["state"], listed, designs };
  });
}

function readListedDesign(value: unknown): ListedDesign | undefined {
  if (!isFields(value)) return undefined;
  const { pictured, ...rest } = value;
  const entry = readProjectEntry(rest);
  return entry !== undefined && isDateOrNull(pictured) ? { ...entry, pictured } : undefined;
}

const isDateOrNull = (value: unknown): value is string | null =>
  value === null || (typeof value === "string" && !Number.isNaN(Date.parse(value)));

/**
 * The address of a thumbnail of a place, for the window's own page alone: Home shows those of several.
 * Any other page has one place, which its origin says, and names none.
 */
export function listedThumbnailPath(place: RemotePlace | null, hash: string): string {
  const of = place === null ? "this" : `${encodeURIComponent(place.origin)}/${place.project}`;
  return `${LISTED}${of}/${hash}`;
}

const LISTED = "/listed/";

/** What `listedThumbnailPath` names; `undefined`: it is another address. */
export function parseListedThumbnail(
  target: string,
): { place: RemotePlace | null; hash: string } | undefined {
  if (!target.startsWith(LISTED)) return undefined;
  const parts = target.slice(LISTED.length).split("/");
  const hash = parts.pop();
  if (!isLibraryHash(hash)) return undefined;
  if (parts.length === 1 && parts[0] === "this") return { place: null, hash };
  const [origin = "", project] = parts;
  if (parts.length !== 2) return undefined;
  try {
    const place = readRemotePlace({ origin: decodeURIComponent(origin), project });
    return place && { place, hash };
  } catch {
    return undefined;
  }
}
