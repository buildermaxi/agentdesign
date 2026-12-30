import {
  type Account,
  type ChosenImage,
  formatCode,
  IMAGES_PATH,
  INVITATION_PATH,
  type InvitationView,
  isInFront,
  projectPath,
  readAccount,
  readCode,
  readInvitationRefusal,
  readInvitationView,
  readRefusal,
  SESSION_PATH,
  takeInvitationCode,
  type Timers,
} from "@opendesign/core";
import { h } from "preact";
import {
  type BrowserView,
  type BrowserViewOptions,
  fetchPage,
  startBrowserView,
} from "./browser.ts";
import { Button } from "./controls.tsx";
import { createGate, GateMessage, ProjectList, SignIn } from "./sign-in.tsx";

/**
 * The page of a server that others than its machine reach (#270): who opens it signs in, then has
 * the designs of one project (`/projects/<id>`), as `startBrowserView` shows them. The session is a
 * cookie this page never sees. When it ends, it is asked for again over the page, which keeps all
 * the person did.
 */
export type RemotePageOptions = Pick<
  BrowserViewOptions,
  "container" | "editor" | "fonts" | "connect" | "get" | "installed" | "newSuffix" | "now"
> & {
  /** The server's: `https://design.example.com`. */
  origin: string;
  timers?: Timers;
  /** The network of the page by default. */
  ask?: Ask;
  /** Sends an image to the library of the project at `base`: over the network of the page by default. */
  send?: Send;
  /** Opens an address of the server in place of this page: the browser's own by default. */
  go?: (path: string) => void;
  /** Loads this page again: the browser's own by default. */
  reload?: () => void;
};

/**
 * What the server answers to one request about the session, or about a code at `INVITATION_PATH`;
 * `null` when it does not.
 */
export type Ask = (
  method: "GET" | "POST" | "DELETE",
  body?: string,
  path?: typeof INVITATION_PATH,
) => Promise<{ status: number; text: string } | null>;

/** What a project answers to the bytes of an image; `null` when it does not. */
export type Send = (
  base: string,
  bytes: Uint8Array<ArrayBuffer>,
) => Promise<{ status: number; text: string } | null>;

/** How often a server that does not answer is asked again. */
export const AGAIN_MS = 5_000;

/** A project's page. */
const PROJECT = /^\/projects\/([0-9a-f]+)\/?$/;

type Answer =
  | { is: "in"; account: Account }
  | { is: "out" }
  /** Another sign-in page is in front of the server, which only a page load shows. */
  | { is: "elsewhere" }
  /** `status`: of an answer that is not to be understood. */
  | { is: "away"; status?: number };

export type RemotePage = {
  /** The designs of the project, once the person is in. */
  readonly view: BrowserView | null;
};

export function startRemotePage(options: RemotePageOptions): RemotePage {
  const { origin, container } = options;
  const dom = container.ownerDocument;
  const view = dom.defaultView!;
  const timers: Timers = options.timers ?? {
    setTimeout: (run, ms) => setTimeout(run, ms),
    clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
  };
  const ask = options.ask ?? askPage(origin);
  const send = inTurn(options.send ?? sendPage);
  const go = options.go ?? ((path) => view.location.assign(path));
  const reload = options.reload ?? (() => view.location.reload());
  const gate = createGate(container);
  const project = PROJECT.exec(view.location.pathname)?.[1] ?? null;
  const place = new URL(origin).host;

  let shown: BrowserView | null = null;
  /** Whose page it is, once someone signed in. */
  let person: string | null = null;
  let asking = false;
  /** Counts the sign-ins: a look at the session from before one says nothing of what is now. */
  let signIns = 0;
  let signingIn = false;
  let askingToken = false;
  /** The designs shown ask nothing of the server until someone signs in. */
  let paused = false;
  let again: unknown = null;
  /** The code of the link that was opened. It is nowhere else: the address loses it at once. */
  let code = takeInvitationCode(view);
  /** What the server says that code is for: `null` until it does. */
  let invitation: InvitationView | null = null;
  /** The code it was asked about: each is, once, as it is shown. */
  let askedAbout: string | null = null;
  /** What makes a code sent again, with no answer the first time, give the same access (`DEVICE_PATH`). */
  const attempts = new Map<string, string>();
  // Before `startBrowserView` listens, which has the name of a design there.
  view.addEventListener("hashchange", (event) => {
    const { hash } = view.location;
    const given = takeInvitationCode(view);
    if (view.location.hash === hash) return;
    event.stopImmediatePropagation();
    code = given;
    [invitation, askedAbout] = [null, null];
    if (askingToken && !signingIn) askToken(null);
  });

  // Signed in meanwhile in another tab, this page is too.
  view.addEventListener("focus", () => {
    if (askingToken) void check();
  });

  async function look(): Promise<Answer> {
    const answer = await ask("GET").catch(() => null);
    if (answer === null) return { is: "away" };
    if (isInFront(answer.status, answer.text)) return { is: "elsewhere" };
    if (answer.status === 401) return { is: "out" };
    const account = answer.status === 200 ? readAccount(parsed(answer.text)) : undefined;
    return account === undefined ? { is: "away", status: answer.status } : { is: "in", account };
  }

  /** Asks who is signed in, and shows what goes with it. `lost`: the page was refused something. */
  async function check(lost = false): Promise<void> {
    if (asking || signingIn) return;
    asking = true;
    const waited = again !== null;
    if (again !== null) timers.clearTimeout(again);
    again = null;
    const since = signIns;
    const answer = await look();
    asking = false;
    if (since !== signIns) return;
    // The form stays, with what is typed and said in it.
    if (askingToken && answer.is !== "in") return;
    // Over the page, only what the person has to do: what is away comes back by itself.
    if (shown !== null && answer.is === "away") {
      if (waited) again = timers.setTimeout(() => void check(), AGAIN_MS);
      return;
    }
    if (shown === null || lost || gate.shown) meet(answer);
  }

  function meet(answer: Answer): void {
    switch (answer.is) {
      case "in":
        return enter(answer.account);
      case "out":
        // Nobody is let in until someone signs in: asking again is no use.
        shown?.pause();
        paused = shown !== null;
        return askToken(person === null ? null : "Your session ended.");
      case "elsewhere":
        askingToken = false;
        gate.show(
          h(GateMessage, {
            title: "Another sign-in page is in front of the server",
            text:
              `Something in front of ${place} asks for a sign-in of its own, before agentdesign's. ` +
              "Pass it in another tab: this page then goes on by itself, with all that is on it.",
            children: h(Button, {
              variant: "primary",
              onClick: () => void view.open(`${origin}/`, "_blank", "noopener"),
              children: "Open it in another tab",
            }),
          }),
        );
        again = timers.setTimeout(() => void check(), AGAIN_MS);
        return;
      case "away":
        gate.show(
          h(GateMessage, {
            title: "The server does not answer",
            text: `${place} is asked again every few seconds.`,
          }),
        );
        again = timers.setTimeout(() => void check(), AGAIN_MS);
    }
  }

  function askToken(message: string | null, busy = false): void {
    dom.title = shown === null ? "Sign in — agentdesign" : dom.title;
    askingToken = true;
    const given = code === null ? null : formatCode(code);
    // Another link is another form: what was typed in the former goes with it.
    gate.show(
      h(SignIn, {
        key: given,
        place,
        message,
        why: person === null ? undefined : "ended",
        busy,
        signIn: (typed) => void signIn(typed),
        code: given,
        invitation,
      }),
    );
    if (code !== null && code !== askedAbout) void askAbout(code, message);
  }

  /** Shows what `asked` is for, which does not use it. With no answer, it may be used all the same. */
  async function askAbout(asked: string, message: string | null): Promise<void> {
    askedAbout = asked;
    // Used meanwhile, what that says is what counts.
    const late = () => code !== asked || !askingToken || signingIn || attempts.has(asked);
    // The server takes no `GET` there, and says so: what is in front of it answers otherwise.
    const first = await ask("GET", undefined, INVITATION_PATH).catch(() => null);
    if (late()) return;
    if (first !== null && isInFront(first.status, first.text)) {
      askedAbout = null;
      return meet({ is: "elsewhere" });
    }
    if (readRefusal(first?.text ?? "") === undefined) return;
    const body = JSON.stringify({ code: asked });
    const answer = await ask("POST", body, INVITATION_PATH).catch(() => null);
    if (late()) return;
    const said = parsed(answer?.text ?? "");
    invitation = (answer?.status === 200 ? readInvitationView(said) : undefined) ?? null;
    askToken(readInvitationRefusal(said)?.message ?? message);
  }

  function attemptOf(typed: string): string {
    const known = attempts.get(typed);
    if (known !== undefined) return known;
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    const made = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    attempts.set(typed, made);
    return made;
  }

  async function signIn(token: string): Promise<void> {
    askToken(null, true);
    signIns++;
    signingIn = true;
    // The form may have waited long: what is typed goes to the server alone, not to what is before it.
    const there = await look();
    if (there.is === "elsewhere" || there.is === "away") {
      signingIn = false;
      return there.is === "elsewhere" ? meet(there) : askToken(whyNot(there.status));
    }
    const typed = readCode(token);
    const body = typed === undefined ? { token } : { code: typed, attempt: attemptOf(typed) };
    const answer = await ask("POST", JSON.stringify(body)).catch(() => null);
    signingIn = false;
    const account = answer?.status === 200 ? readAccount(parsed(answer.text)) : undefined;
    if (account !== undefined) return enter(account);
    if (answer !== null && isInFront(answer.status, answer.text)) {
      return meet({ is: "elsewhere" });
    }
    const refused = readInvitationRefusal(parsed(answer?.text ?? ""));
    askToken(refused?.message ?? whyNot(answer?.status));
  }

  function enter(account: Account): void {
    if (person !== null && account.id !== person) {
      // What is on the page is of someone else. Its own address, with a fragment, loads nothing.
      return reload();
    }
    person = account.id;
    askingToken = false;
    code = null;
    const given = account.projects.find(({ id }) => id === project);
    const back = gate.shown;
    if (shown !== null) {
      // One whose project was taken back keeps what is on the page, which says so.
      gate.hide();
      if (paused || (given !== undefined && (back || shown.refused))) {
        paused = false;
        shown.renew();
      }
      return;
    }
    if (given === undefined) return list(account);
    gate.hide();
    const base = origin + projectPath(given.id);
    shown = startBrowserView({
      ...options,
      base,
      addImage: (bytes) => addImage(base, bytes),
      timers,
      account: {
        name: account.name,
        project: given.name,
        showProjects: () => go("/"),
        signOut: () => void signOut(),
      },
      onRefused() {
        if (!askingToken) void check(true);
      },
    });
  }

  /** Adds an image to the library of the project, where an agent's goes too, with its limits. */
  async function addImage(base: string, bytes: Uint8Array<ArrayBuffer>): Promise<ChosenImage> {
    const answer = await send(base, bytes);
    if (answer?.status === 401 && !askingToken) void check(true);
    return addedImage(answer);
  }

  function list(account: Account): void {
    dom.title = "Projects — agentdesign";
    gate.show(
      h(ProjectList, {
        account,
        message: project === null ? null : "This project is not here, or you have no access to it.",
        href: projectPath,
        signOut: () => void signOut(),
      }),
    );
  }

  async function signOut(): Promise<void> {
    if (shown?.unsent === true && !view.confirm("Some changes were not sent. Sign out?")) return;
    const answer = await ask("DELETE").catch(() => null);
    // Not known to be over, the session is not said to be.
    if (answer?.status === 204 || answer?.status === 401) {
      shown?.abandon();
      return go("/");
    }
    view.alert("The server does not answer: you are still signed in.");
  }

  void check();
  return {
    get view() {
      return shown;
    },
  };
}

const whyNot = (status = 0) => WHY_NOT[status] ?? "The server does not answer. Try again.";
const WHY_NOT: Readonly<Record<number, string>> = {
  401: "This is not valid: it was not copied whole, or it ended. The owner of the server can give you another.",
  403: "This token is an agent's. Sign in with the one you were given for yourself.",
  413: "This is no token: it is too long.",
  429: "Too many requests: wait a moment, then try again.",
};

function parsed(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** `send`, one after the other: a server refuses more than a few images at once from one person. */
export function inTurn(send: Send): Send {
  let last: ReturnType<Send> = Promise.resolve(null);
  return (base, bytes) => (last = last.then(() => send(base, bytes)).catch(() => null));
}

/** What became of an image sent to a project, from its answer; `null` when none came. */
export function addedImage(answer: Awaited<ReturnType<Send>>): ChosenImage {
  const { src, width, height, error } = (parsed(answer?.text ?? "") ?? {}) as AddedAnswer;
  if (
    answer?.status === 201 &&
    typeof src === "string" &&
    typeof width === "number" &&
    typeof height === "number"
  ) {
    return { ok: true, src, width, height };
  }
  const said = typeof error?.message === "string" ? error.message : null;
  const message = said ?? "the server did not take the image. Try again.";
  return { ok: false, reason: "failed", message };
}

type AddedAnswer = {
  src?: unknown;
  width?: unknown;
  height?: unknown;
  error?: { message?: unknown };
};

const sendPage: Send = (base, bytes) =>
  fetchPage(base + IMAGES_PATH, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: bytes,
  });

const askPage =
  (origin: string): Ask =>
  async (method, body, path) => {
    const init = { method, ...(body === undefined ? {} : { body }) };
    return fetchPage(origin + (path ?? SESSION_PATH), init);
  };
