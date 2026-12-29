import {
  CODE_LETTERS,
  formatCode,
  invitationLink,
  readCode,
  readCodeFor,
  readInvitation,
  readInvitationRefusal,
  readInvitationView,
  takeInvitationCode,
  withoutCodes,
} from "@opendesign/core";
import { describe, expect, test } from "bun:test";

const CODE = "4HN80VC5RJ2D";
const SHOWN = "4HN8-0VC5-RJ2D";
const ORIGIN = "https://design.example.com";
const LINK = invitationLink(ORIGIN, "0123abcd", CODE);

test("a code is read as a person types it", () => {
  expect(formatCode(CODE)).toBe(SHOWN);
  for (const typed of [SHOWN, CODE, SHOWN.toLowerCase(), ` 4hn8 0vc5\nrj2d `]) {
    expect(readCode(typed)).toBe(CODE);
  }
  // Those that look like another are that one, and are in no code.
  expect(readCode("oOiI-lL00-1111")).toBe("001111001111");
  expect(CODE_LETTERS).toHaveLength(32);
  expect(CODE_LETTERS).not.toMatch(/[ILOU]/);
  for (const typed of ["", "4HN8", `${SHOWN}X`, "4HN8-0VC5-RJ2U", `od_person_${"A".repeat(43)}`]) {
    expect(readCode(typed)).toBeUndefined();
  }
});

const origin = (given: string) => {
  const read = readInvitation(given, CODE);
  return read.ok ? read.value.origin : read.message;
};
/** What a page at `hash` takes, and what it writes in its history. */
function take(hash: string) {
  const written: unknown[][] = [];
  const code = takeInvitationCode({
    location: { hash, pathname: "/projects/0123abcd", search: "?a=1" },
    history: { state: { kept: 1 }, replaceState: (...args: unknown[]) => void written.push(args) },
  });
  return { code, written };
}
const refusal = (reason: unknown) => ({ error: { message: "No.", data: { reason } } });

describe("what a person gives an app", () => {
  test.each([
    ["a link", LINK, ""],
    ["a link with what a copy adds", ` ${LINK}\n`, ""],
    ["the address and a code", ORIGIN, SHOWN],
    ["the address of a project and a code", `${ORIGIN}/projects/0123abcd/`, SHOWN],
    ["a bare name and a code", "Design.Example.com", SHOWN],
    ["the port https has anyway", `${ORIGIN}:443/`, SHOWN],
  ])("%s", (_, given, typed) => {
    const project = given.includes("/projects/") ? "0123abcd" : null;
    expect(readInvitation(given, typed)).toEqual({
      ok: true,
      value: { origin: ORIGIN, project, code: CODE },
    });
  });

  test("another port is part of the address, and http is for this machine alone", () => {
    expect(origin("https://box.ts.net:8443")).toBe("https://box.ts.net:8443");
    expect(origin("http://127.0.0.1:7431/")).toBe("http://127.0.0.1:7431");
    expect(origin("http://design.example.com")).toContain("in clear");
    expect(origin("http://localhost.evil.example")).toContain("in clear");
  });

  test("what is refused never says the code", () => {
    const wrong = [
      LINK.replace("https", "http"),
      LINK.replace("https", "ftp"),
      LINK.replace("design.example.com", "ann@design.example.com"),
      LINK.replace("design.example.com", "a b"),
      `${LINK}ZZ`,
      LINK.replace("#code=", "#"),
      `#code=${SHOWN}`,
      "",
    ];
    for (const given of wrong) {
      const read = readInvitation(given);
      expect(read.ok).toBe(false);
      expect(JSON.stringify(read)).not.toContain(LINK.slice(-14));
    }
  });
});

test("a server whose address is known takes a code, or a link of its own", () => {
  const good = { ok: true, value: CODE } as const;
  expect(readCodeFor(ORIGIN, ` ${SHOWN.toLowerCase()} `)).toEqual(good);
  expect(readCodeFor(ORIGIN, LINK)).toEqual(good);
  const other = readCodeFor("https://lab.example.com", LINK);
  expect(other).toMatchObject({ ok: false });
  expect(JSON.stringify(other)).toContain("another server: design.example.com");
  for (const wrong of ["", "4HN8", ORIGIN, `${LINK}ZZ`]) {
    const read = readCodeFor(ORIGIN, wrong);
    expect(read.ok).toBe(false);
    expect(JSON.stringify(read)).not.toContain(SHOWN.slice(0, 9));
  }
  expect(JSON.stringify(other)).not.toContain(SHOWN.slice(0, 9));
});

test("a message that repeats what was given says no code", () => {
  expect(withoutCodes(`\`${LINK}\` is no address, nor ${SHOWN.toLowerCase()}.`)).toBe(
    `\`${ORIGIN}/projects/0123abcd#code=…\` is no address, nor ….`,
  );
  expect(withoutCodes(`${ORIGIN}/#code=${CODE}\nNext`)).toBe(`${ORIGIN}/#code=…\nNext`);
  // Not one: another address, an ID, a date, a longer name.
  const other = `${ORIGIN}/projects/0123abcd#card 0123456789abcdef 2026-12-29 abcd-uuuu-abcd`;
  expect(withoutCodes(other)).toBe(other);
});

test("a page takes the code out of its address and of the history at once, whatever it is", () => {
  const cleared = [[{ kept: 1 }, "", "/projects/0123abcd?a=1"]];
  expect(take(`#code=${SHOWN}`)).toEqual({ code: CODE, written: cleared });
  expect(take("#code=4HN8-0VC5")).toEqual({ code: null, written: cleared });
  expect(take("")).toEqual({ code: null, written: [] });
  expect(take("#other")).toEqual({ code: null, written: [] });
});

test("what a host answers is read, and nothing else is", () => {
  const view = {
    name: "Ann",
    project: { id: "0123abcd", name: "Shop", writes: true },
    expiresAt: "2026-01-01T00:05:00.000Z",
  };
  expect(readInvitationView({ ...view, more: 1 })).toEqual(view);
  for (const wrong of [
    null,
    {},
    { ...view, name: 1 },
    { ...view, project: null },
    { ...view, project: { ...view.project, id: "../x" } },
    { ...view, project: { ...view.project, writes: "yes" } },
  ]) {
    expect(readInvitationView(wrong)).toBeUndefined();
  }
  expect(readInvitationRefusal(refusal("used"))).toEqual({ reason: "used", message: "No." });
  for (const wrong of [refusal("other"), { error: { message: "No." } }, "<html>", null]) {
    expect(readInvitationRefusal(wrong)).toBeUndefined();
  }
});
