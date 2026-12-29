import { invalid, isFields, type ParseResult, valid } from "./message-fields.ts";
import { projectPath } from "./sync-protocol.ts";

/**
 * How a person signs in from one more device, on a host that others than its machine reach: the
 * owner gives a code that works once and ends soon, and the device swaps it for an access of its own.
 * What the host and every client share is here; `docs/server.md` ("Signing in a device") has the rules.
 *
 * A code goes in the body of a `POST`, never in an address a server sees: in a link, it is after the
 * `#`. No message here repeats what was typed, which may be a code.
 */

/** `POST {code}`: who and what the code is for (`InvitationView`). It is not used by that. */
export const INVITATION_PATH = "/auth/invitation";
/**
 * `POST {code, attempt}`, for a program: uses the code, and gives `{token, account}`, the token being
 * the device's own. A page does the same at `SESSION_PATH`, and gets a cookie it never sees.
 *
 * `attempt` is 32 random bytes the client makes (32 to 128 letters, digits, `-` and `_`), keeps in
 * memory alone, and sends again as they were when no answer came: the host then gives the same device.
 */
export const DEVICE_PATH = "/auth/device";

/** What a code is for, as a person is shown it before they use it. */
export type InvitationView = {
  /** Who they will be. */
  name: string;
  project: { id: string; name: string; writes: boolean };
  /** When the code ends, ISO 8601. */
  expiresAt: string;
};

/**
 * Why a code gives nothing. `unknown`: none is so, or it ended long ago. `no-access`: the project is
 * gone, or was taken back from the person; the code was not used by that.
 */
const REFUSALS = ["unknown", "used", "expired", "revoked", "no-access"] as const;
export type InvitationRefusal = (typeof REFUSALS)[number];

/** Letters and digits none of which is taken for another. 12 of them are 60 bits. */
export const CODE_LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 12;
const CODE = new RegExp(`^[${CODE_LETTERS}]{${CODE_LENGTH}}$`);
const FRAGMENT = /^#code=(.*)$/s;

/** The code a person typed, spaces, dashes and look-alikes as they come; `undefined` when it is none. */
export function readCode(typed: string): string | undefined {
  const code = typed
    .replaceAll(/[\s-]/g, "")
    .toUpperCase()
    .replaceAll("O", "0")
    .replaceAll(/[IL]/g, "1");
  return CODE.test(code) ? code : undefined;
}

/** `code` as it is shown: `K7QM-2F9X-WT3B`. */
export const formatCode = (code: string) => code.replaceAll(/(.{4})(?=.)/g, "$1-");

/**
 * `text` with no code in it, for a message that repeats what someone gave: what is after `#code=`, and
 * what has the look of a code as it is shown.
 */
export const withoutCodes = (text: string) =>
  text
    .replaceAll(/#code=[^\s`]*/gi, "#code=…")
    .replaceAll(/\b[\da-z]{4}-[\da-z]{4}-[\da-z]{4}\b/gi, (found) =>
      readCode(found) === undefined ? found : "…",
    );

/** The link that has it all, for a browser and for the app. */
export const invitationLink = (origin: string, project: string, code: string) =>
  `${origin}${projectPath(project)}#code=${formatCode(code)}`;

/** Where a code is for, and the code. */
export type GivenInvitation = {
  /** `https://design.example.com`. */
  origin: string;
  /** The project of the link, when it was one: `InvitationView` says it for sure. */
  project: string | null;
  code: string;
};

const NO_CODE = `A code is ${CODE_LENGTH} letters and digits, such as K7QM-2F9X-WT3B.`;
const ADDRESS = /^(https?):\/\/([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::(\d{1,5}))?(?:\/[^\s?#]*)?$/i;
const PROJECT = /\/projects\/([0-9a-f]+)\/?$/;

/**
 * What a person gives an app: the link alone, or the address of the server and the code. In clear,
 * only a server of this machine is one: the code would go to whoever listens.
 */
export function readInvitation(given: string, typed = ""): ParseResult<GivenInvitation> {
  const at = given.indexOf("#");
  const before = (at === -1 ? given : given.slice(0, at)).trim();
  const inLink = at === -1 ? undefined : FRAGMENT.exec(given.slice(at).trim())?.[1];
  const address = before.includes("://") ? before : `https://${before}`;
  const [, scheme = "", name = "", port] = ADDRESS.exec(address) ?? [];
  if (name === "") {
    return invalid("This is not the address of a server, such as https://design.example.com.");
  }
  const [protocol, host] = [scheme.toLowerCase(), name.toLowerCase()];
  if (protocol === "http" && host !== "localhost" && host !== "127.0.0.1") {
    return invalid("This is not an https address: the code would be sent in clear.");
  }
  const code = readCode(typed.trim() === "" ? (inLink ?? "") : typed);
  if (code === undefined) return invalid(NO_CODE);
  const usual = port === undefined || Number(port) === (protocol === "https" ? 443 : 80);
  return valid({
    origin: `${protocol}://${host}${usual ? "" : `:${Number(port)}`}`,
    project: PROJECT.exec(address)?.[1] ?? null,
    code,
  });
}

/**
 * What a person gives where the server is known, `origin`: the code, or the whole link. One of another
 * server is not sent to this one.
 */
export function readCodeFor(origin: string, typed: string): ParseResult<string> {
  if (!/[#/]/.test(typed)) {
    const code = readCode(typed);
    return code === undefined ? invalid(NO_CODE) : valid(code);
  }
  const read = readInvitation(typed);
  if (!read.ok) return read;
  if (read.value.origin === origin) return valid(read.value.code);
  return invalid(
    `This link is for another server: ${read.value.origin.replace(/^https?:\/\//, "")}.`,
  );
}

/**
 * The code in the address of a page, which is taken out of it, and of the browser's history, before
 * anything else is done; `null` when there is none. The page then shows what the code is for, and
 * uses it only once the person says so.
 */
export function takeInvitationCode(page: {
  location: { readonly hash: string; readonly pathname: string; readonly search: string };
  history: {
    readonly state: unknown;
    replaceState(state: unknown, unused: string, url: string): void;
  };
}): string | null {
  const { hash, pathname, search } = page.location;
  const given = FRAGMENT.exec(hash)?.[1];
  if (given === undefined) return null;
  page.history.replaceState(page.history.state, "", pathname + search);
  return readCode(given) ?? null;
}

/** Validates the answer at `INVITATION_PATH`; `undefined` when it is not one. */
export function readInvitationView(value: unknown): InvitationView | undefined {
  if (!isFields(value) || !isFields(value.project)) return undefined;
  const { name, expiresAt } = value;
  const { id, name: called, writes } = value.project;
  if (typeof name !== "string" || typeof expiresAt !== "string") return undefined;
  if (typeof id !== "string" || !/^[0-9a-f]+$/.test(id)) return undefined;
  if (typeof called !== "string" || typeof writes !== "boolean") return undefined;
  return { name, expiresAt, project: { id, name: called, writes } };
}

/** The body of a refusal, when it is of the code itself and says why; `undefined` for any other. */
export function readInvitationRefusal(
  value: unknown,
): { reason: InvitationRefusal; message: string } | undefined {
  const error = isFields(value) ? value.error : undefined;
  if (!isFields(error) || !isFields(error.data) || typeof error.message !== "string") {
    return undefined;
  }
  const { data, message } = error;
  const reason = REFUSALS.find((one) => one === data.reason);
  return reason === undefined ? undefined : { reason, message };
}
