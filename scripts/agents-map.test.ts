import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const read = (file: string) => Bun.file(join(ROOT, file)).text();

test("each contract and test of the map of AGENTS.md is there, by its heading", async () => {
  const map = (await read("AGENTS.md")).split("## Which proof\n")[1]!.split("\n## ")[0]!;
  const rows = map.split("\n").filter((line) => line.startsWith("| "));
  expect(rows.length).toBeGreaterThan(6);
  const files = [...map.matchAll(/`([\w./-]+\/[\w./-]+)`/g)].map(([, file]) => file!);
  expect(files.filter((file) => !existsSync(join(ROOT, file)))).toEqual([]);
  const headings = rows.flatMap((row) => {
    const [, , contract = ""] = row.split("|");
    const [, file] = /`(docs\/[\w-]+\.md)`/.exec(contract) ?? [];
    return [...contract.matchAll(/"([^"]+)"/g)].map(([, heading]) => ({ file, heading }));
  });
  expect(headings.length).toBeGreaterThan(4);
  for (const { file, heading } of headings) {
    // oxlint-disable-next-line no-await-in-loop -- two small files
    expect(await read(file!)).toMatch(new RegExp(`^#+ ${heading}$`, "m"));
  }
});
