import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { designWith, image } from "./library-fixtures.ts";
import { rehearse } from "./rehearse.ts";

let base: string;
beforeEach(async () => {
  base = await fs.mkdtemp(join(tmpdir(), "opendesign-rehearse-"));
  await fs.mkdir(join(base, "assets"));
});
afterEach(() => fs.rm(base, { recursive: true, force: true }));

test("a design goes to another server and back, on a copy: its own folder is only read", async () => {
  const { bytes, hash } = await image("image.png");
  await fs.writeFile(join(base, "assets", hash), bytes);
  const design = join(base, "a.opendesign");
  await fs.writeFile(design, designWith([hash]));
  const [text, steps] = [await fs.readFile(design, "utf8"), [] as string[]];
  await rehearse({
    design,
    assets: join(base, "assets"),
    fonts: join(base, "fonts"),
    passed: (step) => void steps.push(step),
  });
  expect(steps).toHaveLength(6);
  expect(steps[1]).toContain("1 image,");
  expect(await fs.readFile(design, "utf8")).toBe(text);
  expect((await fs.readdir(base)).toSorted()).toEqual(["a.opendesign", "assets"]);
  expect(await fs.readdir(join(base, "assets"))).toEqual([hash]);
}, 60_000);
