import { createDocument, createSession } from "@opendesign/core";
import { randomBytes } from "node:crypto";

/** What a new design file holds: its text, and the ID of its one page. */
export type NewDocument = { text: string; pageId: string };

export function newDocument(): NewDocument {
  const document = createDocument();
  // An ID of its own in each file, as those the renderer creates (#114).
  const sessionSuffix = randomBytes(5).readUIntBE(0, 5).toString(36);
  const session = createSession({ document, sessionSuffix });
  const author = { kind: "human" } as const;
  const created = session.execute("createPage", { name: "Page 1" }, { author, time: 0 });
  if (!created.ok) throw new Error(`createPage failed: ${created.message}`);
  return { text: session.serialize(), pageId: created.output.pageId };
}
