import { expect, test } from "bun:test";
import { createShownLinkNotice, type LinkNotice } from "../src/link-notice.ts";

const RECONNECTING: LinkNotice = {
  kind: "reconnecting",
  title: "Reconnecting to design.example.com…",
  detail: null,
  action: "retry",
  trying: false,
  hasDetails: false,
};

test("what was read aloud of one design is gone with it, and said again as it shows again", () => {
  const shown = createShownLinkNotice();
  shown.show("card", RECONNECTING, false);
  expect(shown.said.value).toBe(RECONNECTING.title);
  // Another one, whose link is there: nothing came back.
  shown.show("other", null, true);
  expect([shown.notice.value, shown.said.value]).toEqual([null, ""]);
  shown.show("card", RECONNECTING, false);
  expect(shown.said.value).toBe(RECONNECTING.title);
  shown.show("card", null, true);
  expect(shown.said.value).toBe("Connected again: the design is up to date.");
  // Home, then a design that is well: that return is of the first alone.
  shown.show(null, null, true);
  expect(shown.said.value).toBe("");
});
