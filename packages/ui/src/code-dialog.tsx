/** @jsxImportSource preact */
import {
  type CodeAnswer,
  type CodePart,
  formatCode,
  type GivenCode,
  isAccessText,
  isServerOrigin,
  type Platform,
  type PlacesReport,
  readCode,
  readCodeFor,
  readInvitation,
} from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { ChevronDown, ChevronRight, KeyRound, Link, Server, Shield } from "lucide-preact";
import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { Button, TextInput } from "./controls.tsx";
import { Dialog, DialogField } from "./dialog.tsx";
import { Icon } from "./icon.tsx";
import { hostOf, thisMachine } from "./place-names.ts";
import { whatFor } from "./sign-in.tsx";

/** What came of the code given last. `busy`: it is being used. */
export type CodeTried = { busy: boolean; answer: CodeAnswer | null };

export type CodeDialogProps = {
  /** The server to sign in to again; `null`: one to add, whose address is asked too. */
  origin: string | null;
  tried: ReadonlySignal<CodeTried>;
  places: ReadonlySignal<PlacesReport | null>;
  platform: Platform;
  /** Asks what a code is for; `null`: what was asked last is no longer what is typed. */
  look(given: GivenCode | null): void;
  use(given: GivenCode): void;
  close(): void;
};

const input = (event: Event) => (event.currentTarget as HTMLInputElement).value;

type Problem = { of: CodePart; message: string };

/** The code of a link given whole, and the address without it. */
function parted(typed: string): { address: string; code: string } | null {
  const [, address, given] = /^\s*([^\s#]+)#code=(\S*)\s*$/i.exec(typed) ?? [];
  const code = readCode(given ?? "");
  return address === undefined || code === undefined ? null : { address, code: formatCode(code) };
}

/**
 * Adds a server, or signs in again on one, with a one-time code. It says what the code is for as soon
 * as it is whole, and uses it once the person says so. What is typed is only sent: a code to the
 * address typed beside it, never while that is still being written.
 */
export function CodeDialog(props: CodeDialogProps) {
  const { origin, platform } = props;
  const { busy, answer } = props.tried.value;
  const keeps = props.places.value?.keeps ?? null;
  const machine = thisMachine(platform);
  const [typed, setTyped] = useState({ address: "", code: "", clientId: "", clientSecret: "" });
  /** The same, at once: two fields may be filled together, as by a keeper of passwords. */
  const latest = useRef(typed);
  const [unread, setUnread] = useState<Problem | null>(null);
  const [open, setOpen] = useState(false);
  const refused: Problem | null = answer?.is === "refused" ? answer : null;
  const found = unread ?? refused;
  // With no address to correct, it is said of the code.
  const problem = useMemo(
    () => (found?.of === "address" && origin !== null ? { ...found, of: "code" as const } : found),
    [found, origin],
  );
  const access = open || problem?.of === "access";

  type Typed = typeof typed;
  function read(now: Typed): GivenCode | Problem {
    const more = { clientId: now.clientId.trim(), clientSecret: now.clientSecret.trim() };
    // The main process answers nothing it could not read.
    if (!isAccessText(more.clientId) || !isAccessText(more.clientSecret)) {
      return { of: "access", message: "This is too long to be a service token." };
    }
    if (origin !== null) {
      const code = readCodeFor(origin, now.code);
      return code.ok
        ? { origin, code: code.value, ...more }
        : { of: "code", message: code.message };
    }
    const all = readInvitation(now.address, now.code);
    if (all.ok) {
      return isServerOrigin(all.value.origin)
        ? { origin: all.value.origin, code: all.value.code, ...more }
        : { of: "address", message: "This is not the address of a server: look at its port." };
    }
    // With a code that is one, what is left to be wrong is the address.
    const alone = readInvitation(now.address, "0".repeat(12));
    return alone.ok
      ? { of: "code", message: all.message }
      : { of: "address", message: alone.message };
  }

  function look(now: Typed): void {
    const given = read(now);
    const half = (now.clientId.trim() === "") !== (now.clientSecret.trim() === "");
    props.look("of" in given || half ? null : given);
  }
  function type(change: Partial<Typed>, whole: boolean): void {
    const now = { ...latest.current, ...change };
    latest.current = now;
    setTyped(now);
    setUnread(null);
    if (whole) look(now);
    else props.look(null);
  }
  function typeAddress(text: string): void {
    const link = parted(text);
    type(link ?? { address: text }, link !== null);
  }
  function typeCode(text: string): void {
    const link = origin === null ? parted(text) : null;
    type(link ?? { code: text }, true);
  }

  const card = useRef<HTMLDivElement>(null);
  /** It was sent: the field to correct has the keys once it is refused. */
  const sent = useRef(false);
  useEffect(() => {
    // It stays open while it is corrected.
    if (problem?.of === "access") setOpen(true);
    if (busy || problem === null || !sent.current) return;
    sent.current = false;
    card.current?.querySelector<HTMLElement>(`[data-part="${problem.of}"] input`)?.focus();
  }, [busy, problem]);

  const ready =
    !busy && typed.code.trim() !== "" && (origin !== null || typed.address.trim() !== "");
  const use = () => {
    if (!ready) return;
    sent.current = true;
    const given = read(latest.current);
    if ("of" in given) setUnread(given);
    else props.use(given);
  };
  const why = (part: CodePart) => (problem?.of === part ? problem.message : null);
  const field = { autocomplete: "off", spellcheck: false, disabled: busy };
  const [verb, doing] = origin === null ? ["Add server", "Adding…"] : ["Sign in", "Signing in…"];
  return (
    <Dialog
      title={origin === null ? "Add a server" : `Sign in to ${hostOf(origin)}`}
      icon={Server}
      width={520}
      foot={
        keeps === null
          ? null
          : keeps
            ? `Your access is kept encrypted on ${machine}.`
            : `The next start asks for another code: ${machine} has no safe place to keep your access.`
      }
      buttons={
        <>
          <Button onClick={props.close}>Cancel</Button>
          <Button variant="primary" disabled={!ready} onClick={use}>
            {busy ? doing : verb}
          </Button>
        </>
      }
      close={props.close}
      submit={use}
    >
      <div class="od-dialog-fields" ref={card}>
        {origin !== null ? null : (
          <DialogField
            label="Address"
            part="address"
            hint="Paste the link you were given: it has the code too."
            problem={why("address")}
          >
            <TextInput
              {...field}
              icon={Link}
              aria-invalid={why("address") !== null}
              value={typed.address}
              onInput={(event) => typeAddress(input(event))}
              onChange={() => look(latest.current)}
            />
          </DialogField>
        )}
        <DialogField
          label="Code"
          part="code"
          hint={
            answer?.is === "good"
              ? whatFor(answer.invitation, `Signs ${machine} in`)
              : "The owner of the server gives it. It works once."
          }
          problem={why("code")}
        >
          <TextInput
            {...field}
            icon={KeyRound}
            aria-invalid={why("code") !== null}
            value={typed.code}
            onInput={(event) => typeCode(input(event))}
          />
        </DialogField>
        {origin !== null && !access ? null : (
          <div class="od-dialog-more" data-part="access">
            <button
              type="button"
              class="od-dialog-fold"
              aria-expanded={access}
              onClick={() => setOpen(!access)}
            >
              <Icon of={Shield} />
              <span>Behind Cloudflare Access</span>
              <Icon of={access ? ChevronDown : ChevronRight} />
            </button>
            {!access ? null : (
              <>
                <p>The app cannot open its sign-in page, so it sends a service token instead.</p>
                <DialogField label="Client ID">
                  <TextInput
                    {...field}
                    value={typed.clientId}
                    onInput={(event) => type({ clientId: input(event) }, false)}
                    onChange={() => look(latest.current)}
                  />
                </DialogField>
                <DialogField label="Client secret" problem={why("access")}>
                  <TextInput
                    {...field}
                    type="password"
                    aria-invalid={why("access") !== null}
                    value={typed.clientSecret}
                    onInput={(event) => type({ clientSecret: input(event) }, false)}
                    onChange={() => look(latest.current)}
                  />
                </DialogField>
              </>
            )}
          </div>
        )}
      </div>
    </Dialog>
  );
}
