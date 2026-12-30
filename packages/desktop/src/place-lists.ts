import {
  type Account,
  type ListedDesign,
  type PlaceList,
  type ProjectEntry,
  type ProjectsReport,
  readProjectsReport,
  type RemotePlace,
  thumbnailPath,
} from "@opendesign/core";
import { type HostClient, incompatibility, type RemoteClient } from "@opendesign/server";
import type { KeptServer } from "./places-store.ts";
import type { Place } from "./places.ts";

/**
 * The most kept, of every place together: past it, what was used the longest ago goes. A thumbnail is some
 * 50 KB, so these are about a thousand.
 */
export const MAX_THUMBNAIL_BYTES = 64 * 1024 * 1024;
const MAX_ONE_THUMBNAIL_BYTES = 2 * 1024 * 1024;
export const MAX_LISTED_DESIGNS = 20_000;
/** A list younger than that is not asked again. */
const FRESH_MS = 30_000;
/** Between two tries at a place that did not answer. */
const AGAIN_MS = 5000;
/** How many projects of one server are asked at once. */
const AT_ONCE = 4;

export type PlaceListsOptions = {
  servers(): readonly KeptServer[];
  token(origin: string): () => string | null;
  /** A place the window has now, `null` being this machine: it has a link, which is the one to ask. */
  placeAt(at: RemotePlace | null): Pick<Place, "state" | "requests" | "link"> | undefined;
  /** The person has a server asked no more: a search does not ask it either. */
  isPaused(origin: string): boolean;
  /** For the others: one asked now and then, with no socket. */
  connect(
    at: RemotePlace,
    token: () => string | null,
  ): Pick<RemoteClient, "identity" | "account" | "list" | "get">;
  /** A server let nobody in, or not there: it is looked at again, which says what follows. */
  onRefused(origin: string): void;
  onChange(): void;
  now?(): number;
  maxDesigns?: number;
  maxBytes?: number;
};

/**
 * What each place last listed, with the thumbnails that were seen, for Home (#108): what a search looks in,
 * and what shows while a server is away. It is in the memory of this process alone, and never on the disk:
 * these are the designs of other people's servers. What is kept of a project goes as soon as the person is
 * known not to be let in, and is given to nobody else: an answer still on its way then is not kept either.
 */
export type PlaceLists = {
  /** Asks every place what it has, for as long as someone searches. */
  search(on: boolean): void;
  /** What Home needs of it now. */
  report(): PlaceList[];
  /** A place the window has said what it has. */
  heard(at: RemotePlace | null, report: ProjectsReport): void;
  /** Something changed that may let a place answer that did not. */
  again(): void;
  /** Of a design that its place listed, for Home. `null`: there is none now. */
  thumbnail(at: RemotePlace | null, hash: string): Promise<Picture | null>;
  /** Who is signed in on a server, and what they have there: what is kept of anything else goes. */
  signedIn(origin: string, account: Account): void;
  /** The person is not let in there, or in one project of it. */
  forget(origin: string, project?: string): void;
};
export type Picture = { type: string; bytes: Uint8Array };

type Listed = {
  at: RemotePlace | null;
  state: PlaceList["state"];
  /** When it had `report`. */
  listed: number | null;
  asked: number;
  report: ProjectsReport | null;
  /** The last thumbnail had of each design, by its path. */
  pictures: Map<string, { hash: string; seen: number }>;
  client: ReturnType<PlaceListsOptions["connect"]> | null;
  /** The look at what answers there, before pictures alone are asked of it. */
  looked: Promise<boolean> | null;
};

const keyOf = (at: RemotePlace | null) => (at === null ? "" : `${at.origin} ${at.project}`);

export function createPlaceLists(options: PlaceListsOptions): PlaceLists {
  const { placeAt, onChange, now = Date.now } = options;
  const { maxDesigns = MAX_LISTED_DESIGNS, maxBytes = MAX_THUMBNAIL_BYTES } = options;
  /** One of these is another once it was forgotten: what was asked for the former is not kept in it. */
  const all = new Map<string, Listed>();
  /** By place and hash, the one used the longest ago first. */
  const bytes = new Map<string, Picture>();
  let held = 0;
  let searching = false;
  /** Whose each server's are, and until when they are let in. */
  const people = new Map<string, { id: string; until: number }>();

  function of(at: RemotePlace | null): Listed {
    const key = keyOf(at);
    const there = all.get(key);
    if (there !== undefined) return there;
    const made: Listed = {
      at,
      state: "asking",
      listed: null,
      asked: Number.NEGATIVE_INFINITY,
      report: null,
      pictures: new Map(),
      client: null,
      looked: null,
    };
    all.set(key, made);
    return made;
  }
  const isKept = (one: Listed) => all.get(keyOf(one.at)) === one;
  /** Its server does not answer, or is not to be asked. */
  function isAway({ at }: Listed): boolean {
    const is = placeAt(at)?.state.is;
    if (is !== undefined) return is === "away" || is === "paused";
    return at !== null && options.isPaused(at.origin);
  }

  // --- What is kept -------------------------------------------------------------------------------

  const pictureKey = (one: Listed, hash: string) => `${keyOf(one.at)} ${hash}`;
  function dropPicture(key: string): void {
    held -= bytes.get(key)?.bytes.byteLength ?? 0;
    bytes.delete(key);
  }

  function keep(one: Listed, report: ProjectsReport): void {
    const listed = now();
    Object.assign(one, { state: "there", listed, report });
    const former = one.pictures;
    one.pictures = new Map();
    for (const { path, thumbnail } of report.projects) {
      const had = former.get(path);
      if (thumbnail !== null && bytes.has(pictureKey(one, thumbnail))) {
        one.pictures.set(path, { hash: thumbnail, seen: listed });
      } else if (had !== undefined) one.pictures.set(path, had);
    }
    const used = new Set([...one.pictures.values()].map(({ hash }) => hash));
    for (const { hash } of former.values()) {
      if (!used.has(hash)) dropPicture(pictureKey(one, hash));
    }
    makeRoom(one);
  }

  /** The lists used the longest ago go, when there are too many designs in them. */
  function makeRoom(last: Listed): void {
    const count = (one: Listed) => one.report?.projects.length ?? 0;
    let total = [...all.values()].reduce((sum, one) => sum + count(one), 0);
    if (total <= maxDesigns) return;
    // The search is not over: the ones it has already go on being looked in.
    const others = [...all.values()]
      .filter((one) => one !== last && !searching && count(one) > 0)
      .toSorted((a, b) => (a.listed ?? 0) - (b.listed ?? 0));
    const isHere = placeAt(last.at) !== undefined;
    for (const one of [...others, ...(isHere ? [] : [last])]) {
      if (total <= maxDesigns) return;
      total -= count(one);
      empty(one);
      one.state = "unasked";
    }
  }

  function empty(one: Listed): void {
    for (const { hash } of one.pictures.values()) dropPicture(pictureKey(one, hash));
    Object.assign(one, { report: null, listed: null, pictures: new Map() });
  }

  function keepPicture(one: Listed, hash: string, picture: Picture): void {
    const { byteLength } = picture.bytes;
    const its = one.report?.projects.filter(({ thumbnail }) => thumbnail === hash) ?? [];
    if (its.length === 0 || byteLength > Math.min(MAX_ONE_THUMBNAIL_BYTES, maxBytes)) return;
    const key = pictureKey(one, hash);
    dropPicture(key);
    bytes.set(key, picture);
    held += byteLength;
    for (const { path } of its) {
      const had = one.pictures.get(path);
      one.pictures.set(path, { hash, seen: one.listed ?? now() });
      const isShared = [...one.pictures.values()].some((other) => other.hash === had?.hash);
      if (had !== undefined && !isShared) dropPicture(pictureKey(one, had.hash));
    }
    for (const oldest of bytes.keys()) {
      if (held <= maxBytes) break;
      dropPicture(oldest);
    }
  }

  function forgetOne(one: Listed): void {
    empty(one);
    all.delete(keyOf(one.at));
  }

  /** The person is not let in there: nothing of it stays, and it is not asked at once again. */
  function close(one: Listed): void {
    forgetOne(one);
    Object.assign(of(one.at), { state: "closed", asked: now() });
  }

  // --- Asking -------------------------------------------------------------------------------------

  /** For the pictures of a place the window left since it was listed. `null`: it cannot be asked. */
  async function clientOf(one: Listed): Promise<Pick<HostClient, "get"> | null> {
    if (one.client !== null || one.at === null) return one.client;
    const client = options.connect(one.at, options.token(one.at.origin));
    one.looked ??= client.identity().then(({ ok }) => {
      if (ok) one.client ??= client;
      return ok;
    });
    const isThere = await one.looked.finally(() => (one.looked = null));
    return isThere ? one.client : null;
  }

  /** Asks one place. False: its server does not answer, for any of its projects. */
  async function ask(one: Listed): Promise<boolean> {
    const { at } = one;
    one.asked = now();
    const place = placeAt(at);
    const fail = (): void => {
      if (isKept(one)) one.state = "away";
    };
    try {
      if (place !== undefined && (place.state.is === "there" || at === null)) {
        const report = await place.requests.files();
        if (!isKept(one)) return true;
        if (report === null) fail();
        else keep(one, report);
        return true;
      }
      if (at === null) return true;
      if (isAway(one)) {
        fail();
        return true;
      }
      const client = (one.client ??= options.connect(at, options.token(at.origin)));
      const there = await client.identity();
      if (!isKept(one)) return true;
      if (!there.ok) {
        fail();
        if (there.reason === "signed-out" || there.reason === "no-access") close(one);
        if (there.reason !== "nothing") options.onRefused(at.origin);
        return there.reason === "no-access";
      }
      if (incompatibility(there.identity) !== undefined) {
        fail();
        return true;
      }
      // Whose what follows is: nothing is kept that could be another person's later.
      if (!people.has(at.origin)) {
        const account = await client.account();
        if (account === null) {
          close(one);
          options.onRefused(at.origin);
          return false;
        }
        signedIn(at.origin, account);
        if (!isKept(one)) return true;
      }
      const report = readProjectsReport(await client.list("files"));
      if (!isKept(one)) return true;
      if (report === undefined) fail();
      else keep(one, report);
    } catch {
      fail();
    }
    return true;
  }

  /** Asks those of `ones`, all of one server, a few at a time. */
  async function askAll(ones: readonly Listed[]): Promise<void> {
    const left = [...ones];
    let answers = true;
    async function work(): Promise<void> {
      for (let one = left.shift(); one !== undefined; one = left.shift()) {
        if (!searching) return;
        if (!isKept(one)) continue;
        // One that does not answer is not waited for again for each of its projects.
        // oxlint-disable-next-line no-await-in-loop -- a few at a time
        if (answers) answers = (await ask(one)) && answers;
        else Object.assign(one, { state: "away", asked: now() });
        onChange();
      }
    }
    await Promise.all(Array.from({ length: AT_ONCE }, work));
  }

  function targets(): (RemotePlace | null)[] {
    return [
      null,
      ...options
        .servers()
        .filter(({ origin }) => options.token(origin)() !== null)
        .flatMap(({ origin, projects }) => projects.map(({ id }) => ({ origin, project: id }))),
    ];
  }

  function askOlder(isDue: (one: Listed) => boolean): void {
    const due = new Map<string, Listed[]>();
    for (const at of targets()) {
      const place = placeAt(at);
      // It is behind the question of its server.
      if (place?.state.is === "asks") continue;
      const one = of(at);
      if (isAway(one)) one.state = "away";
      else if (isDue(one)) {
        // What it said before still shows while it is asked again.
        if (one.report === null) one.state = "asking";
        else if (one.state === "closed") one.state = "there";
        one.asked = now();
        const origin = at?.origin ?? "";
        due.set(origin, [...(due.get(origin) ?? []), one]);
      }
    }
    for (const ones of due.values()) void askAll(ones);
  }

  /** What `at` has for a search. */
  function shownOf(at: RemotePlace | null): Listed {
    const one = of(at);
    return placeAt(at)?.state.is === "asks"
      ? { ...one, state: "closed", report: null, listed: null }
      : one;
  }
  /** While its server is away, a design has the last thumbnail that was seen, with its date. */
  function shownDesign(one: Listed, state: PlaceList["state"], design: ProjectEntry): ListedDesign {
    if (state !== "away") return Object.assign({ pictured: null }, design);
    const last = one.pictures.get(design.path);
    const has = last !== undefined && bytes.has(pictureKey(one, last.hash));
    return {
      ...design,
      thumbnail: has ? last.hash : null,
      pictured: has ? new Date(last.seen).toISOString() : null,
    };
  }
  function forget(origin: string, project?: string): void {
    if (project === undefined) people.delete(origin);
    for (const one of all.values()) {
      if (one.at?.origin !== origin) continue;
      if (project === undefined || one.at.project === project) forgetOne(one);
    }
  }
  /** An access that ends during an outage ends here: its server is not there to say so. */
  function endExpired(): void {
    for (const [origin, { until }] of people) if (now() >= until) forget(origin);
  }

  function signedIn(origin: string, account: Account): void {
    const other = people.get(origin)?.id ?? account.id;
    people.set(origin, { id: account.id, until: Date.parse(account.expiresAt) });
    const has = new Set(account.projects.map(({ id }) => id));
    for (const one of all.values()) {
      if (one.at?.origin !== origin) continue;
      if (other !== account.id || !has.has(one.at.project)) forgetOne(one);
    }
  }

  return {
    search(on) {
      if (searching === on) return;
      searching = on;
      if (on) askOlder((one) => one.state !== "there" || now() - (one.listed ?? 0) >= FRESH_MS);
      onChange();
    },
    again() {
      if (!searching) return;
      askOlder(
        ({ state, asked }) =>
          (state === "away" || state === "closed" || asked === Number.NEGATIVE_INFINITY) &&
          now() - asked >= AGAIN_MS,
      );
    },
    heard(at, report) {
      const place = placeAt(at);
      if (place === undefined || (at !== null && place.state.is !== "there")) return;
      keep(of(at), report);
      if (searching) onChange();
    },
    report() {
      endExpired();
      const shown = searching ? targets().map(shownOf) : [...all.values()].filter(isAway);
      return shown.map((one): PlaceList => {
        const state = isAway(one) ? "away" : one.state;
        return {
          place: one.at,
          state,
          listed: one.listed === null ? null : new Date(one.listed).toISOString(),
          designs: (one.report?.projects ?? []).map((design) => shownDesign(one, state, design)),
        };
      });
    },
    async thumbnail(at, hash) {
      endExpired();
      const one = all.get(keyOf(at));
      const place = placeAt(at);
      if (one === undefined || place?.state.is === "asks") return null;
      const key = pictureKey(one, hash);
      const had = bytes.get(key);
      if (had !== undefined) {
        bytes.delete(key);
        bytes.set(key, had);
        return had;
      }
      const isListed = one.report?.projects.some(({ thumbnail }) => thumbnail === hash) === true;
      if (!isListed || one.state !== "there" || isAway(one)) return null;
      try {
        const client = place?.link.now?.client ?? (await clientOf(one));
        const given = await client?.get(thumbnailPath(hash));
        if (given?.status !== 200 || !/^image\/(png|jpeg|webp)\b/.test(given.type)) return null;
        if (!isKept(one)) return null;
        const picture = { type: given.type, bytes: given.bytes };
        // This machine is never away: its own server has them.
        if (at !== null) keepPicture(one, hash, picture);
        return picture;
      } catch {
        return null;
      }
    },
    signedIn,
    forget,
  };
}
