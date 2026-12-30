import type { Account, CodeAnswer } from "@opendesign/core";
import type { createInvitationClient } from "@opendesign/server";
import { expect, test } from "bun:test";
import { createInvitations } from "../src/invitations.ts";
import { fakeCredentials } from "./fake-credentials.ts";

type Client = ReturnType<typeof createInvitationClient>;
type Accepted = Awaited<ReturnType<Client["accept"]>>;

const HOME = "https://design.example.com";
const CODE = "4HN80VC5RJ2D";
const ann: Account = {
  id: "a1",
  name: "Ann",
  expiresAt: "2027-03-28T12:00:00.000Z",
  projects: [{ id: "5a0b", name: "Shop", writes: true }],
};
const invitation = {
  name: "Ann",
  project: ann.projects[0]!,
  expiresAt: "2026-12-29T12:05:00.000Z",
};
const good: Accepted = { ok: true, token: "od_new", account: ann };
type Reason = Extract<Accepted, { ok: false }>["reason"];
const not = (reason: Reason): Accepted => ({ ok: false, reason, message: `It said ${reason}.` });
const GIVEN = { origin: HOME, code: CODE };

function harness(tokens: Record<string, string> = {}) {
  const fake = fakeCredentials(tokens);
  const h = Object.assign(fake, {
    /** The clients made: each is another device for the server. */
    made: [] as string[],
    listed: new Set<string>(),
    full: null as string | null,
    entered: [] as string[],
    accept: async (): Promise<Accepted> => good,
  });
  const all = createInvitations({
    credentials: fake.credentials,
    client({ origin, code }) {
      h.made.push(`${origin} ${code}`);
      return {
        look: async () => ({ ok: true, invitation }),
        accept: () => h.accept(),
      };
    },
    isListed: (origin) => h.listed.has(origin),
    full: () => h.full,
    onEntered: (origin, account) => void h.entered.push(`${account.name} on ${origin}`),
  });
  return Object.assign(h, { all });
}

test("a code is looked at, then used once: what it gives is kept", async () => {
  const h = harness();
  expect(await h.all.look(GIVEN)).toEqual({ is: "good", invitation });
  expect([h.tokens, h.entered]).toEqual([{}, []]);
  expect(await h.all.use(GIVEN)).toEqual({ is: "in" });
  expect(h.tokens).toEqual({ [HOME]: "od_new" });
  expect(h.entered).toEqual([`Ann on ${HOME}`]);
  expect(h.made).toHaveLength(1);
});

test("signing in again on a server of the list needs no room for another", async () => {
  const h = harness({ [HOME]: "od_old" });
  h.listed.add(HOME);
  h.full = "Remove one first.";
  expect(await h.all.use(GIVEN)).toEqual({ is: "in" });
  expect(h.tokens).toEqual({ [HOME]: "od_new" });
});

const refused = (of: string, message: string) => ({
  is: "refused",
  of,
  message: expect.stringContaining(message),
});

test("each refusal is of what the person can correct, and nothing is kept of it", async () => {
  const h = harness({ [HOME]: "od_old" });
  const answers: CodeAnswer[] = [];
  for (const reason of ["used", "expired", "nothing", "elsewhere", "other"] as const) {
    h.accept = async () => not(reason);
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    answers.push(await h.all.use(GIVEN));
  }
  answers.push(await h.all.use({ ...GIVEN, origin: "https://[" }));
  h.full = "Remove one first.";
  answers.push(await h.all.use(GIVEN));
  expect(answers as unknown[]).toEqual([
    refused("code", "It said used."),
    refused("code", "It said expired."),
    refused("address", "Try again with the same code"),
    refused("address", "It said elsewhere."),
    refused("address", "It said other."),
    refused("address", "not the address of a server"),
    refused("address", "Remove one first."),
  ]);
  expect([h.tokens, h.entered]).toEqual([{ [HOME]: "od_old" }, []]);
  expect(JSON.stringify(answers)).not.toMatch(/4HN8/);
});

test("a code whose answer was lost is sent again by the same device", async () => {
  const h = harness();
  h.accept = async () => not("nothing");
  await h.all.use(GIVEN);
  h.accept = async () => good;
  expect(await h.all.use(GIVEN)).toEqual({ is: "in" });
  expect(h.made).toHaveLength(1);
  // Used, it is held no longer.
  await h.all.look(GIVEN);
  expect(h.made).toHaveLength(2);
});

test("a server removed while it answers does not come back", async () => {
  const h = harness();
  h.listed.add(HOME);
  h.accept = async () => {
    h.listed.clear();
    return good;
  };
  expect(await h.all.use(GIVEN)).toMatchObject({ is: "refused", of: "address" });
  expect([h.tokens, h.entered]).toEqual([{}, []]);
});
