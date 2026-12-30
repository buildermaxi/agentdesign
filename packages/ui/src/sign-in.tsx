/** @jsxImportSource preact */
import type { AccessLost, Account, InvitationView } from "@opendesign/core";
import { type ComponentChildren, render } from "preact";
import { useEffect, useRef, useState } from "preact/hooks";
import { Button, TextInput } from "./controls.tsx";

/**
 * Asks a person for what they were given on the server of `place`, which only `signIn` gets: it is
 * kept nowhere here. For a page of that server, and for the app.
 */
export function SignIn(props: {
  /** Whose server it is: a host name. */
  place: string;
  /** Why it is asked: the last one was refused, or the access ended. */
  message: string | null;
  /** What became of the access the person had, if they had one, and to which project. */
  why?: AccessLost | undefined;
  project?: string | undefined;
  /** The server is being asked. */
  busy: boolean;
  signIn(token: string): void;
  /**
   * The code of the link that was opened: it is filled in, and used once the person says so. `null`:
   * there is none, and one may be typed.
   */
  code?: string | null;
  /** What that code is for, once it is known. */
  invitation?: InvitationView | null;
  /**
   * This is the app, on `machine`: it takes a code, or the link it is in, and is told of what is typed
   * to say what it is for.
   */
  app?: { machine: string; typed(text: string): void };
  /** Leaves without signing in, where there is somewhere to go. */
  leave?: { label: string; run(): void };
}) {
  const { place, message, busy, code, invitation, app, leave } = props;
  const [token, setToken] = useState(code ?? "");
  const field = useRef<HTMLFormElement>(null);
  useEffect(() => {
    if (!busy) field.current?.querySelector("input")?.focus();
  }, [busy]);
  const ready = token.trim() !== "" && !busy;
  const send = () => {
    if (ready) props.signIn(token.trim());
  };
  return (
    <GateCard
      title={
        props.why === "removed"
          ? `You have no access to ${props.project ?? "this project"} now`
          : props.why === "ended"
            ? `Sign in again to ${place}`
            : `Sign in to ${place}`
      }
    >
      {props.why === undefined ? null : (
        <p class="od-gate-text">
          {props.why === "removed"
            ? `The owner of ${place} can give it back. What you have open then comes back by itself, with what you changed.`
            : "What you have open is kept as you left it, until you are in again."}
        </p>
      )}
      <p class="od-gate-text">
        {invitation
          ? whatFor(
              invitation,
              app ? `Signs ${app.machine} in` : "The code of your link signs this browser in",
            )
          : code
            ? "The code of your link is filled in. It signs in this browser, once."
            : app
              ? props.why === "removed"
                ? "If they gave you a new code, or a link with one, sign in with it here. It works once."
                : "Paste the link or type the code the owner of this server gave you. It works once."
              : "Type the code or paste the token the owner of this server gave you."}
      </p>
      <form
        ref={field}
        class="od-gate-form"
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <TextInput
          // A code is read as it is typed, and works once; a token is not to be seen.
          type={app && !token.trimStart().startsWith("od_") ? "text" : "password"}
          class="od-gate-field"
          aria-label={app ? "Code" : "Code or token"}
          autocomplete={app ? "off" : "current-password"}
          spellcheck={false}
          disabled={busy}
          value={token}
          onInput={(event) => {
            const { value } = event.currentTarget as HTMLInputElement;
            setToken(value);
            app?.typed(value);
          }}
        />
        <Button variant="primary" disabled={!ready} onClick={send}>
          {busy ? "Signing in…" : "Sign in"}
        </Button>
      </form>
      {/* Always there: a reader hears only of what changes in a region it knows. */}
      <p class="od-gate-problem" role="alert">
        {message}
      </p>
      {leave === undefined ? null : (
        <Button quiet onClick={leave.run}>
          {leave.label}
        </Button>
      )}
    </GateCard>
  );
}

/** What a code is for, after `start`, which says what it signs in. */
export function whatFor({ name, project, expiresAt }: InvitationView, start: string): string {
  const until = new Date(expiresAt).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
  return (
    `${start} as ${name}, to ${project.writes ? "edit" : "view"} ` +
    `${project.name}. It works once, until ${until}.`
  );
}

/** The projects a person was given on a server, each a link to its page. */
export function ProjectList(props: {
  account: Account;
  /** Why this and not the project asked. */
  message: string | null;
  href(project: string): string;
  signOut(): void;
}) {
  const { account, message } = props;
  return (
    <GateCard title="Projects">
      {message === null ? null : (
        <p class="od-gate-problem" role="alert">
          {message}
        </p>
      )}
      {account.projects.length === 0 ? (
        <p class="od-gate-text">
          You have no project here yet: the owner of this server gives the access.
        </p>
      ) : (
        <ul class="od-gate-list" aria-label="Projects">
          {account.projects.map(({ id, name, writes }) => (
            <li key={id}>
              <a class="od-gate-link" href={props.href(id)}>
                <span class="od-gate-name">{name}</span>
                {writes ? null : <span class="od-gate-note">View only</span>}
              </a>
            </li>
          ))}
        </ul>
      )}
      <div class="od-gate-foot">
        <span class="od-gate-note">{account.name}</span>
        <Button quiet onClick={props.signOut}>
          Sign out
        </Button>
      </div>
    </GateCard>
  );
}

/** One thing to read in place of the page. */
export function GateMessage(props: { title: string; text: string; children?: ComponentChildren }) {
  return (
    <GateCard title={props.title}>
      <p class="od-gate-text" role="status">
        {props.text}
      </p>
      {props.children}
    </GateCard>
  );
}

function GateCard(props: { title: string; children: ComponentChildren }) {
  return (
    <section class="od-gate-card" aria-label={props.title}>
      <h1 class="od-gate-title">{props.title}</h1>
      {props.children}
    </section>
  );
}

export type Gate = {
  readonly shown: boolean;
  /** Shows `content` in place of the page, which stays as it is behind, out of reach. */
  show(content: ComponentChildren): void;
  hide(): void;
};

/**
 * What stands before what is in `container`: nothing until it is shown. `beside`: what stays in use
 * meanwhile, out of it, with its keys.
 */
export function createGate(container: HTMLElement, beside?: HTMLElement): Gate {
  const dom = container.ownerDocument;
  const root = dom.createElement("div");
  root.className = "od-gate";
  root.tabIndex = -1;
  /** What was made inert, and had the focus. */
  let behind: Element[] = [];
  let focused: Element | null = null;
  // The page behind listens on the window: what is typed here is not for it, nor what is typed
  // with the focus nowhere.
  for (const type of ["keydown", "keyup", "paste", "copy", "cut"] as const) {
    root.addEventListener(type, (event) => event.stopPropagation());
  }
  const keys = (event: KeyboardEvent) => {
    const target = event.target as Node | null;
    if (!root.contains(target) && beside?.contains(target) !== true) {
      event.stopImmediatePropagation();
    }
  };
  return {
    get shown() {
      return root.isConnected;
    },
    show(content) {
      if (!root.isConnected) {
        focused = dom.activeElement;
        behind = [...container.children].filter((element) => !element.hasAttribute("inert"));
        for (const element of behind) element.setAttribute("inert", "");
        container.append(root);
        dom.defaultView?.addEventListener("keydown", keys, true);
        root.focus();
      }
      render(content, root);
    },
    hide() {
      if (!root.isConnected) return;
      // Someone who went elsewhere meanwhile stays there.
      const now = dom.activeElement;
      const isHere = now === null || now === dom.body || root.contains(now);
      render(null, root);
      root.remove();
      dom.defaultView?.removeEventListener("keydown", keys, true);
      for (const element of behind) element.removeAttribute("inert");
      behind = [];
      if (isHere) (focused as HTMLElement | null)?.focus?.();
    },
  };
}
