import { describe, expect, test } from "bun:test";
import { isMarkup, markupOf, readPasted } from "../src/clipboard.ts";

const PNG = new File([new Uint8Array([1])], "image.png", { type: "image/png" });

const clipboard = (data: Record<string, string>, files: File[] = []) =>
  ({ getData: (type: string) => data[type] ?? "", files }) as unknown as DataTransfer;

describe("what a paste on the canvas brings", () => {
  test("markup copied as text comes before the colored HTML a code editor gives of it", () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><path d="M0 0"/></svg>';
    const data = { "text/plain": svg, "text/html": "<pre><span>&lt;svg&gt;</span></pre>" };
    expect(readPasted(clipboard(data))).toEqual({ kind: "markup", html: svg });
  });

  test("an `<img>` tag copied from a code editor is markup, with or without its colors", () => {
    const tag = '<img src="data:image/png;base64,AA==">';
    const colored = "<pre><span>&lt;img</span></pre>";
    const pasted = { kind: "markup", html: tag } as const;
    expect(readPasted(clipboard({ "text/plain": tag }))).toEqual(pasted);
    expect(readPasted(clipboard({ "text/plain": tag, "text/html": colored }))).toEqual(pasted);
  });

  test("an image comes before the `<img>` a browser gives with it, not before text", () => {
    const copied = { "text/html": '<meta charset="utf-8"><img src="https://a.test/a.png">' };
    expect(readPasted(clipboard(copied, [PNG]))).toEqual({ kind: "images", files: [PNG] });
    // A comment ends at either, as in a browser.
    for (const end of ["-->", "--!>"]) {
      const commented = { "text/html": `<!-- a > b ${end}<img src="https://a.test/a.png">` };
      expect([end, readPasted(clipboard(commented, [PNG])).kind]).toEqual([end, "images"]);
    }
    const cells = { "text/html": "<table><tr><td>12</td></tr></table>", "text/plain": "12" };
    expect(readPasted(clipboard(cells, [PNG])).kind).toBe("markup");
  });

  test("plain text, or nothing, is not for the canvas", () => {
    expect(readPasted(clipboard({ "text/plain": "a < b" }))).toEqual({ kind: "nothing" });
    expect(readPasted(clipboard({}))).toEqual({ kind: "nothing" });
  });

  test("tells markup from text that holds a `<`", () => {
    for (const text of [
      "<p>a</p>",
      "<br/>",
      ' \n<?xml version="1.0"?><svg></svg>\n',
      "<a-b></a-b>",
      '<img src="data:image/png;base64,AA==">',
      '<!-- logo -->\n<IMG src="a.png" alt="a">',
      '<input type="text">',
    ])
      expect(isMarkup(text)).toBe(true);
    for (const text of ["<3 you>", "a <b>c</b>", "<p>a</p> and more", "<string>", "", "<"])
      expect(isMarkup(text)).toBe(false);
  });

  test("keeps the fragment, without the page or the clipboard around it", () => {
    const windows =
      "<html>\r\n<body>\r\n<!--StartFragment--><p>a</p><!--EndFragment-->\r\n</body>\r\n</html>";
    expect(markupOf(windows)).toBe("<p>a</p>");
    expect(markupOf('<meta charset="utf-8"><b>a</b>')).toBe("<b>a</b>");
    const page =
      "<!doctype html><html lang=en><head><title>T</title><style>p{}</style></head>" +
      '<body style="color: red"><p>a</p></body></html>';
    // What would be lost is left for the import to say.
    expect(markupOf(page)).toBe(
      '<!doctype html><style>p{}</style><body style="color: red"><p>a</p>',
    );
    expect(markupOf("<header>a</header>")).toBe("<header>a</header>");
  });

  test("long HTML with parts that never close is read in a moment, and kept", () => {
    const before = process.cpuUsage();
    for (const open of ["<!--", "<style", "<title>", "<", "<head ", "<head>", "<meta ", "<html "]) {
      const html = `${open.repeat(20_000)}a`;
      expect(readPasted(clipboard({ "text/html": html }, [PNG]))).toEqual({ kind: "markup", html });
    }
    // CPU time in microseconds: about 70 ms alone.
    expect(process.cpuUsage(before).user).toBeLessThan(4_000_000);
  }, 60_000);
});
