import type { MainMessage, SyncSocketEvents } from "@opendesign/core";
import { expect, test } from "bun:test";
import { createPageLinks } from "../src/page-links.ts";

function links(reached = true) {
  const sent: MainMessage[] = [];
  const sockets: { events: SyncSocketEvents; said: string[]; closed: boolean }[] = [];
  const made = createPageLinks({
    open(events) {
      if (!reached) return null;
      const socket = { events, said: [] as string[], closed: false };
      sockets.push(socket);
      return {
        send: (text) => void socket.said.push(text),
        close: () => void (socket.closed = true),
        unsent: () => 0,
      };
    },
    send: (message) => void sent.push(message),
  });
  return { ...made, sockets, taken: () => sent.splice(0) };
}

test("what a page and the server say to each other goes through, link by link", () => {
  const page = links();
  page.receive({ type: "link-open", link: 1 });
  page.receive({ type: "link-open", link: 2 });
  const [first, second] = page.sockets;
  first?.events.opened();
  second?.events.received("hello 2");
  page.receive({ type: "link-text", link: 1, text: "hi" });
  expect(page.taken()).toEqual([
    { type: "link-opened", link: 1 },
    { type: "link-text", link: 2, text: "hello 2" },
  ]);
  expect([first?.said, second?.said]).toEqual([["hi"], []]);

  first?.events.closed();
  expect(page.taken()).toEqual([{ type: "link-closed", link: 1 }]);
  page.receive({ type: "link-text", link: 1, text: "late" });
  expect(first?.said).toEqual(["hi"]);
});

test("a link name opened twice keeps its first socket", () => {
  const page = links();
  page.receive({ type: "link-open", link: 1 });
  page.receive({ type: "link-open", link: 1 });
  expect(page.sockets).toHaveLength(1);
});

test("a link the page closed, or a page that went, hears nothing more", () => {
  const page = links();
  page.receive({ type: "link-open", link: 1 });
  page.receive({ type: "link-close", link: 1 });
  page.receive({ type: "link-open", link: 2 });
  page.close();
  expect(page.sockets.map(({ closed }) => closed)).toEqual([true, true]);
  for (const { events } of page.sockets) {
    events.opened();
    events.received("late");
    events.closed();
  }
  expect(page.taken()).toEqual([]);
});

test("with no server, a link closes at once: the page tries again", () => {
  const page = links(false);
  page.receive({ type: "link-open", link: 1 });
  expect(page.taken()).toEqual([{ type: "link-closed", link: 1 }]);
});

test("links cut as the machine wakes end for the page, which hears nothing more of them", () => {
  const page = links();
  page.receive({ type: "link-open", link: 1 });
  page.receive({ type: "link-open", link: 2 });
  page.cut();
  expect(page.sockets.map(({ closed }) => closed)).toEqual([true, true]);
  for (const { events } of page.sockets) events.closed();
  expect(page.taken()).toEqual([
    { type: "link-closed", link: 1 },
    { type: "link-closed", link: 2 },
  ]);
  page.receive({ type: "link-open", link: 3 });
  expect(page.sockets).toHaveLength(3);
});
