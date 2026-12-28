// Writes `path` atomically in a loop, revision after revision, printing `ack <n>` after each
// write. The durability tests kill this process at random moments.

import { writeFileAtomic } from "../../src/atomic-write.ts";

const [path, size] = process.argv.slice(2);
if (path === undefined) throw new Error("usage: write-loop <path> <size>");
const filler = "x".repeat(Number(size));

async function write(revision: number): Promise<void> {
  const result = await writeFileAtomic(path as string, JSON.stringify({ revision, filler }));
  if (!result.ok) throw new Error(result.message);
  console.log(`ack ${revision}`);
  return write(revision + 1);
}

await write(1);
