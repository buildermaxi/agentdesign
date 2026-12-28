import type { MainMessage } from "@opendesign/core";
import { expect, test } from "bun:test";
import { createPageChannel } from "../src/page-channel.ts";

function channel(timeoutMs?: number) {
  const sent: MainMessage[] = [];
  const page = { there: true };
  const made = createPageChannel(
    (message) => {
      if (page.there) sent.push(message);
      return page.there;
    },
    timeoutMs === undefined ? {} : { timeoutMs },
  );
  return { ...made, page, taken: () => sent.splice(0) };
}

const DOCUMENT = { type: "document", path: "/a.opendesign" } as const;
const NOTICE = { type: "notice", message: "Off." } as const;

test("a page that loads is told what lasts, and shown the last message it missed", () => {
  const page = channel();
  page.tell(DOCUMENT);
  page.tell(NOTICE);
  page.send({ type: "background" });
  page.report("First.");
  page.report("Second.");
  expect(page.taken()).toEqual([]);
  page.ready();
  expect(page.taken()).toEqual([DOCUMENT, NOTICE, { type: "status", message: "Second." }]);

  // Loaded again, after a crash: what lasts as it is now, and no message twice.
  page.gone();
  page.tell({ ...DOCUMENT, path: "/b.opendesign" });
  page.ready();
  expect(page.taken()).toEqual([{ ...DOCUMENT, path: "/b.opendesign" }, NOTICE]);
});

test("a message taken away before the page is there never shows", () => {
  const page = channel();
  page.report("Could not save.");
  page.withdraw("Could not save.");
  page.ready();
  expect(page.taken()).toEqual([]);
});

test("a page settles with what it would lose; its answer to another is not taken", async () => {
  const page = channel();
  page.ready();
  const settled = page.settle();
  const [asked] = page.taken();
  if (asked?.type !== "settle") throw new Error("not asked");
  page.settled(asked.id + 1, { message: "another", last: null });
  const lost = { message: "2 changes of yours", last: "view01 2" };
  page.settled(asked.id, lost);
  expect(await settled).toEqual(lost);
});

test("a page that is not there, or goes meanwhile, has nothing left to lose", async () => {
  const page = channel();
  expect(await page.settle()).toBeNull();
  page.ready();
  const [first, second] = [page.settle(), page.settle()];
  page.gone();
  expect(await Promise.all([first, second])).toEqual([null, null]);
  page.ready();
  page.page.there = false;
  expect(await page.settle()).toBeNull();
});

test("a page that hangs is said to", async () => {
  const page = channel(1);
  page.ready();
  expect(await page.settle()).toEqual({ message: "its window does not answer", last: null });
});
