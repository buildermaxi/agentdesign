import type { PlaceConnection } from "@opendesign/core";
import { type ReadonlySignal, signal } from "@preact/signals";
import type { Following } from "./following.ts";
import { timeAt } from "./time-ago.ts";

/**
 * The one thing said of the connection of the design shown (#109), whoever noticed: the view of the design,
 * or in the app, the main process for its server. `action`: what the person can do about it, one at most.
 */
export type LinkNotice = {
  kind: "opening" | "reconnecting" | "catching-up" | "paused" | "unusable";
  title: string;
  detail: string | null;
  action: "retry" | "resume" | null;
  /** The server is being asked now. */
  trying: boolean;
  /** More is known of the server, where there is a screen for it. */
  hasDetails: boolean;
};

/**
 * What to say of the design `name`, `null` when there is nothing: all is well, the interruption is brief, or
 * something else asks for the person (a sign-in) or says that it is over (`trouble`). `connection`: what the
 * main process knows of the server; `null` where there is none.
 */
export function linkNotice(
  { link, over, shared }: Following,
  name: string,
  connection: PlaceConnection | null,
): LinkNotice | null {
  if (over || link.is === "there") return null;
  if (connection?.is === "asks" || connection?.is === "failed") return null;
  const host = connection?.server ?? null;
  const server = host ?? "the server";
  // The server answers all the rest: what is known of it would only say that it is connected.
  const isOfDesign = host !== null && connection?.is === "there";
  const hasDetails = host !== null && !isOfDesign;
  const isShown = shared.document !== null;
  const detail = !isShown
    ? `${name} opens once it answers.`
    : shared.editable
      ? "Go on: what you change here is sent once it is back."
      : `${name} shows as it was on ${timeAt(link.since)}.`;
  if (link.is === "catching-up") {
    if (!link.lasts) return null;
    const stuck =
      shared.client.status.state === "connecting" && shared.client.status.stuck === "text";
    return {
      kind: isShown ? "catching-up" : "opening",
      title: isShown ? "Catching up…" : `Opening ${name}…`,
      detail: stuck ? "The server answers, but does not give the design yet." : null,
      action: null,
      trying: true,
      hasDetails: false,
    };
  }
  if (connection?.is === "paused") {
    return {
      kind: "paused",
      title: `Reconnecting to ${server} is paused`,
      detail: !isShown
        ? `${name} opens once you resume.`
        : shared.editable
          ? "Go on: what you change here is sent once you resume."
          : detail,
      action: "resume",
      trying: false,
      hasDetails,
    };
  }
  const away = connection?.away ?? null;
  const { status } = shared.client;
  const stuck = status.state === "connecting" ? status.stuck : undefined;
  const trying = away === null ? stuck === undefined : connection?.trying === true;
  // Known for sure, it needs no time to be worth a word: somebody has to do something.
  if (away !== null && away.outage !== true) {
    const title =
      away.step === "edge"
        ? `Another sign-in page is in front of ${server}`
        : `${host ?? "The server"} cannot be used now`;
    return { kind: "unusable", title, detail: away.message, action: "retry", trying, hasDetails };
  }
  if (!link.lasts) return null;
  // Nothing failed yet: it is slow, and no outage.
  if (!isShown && stuck === undefined && away === null) {
    return {
      kind: "opening",
      title: `Opening ${name}…`,
      detail: null,
      action: null,
      trying: true,
      hasDetails: false,
    };
  }
  return {
    kind: "reconnecting",
    title: isOfDesign
      ? "Reconnecting this design…"
      : host === null
        ? "Reconnecting…"
        : `Reconnecting to ${host}…`,
    detail: stuck === "text" ? "The server answers, but does not give the design yet." : detail,
    action: "retry",
    trying,
    hasDetails,
  };
}

/** The notice as the page shows it, and what of it is read aloud: once for each thing said, not at each try. */
export type ShownLinkNotice = {
  readonly notice: ReadonlySignal<LinkNotice | null>;
  readonly said: ReadonlySignal<string>;
  /**
   * `design`: names the one the notice is of. Another one shown is no news of the first. `isBack`: with no
   * notice, its link is there. Otherwise something else says what became of it.
   */
  show(design: string | null, notice: LinkNotice | null, isBack: boolean): void;
};

export function createShownLinkNotice(): ShownLinkNotice {
  const notice = signal<LinkNotice | null>(null);
  const said = signal("");
  let of: string | null = null;
  return {
    notice,
    said,
    show(design, next, isBack) {
      const before = of === design ? notice.peek() : null;
      if (of !== design) said.value = "";
      of = design;
      if (JSON.stringify(notice.peek()) !== JSON.stringify(next)) notice.value = next;
      if (next === null) {
        if (before === null || before.kind === "opening" || !isBack) {
          // What was said of its return stays: it is not said twice.
          if (before !== null || !isBack) said.value = "";
        } else said.value = "Connected again: the design is up to date.";
      } else if (next.kind !== before?.kind && next.kind !== "catching-up") {
        said.value = [next.title, next.detail].filter((text) => text !== null).join(". ");
      }
    },
  };
}
