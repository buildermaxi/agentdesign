// The pages of a PDF, cut to sizes Chrome rounds (#5). The files here are written as Skia writes
// them, by hand: those of the real engines are in `smoke/serve.ts` and in the parity run.

import { describe, expect, test } from "bun:test";
import { cutPages, pdfPages } from "../src/pdf.ts";

/** A PDF of `pages`, in points, under a tree of two levels when `nested`. */
function pdf(pages: readonly [number, number][], nested = false): Uint8Array {
  const kids = pages.map((_, i) => `${i + 10} 0 R`);
  const objects = new Map<number, string>([
    [1, "<</Type /Catalog\n/Pages 2 0 R>>"],
    [
      2,
      `<</Type /Pages\n/Count ${pages.length}\n/Kids [${nested ? "3 0 R 4 0 R" : kids.join(" ")}]>>`,
    ],
  ]);
  if (nested) {
    const [first = "", ...rest] = kids;
    objects.set(3, `<</Type /Pages\n/Count 1\n/Kids [${first}]\n/Parent 2 0 R>>`);
    objects.set(4, `<</Type /Pages\n/Count 1\n/Kids [${rest.join(" ")}]\n/Parent 2 0 R>>`);
  }
  for (const [i, [width, height]] of pages.entries()) {
    const box = `/MediaBox [0 0 ${width} ${height}]`;
    objects.set(i + 10, `<</Type /Page\n/Resources <</ProcSet [/PDF]>>\n${box}\n/Parent 2 0 R>>`);
  }
  let text = "%PDF-1.4\n%\xd3\xeb\xe9\xe1\n";
  const last = 10 + pages.length;
  const at = Array.from({ length: last }, () => "0000000000 65535 f \n");
  for (const [number, body] of objects) {
    at[number] = `${String(text.length).padStart(10, "0")} 00000 n \n`;
    text += `${number} 0 obj\n${body}\nendobj\n`;
  }
  const table = text.length;
  text += `xref\n0 ${last}\n${at.join("")}trailer\n<</Size ${last}\n/Root 1 0 R>>\nstartxref\n${table}\n%%EOF\n`;
  return new Uint8Array(Buffer.from(text, "latin1"));
}

const bytesOf = (text: string) => new Uint8Array(Buffer.from(text, "latin1"));
const textOf = (bytes: Uint8Array | undefined) => Buffer.from(bytes ?? []).toString("latin1");

describe("cutPages", () => {
  test("each page has its size, from its top-left corner, and what was there stays", () => {
    const whole = pdf([
      [294, 634],
      [97, 49],
    ]);
    const sizes = [
      { width: 390, height: 844 },
      { width: 127.5, height: 64 },
    ];
    const cut = cutPages(whole, sizes);
    expect(cut && pdfPages(cut)).toEqual(sizes);
    expect(textOf(cut)).toStartWith(textOf(whole));
    expect(textOf(cut)).toContain("/MediaBox [0 1 292.5 634]");
    expect(textOf(cut)).toContain("/MediaBox [0 1 95.625 49]");
    // Once more: an update of an update.
    const again = cut && cutPages(cut, [{ width: 10, height: 10 }, sizes[1]!]);
    expect(again && pdfPages(again)).toEqual([{ width: 10, height: 10 }, sizes[1]!]);
  });

  test("the pages are in the order of their tree, whatever its levels", () => {
    const whole = pdf(
      [
        [10, 10],
        [20, 20],
        [30, 30],
      ],
      true,
    );
    expect(pdfPages(whole)?.map(({ width }) => width * 0.75)).toEqual([10, 20, 30]);
  });

  test("none when the pages are not those expected, or are smaller", () => {
    const whole = pdf([[100, 100]]);
    const size = { width: 100, height: 100 };
    expect(cutPages(whole, [])).toBeUndefined();
    expect(cutPages(whole, [size, size])).toBeUndefined();
    expect(cutPages(whole, [{ width: 134, height: 100 }])).toBeUndefined();
    expect(cutPages(whole, [{ width: 100, height: 134 }])).toBeUndefined();
  });

  test("none for what Chrome does not write: nothing is guessed", () => {
    const text = textOf(pdf([[100, 100]]));
    for (const changed of [
      "",
      "not a PDF",
      text.slice(0, -20),
      text.replace("xref\n0", "stream\n"),
      text.replace("/Root", "/Boot"),
      text.replace("/Pages 2", "/Pages 7"),
      // A tree that holds itself.
      text.replace("[10 0 R]", "[ 2 0 R]"),
      text.replace("[0 0 100 100]", "[0 0 1e9 xyz]"),
    ]) {
      expect(changed).not.toBe(text);
      expect(pdfPages(bytesOf(changed))).toBeUndefined();
    }
  });
});
