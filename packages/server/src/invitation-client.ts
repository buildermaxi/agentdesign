import {
  type Account,
  DEVICE_PATH,
  INVITATION_PATH,
  type InvitationRefusal,
  type InvitationView,
  readAccount,
  readInvitationRefusal,
  readInvitationView,
} from "@opendesign/core";
import { randomBytes } from "node:crypto";
import { asking, type NotThere, parsed, read, whyRefused } from "./host-client.ts";
import { whyNotServer } from "./remote-client.ts";

/** Why a code gave nothing: the server's own reason, or that it was not reached. */
export type NotInvited = NotThere | { ok: false; reason: InvitationRefusal; message: string };

/** One code, for the server at an address (`readInvitation`), as a program of a person uses it. */
export type InvitationClient = {
  /** What the code is for, to be shown before it is used. */
  look(): Promise<{ ok: true; invitation: InvitationView } | NotInvited>;
  /**
   * Uses the code: `token` is this device's own, and all there is to keep. When the reason is
   * `nothing`, the server may have used it with its answer lost: call this again, on this same
   * object, and it gives the same device. Another object is another device, which the code no longer
   * is for.
   */
  accept(): Promise<{ ok: true; token: string; account: Account } | NotInvited>;
};

const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const TOKEN = /^od_person_[\w-]{43}$/;

/** The code goes to the server alone, never to what is in front of it. Nothing here is written anywhere. */
export function createInvitationClient({
  origin,
  code,
}: {
  origin: string;
  code: string;
}): InvitationClient {
  const ask = asking(origin, { far: { headers: () => ({}) } });
  const attempt = randomBytes(32).toString("base64url");

  async function post<T>(
    path: string,
    body: object,
    readAnswer: (answer: unknown) => T | undefined,
  ): Promise<T | NotInvited> {
    const not = await whyNotServer(origin, ask, path);
    if (not !== null) return not;
    const bytes = Buffer.from(JSON.stringify(body));
    const type = { "content-type": "application/json", "content-length": bytes.byteLength };
    let status: number;
    let text: string;
    try {
      const res = await ask(path, { method: "POST", headers: type }, bytes);
      text = (await read(res, MAX_ANSWER_BYTES)).toString("utf8");
      status = res.statusCode ?? 500;
    } catch {
      return { ok: false, reason: "nothing", message: `${origin} does not answer.` };
    }
    const answer = parsed(text);
    const given = status === 200 ? readAnswer(answer) : undefined;
    if (given !== undefined) return given;
    const refusal = readInvitationRefusal(answer);
    if (refusal !== undefined) return { ok: false, ...refusal };
    const why = whyRefused(origin, status, text, "an agentdesign server for other machines");
    // A server of before the codes says that nothing is there, in its own words.
    if (status !== 404 || why.reason !== "no-access") return why;
    const message = `${origin} is an older agentdesign, which takes no code: update it first.`;
    return { ok: false, reason: "other", message };
  }

  return {
    look: () =>
      post(INVITATION_PATH, { code }, (answer) => {
        const invitation = readInvitationView(answer);
        return invitation && { ok: true as const, invitation };
      }),
    accept: () =>
      post(DEVICE_PATH, { code, attempt }, (answer) => {
        const { token, account } = (answer ?? {}) as { token?: unknown; account?: unknown };
        const signedIn = readAccount(account);
        if (signedIn === undefined || typeof token !== "string" || !TOKEN.test(token)) return;
        return { ok: true as const, token, account: signedIn };
      }),
  };
}
