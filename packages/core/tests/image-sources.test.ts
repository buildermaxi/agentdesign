import { describe, expect, test } from "bun:test";
import {
  findAssetUses,
  findDeclarationImages,
  findImageSources,
  findImageUses,
  findListImages,
  findStyleImages,
  importHtml,
  parseInlineStyle,
  replaceDeclarationImages,
  replaceImageSources,
  replaceStyleImages,
  type Tokens,
} from "../src/index.ts";

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const ASSET = `asset://${"ab".repeat(32)}`;
const OTHER = `asset://${"cd".repeat(32)}`;

describe("findImageSources", () => {
  test("lists every outside source of a kept img, once, in document order", () => {
    const html =
      `<div><img src="https://a.test/1.png"><p>x <img src="data:image/png;base64,AA=="></p></div>` +
      `<img src="https://a.test/1.png"><img src="${ASSET}"><img src="/local/photo.png"><img>`;
    expect(findImageSources(html, NO_TOKENS)).toEqual([
      "https://a.test/1.png",
      "data:image/png;base64,AA==",
      "/local/photo.png",
    ]);
  });

  test("an img in a subtree the import drops is never listed", () => {
    const html =
      `<template><img src="https://a.test/template.png"></template>` +
      `<p><button><div><img src="https://a.test/nested.png"></div></button></p>` +
      `<noscript><img src="https://a.test/noscript.png"></noscript>` +
      `<picture><img src="https://a.test/picture.png"></picture>` +
      `<svg><foreignObject><img src="https://a.test/svg.png"></foreignObject></svg>` +
      `<select><option><img src="https://a.test/select.png"></option></select>`;
    expect(findImageSources(html, NO_TOKENS)).toEqual([]);
  });

  test("reads entities as the parser does", () => {
    expect(findImageSources(`<img src="https://a.test/?a=1&amp;b=2">`, NO_TOKENS)).toEqual([
      "https://a.test/?a=1&b=2",
    ]);
  });
});

describe("replaceImageSources", () => {
  test("replaces the mapped sources and keeps everything else as written", () => {
    const html =
      `<div data-od-name="Card"><img alt="" SRC='https://a.test/1.png' style="width: 4px">` +
      `<img src=https://a.test/2.png></div><img src="https://a.test/1.png">`;
    const rewritten = replaceImageSources(
      html,
      new Map([["https://a.test/1.png", ASSET]]),
      NO_TOKENS,
    );
    expect(rewritten).toBe(
      `<div data-od-name="Card"><img alt="" src="${ASSET}" style="width: 4px">` +
        `<img src=https://a.test/2.png></div><img src="${ASSET}">`,
    );
    const imported = importHtml(rewritten, NO_TOKENS);
    const card = imported.nodes[0];
    expect(card?.children.map((node) => node.src)).toEqual([ASSET]);
    expect(imported.nodes[1]?.src).toBe(ASSET);
    expect(imported.diagnostics).toMatchObject([
      { reason: "unsupported-image-source", value: "https://a.test/2.png" },
    ]);
  });

  test("never touches an img the import drops, nor one already in the library", () => {
    const html =
      `<template><img src="https://a.test/1.png"></template><img src="${ASSET}">` +
      `<p><button><div><img src="https://a.test/1.png"></div></button></p>`;
    expect(
      replaceImageSources(
        html,
        new Map([
          ["https://a.test/1.png", OTHER],
          [ASSET, OTHER],
        ]),
        NO_TOKENS,
      ),
    ).toBe(html);
  });

  test("with nothing to replace, the HTML is unchanged", () => {
    const html = `<p>Hello <b>you</b></p><img src="https://a.test/1.png">`;
    expect(replaceImageSources(html, new Map(), NO_TOKENS)).toBe(html);
  });
});

describe("background images", () => {
  test("lists the url() of kept background declarations with the img sources, in document order", () => {
    const html =
      `<div style="background: url(https://a.test/bg.png) center / cover; width: 4px">` +
      `<img src="https://a.test/1.png" style="background-image: url('data:image/png;base64,AA==')">` +
      `<p style="BACKGROUND-IMAGE: URL( &quot;https://a.test/p.png&quot; ), linear-gradient(red, blue)">x</p>` +
      `</div><div style="background-image: url(${ASSET})"></div>`;
    expect(findImageUses(html, NO_TOKENS)).toEqual([
      { source: "https://a.test/bg.png", tag: "div", attribute: "style", property: "background" },
      { source: "https://a.test/1.png", tag: "img", attribute: "src" },
      {
        source: "data:image/png;base64,AA==",
        tag: "img",
        attribute: "style",
        property: "background-image",
      },
      {
        source: "https://a.test/p.png",
        tag: "p",
        attribute: "style",
        property: "background-image",
      },
      { source: ASSET, tag: "div", attribute: "style", property: "background-image" },
    ]);
    expect(findImageSources(html, NO_TOKENS)).toEqual([
      "https://a.test/bg.png",
      "https://a.test/1.png",
      "data:image/png;base64,AA==",
      "https://a.test/p.png",
    ]);
  });

  test("a url() the import would not keep is never listed", () => {
    const html =
      // Dropped subtrees.
      `<template><div style="background-image: url(https://a.test/template.png)"></div></template>` +
      `<p><button><div style="background-image: url(https://a.test/nested.png)"></div></button></p>` +
      // Refused for another reason: the property, `!important`, the grammar.
      `<div style="color: url(https://a.test/color.png)"></div>` +
      `<div style="background-image: url(https://a.test/important.png) !important"></div>` +
      `<div style="background-image: url(https://a.test/grammar.png) 12px"></div>` +
      // A start tag the parser ignores.
      `<body style="background-image: url(https://a.test/body.png)">`;
    expect(findImageSources(html, NO_TOKENS)).toEqual([]);
  });

  test("each declaration counts on its own, and an inline element with one is a node", () => {
    const html =
      // Overridden by a later declaration: listed, a fallback if the later image fails.
      `<div style="background-image: url(https://a.test/over.png); background: red"></div>` +
      // With its image, the `span` is a node of its own, not a range of the text.
      `<p>a <span style="background-image: url(https://a.test/span.png)">b</span></p>`;
    expect(findImageSources(html, NO_TOKENS)).toEqual([
      "https://a.test/over.png",
      "https://a.test/span.png",
    ]);
    const rewritten = replaceImageSources(
      html,
      new Map([
        ["https://a.test/over.png", ASSET],
        ["https://a.test/span.png", OTHER],
      ]),
      NO_TOKENS,
    );
    const imported = importHtml(rewritten, NO_TOKENS);
    expect(imported.diagnostics).toEqual([]);
    expect(imported.nodes[1]?.children[1]?.styles).toEqual({
      "background-image": `url(${OTHER})`,
    });
  });

  test("findAssetUses lists the references the import keeps as written", () => {
    const html =
      `<img src="${ASSET}" style="background-image: url(${OTHER})">` +
      `<img src="https://a.test/1.png" style="background-image: url(${OTHER})">` +
      `<div style="background-image: url(https://a.test/2.png), url(${ASSET})"></div>` +
      `<p>a <span style="background-image: url(${OTHER})">b</span></p>`;
    expect(findAssetUses(html, NO_TOKENS)).toEqual([
      { source: ASSET, tag: "img", attribute: "src" },
      { source: OTHER, tag: "img", attribute: "style", property: "background-image" },
      { source: OTHER, tag: "span", attribute: "style", property: "background-image" },
    ]);
  });

  test("replaces mapped url() and leaves a declaration whose image was not added for the import to refuse", () => {
    const html =
      `<div style="width: 4px; background: url(https://a.test/bg.png) center / cover; height: 2px">` +
      `<div style="background-image: url(&quot;https://a.test/missing.png&quot;); color: red"></div>` +
      `<div style="background-image: url(https://a.test/bg.png), url(${ASSET})"></div>` +
      `<div style="background-image: url(https://a.test/bg.png), url(https://a.test/missing.png)"></div>` +
      `</div>`;
    const rewritten = replaceImageSources(
      html,
      new Map([["https://a.test/bg.png", OTHER]]),
      NO_TOKENS,
    );
    expect(rewritten).toBe(
      `<div style="width: 4px; background: url(${OTHER}) center / cover; height: 2px">` +
        `<div style="background-image: url(&quot;https://a.test/missing.png&quot;); color: red"></div>` +
        `<div style="background-image: url(${OTHER}), url(${ASSET})"></div>` +
        `<div style="background-image: url(https://a.test/bg.png), url(https://a.test/missing.png)"></div>` +
        `</div>`,
    );
    const imported = importHtml(rewritten, NO_TOKENS);
    expect(imported.diagnostics.map(({ reason, property }) => [reason, property])).toEqual([
      ["unsupported-value", "background-image"],
      ["depends-on-refused", "color"],
      ["unsupported-value", "background-image"],
    ]);
    const card = imported.nodes[0];
    expect(card?.styles).toMatchObject({ "background-image": `url(${OTHER})`, width: "4px" });
    expect(card?.children.map((node) => node.styles)).toEqual([
      {},
      { "background-image": `url(${OTHER}),url(${ASSET})` },
      {},
    ]);
  });

  test("an attribute value is written back escaped", () => {
    const source = `https://a.test/?a=1&b="2"`;
    const html = `<div style='background-image: url("https://a.test/?a=1&amp;b=\\"2\\"")'></div>`;
    expect(findImageSources(html, NO_TOKENS)).toEqual([source]);
    expect(replaceImageSources(html, new Map([[source, ASSET]]), NO_TOKENS)).toBe(
      `<div style="background-image: url(${ASSET})"></div>`,
    );
  });
});

describe("clones", () => {
  test("lists the url() of an `od-clone`'s `style` override, wherever the clone sits", () => {
    // Which node a clone copies is not known here: any clone with a `node` may be kept.
    const html =
      `<od-clone node="a" style="background-image: url(https://a.test/c.png)"></od-clone>` +
      `<p>x <od-clone node="b" style="background: url(https://a.test/p.png)"/></p>` +
      `<od-clone style="background-image: url(https://a.test/none.png)"></od-clone>`;
    expect(findImageUses(html, NO_TOKENS)).toEqual([
      {
        source: "https://a.test/c.png",
        tag: "od-clone",
        attribute: "style",
        property: "background-image",
      },
      {
        source: "https://a.test/p.png",
        tag: "od-clone",
        attribute: "style",
        property: "background",
      },
    ]);
    const replaced = replaceImageSources(
      html,
      new Map([["https://a.test/c.png", ASSET]]),
      NO_TOKENS,
    );
    expect(replaced).toContain(`<od-clone node="a" style="background-image: url(${ASSET})">`);
    expect(findAssetUses(replaced, NO_TOKENS)).toEqual([
      { source: ASSET, tag: "od-clone", attribute: "style", property: "background-image" },
    ]);
  });
});

describe("images beside a token or in a fallback (#124)", () => {
  const TOKENS: Tokens = {
    modes: ["default"],
    items: { "--brand": { type: "color", values: { default: "#3366ff" } } },
  };
  const value = "url(https://a.test/1.png) no-repeat var(--brand)";

  test("a background with a token color lists its image, read with the document's tokens", () => {
    expect(findDeclarationImages("background", value, TOKENS)).toEqual(["https://a.test/1.png"]);
    expect(findDeclarationImages("background", value, NO_TOKENS)).toEqual([]);
    const html = `<div style="background: ${value}"></div>`;
    expect(findImageSources(html, TOKENS)).toEqual(["https://a.test/1.png"]);
    const rewritten = replaceImageSources(html, new Map([["https://a.test/1.png", OTHER]]), TOKENS);
    expect(rewritten).toBe(`<div style="background: url(${OTHER}) no-repeat var(--brand)"></div>`);
    expect(findAssetUses(rewritten, TOKENS)).toEqual([
      { source: OTHER, tag: "div", attribute: "style", property: "background" },
    ]);
  });

  test("a background with tokens inside its other layers lists its image (#160)", () => {
    const tokens: Tokens = {
      modes: ["default"],
      items: { "--c": { type: "color", values: { default: "red" } } },
    };
    const layers = "linear-gradient(var(--c), blue), url(https://a.test/x.png)";
    expect(findDeclarationImages("background", layers, tokens)).toEqual(["https://a.test/x.png"]);
    expect(findDeclarationImages("background-image", layers, tokens)).toEqual([
      "https://a.test/x.png",
    ]);
  });

  test("an image in the fallback of an unknown token is listed: it is what is stored", () => {
    const fallback = "var(--photo, url(https://a.test/2.png))";
    expect(findDeclarationImages("background-image", fallback, TOKENS)).toEqual([
      "https://a.test/2.png",
    ]);
    expect(findImageSources(`<div style="background-image: ${fallback}"></div>`, TOKENS)).toEqual([
      "https://a.test/2.png",
    ]);
  });
});

describe("findDeclarationImages and replaceDeclarationImages", () => {
  test("list the images of a declaration that would be accepted", () => {
    expect(
      findDeclarationImages(
        "background",
        `url("https://a.test/1.png") no-repeat, url(${ASSET})`,
        NO_TOKENS,
      ),
    ).toEqual(["https://a.test/1.png", ASSET]);
    expect(
      findDeclarationImages("background-image", "linear-gradient(red, blue)", NO_TOKENS),
    ).toEqual([]);
    expect(findDeclarationImages("color", "url(https://a.test/1.png)", NO_TOKENS)).toEqual([]);
    expect(
      findDeclarationImages("background-image", "url(https://a.test/1.png) 4px", NO_TOKENS),
    ).toEqual([]);
  });

  test("replace the outside images, or give null when one has no replacement", () => {
    const replacements = new Map([["https://a.test/1.png", OTHER]]);
    expect(
      replaceDeclarationImages(
        `url( 'https://a.test/1.png' ) center, url(${ASSET})`,
        replacements,
        NO_TOKENS,
      ),
    ).toBe(`url(${OTHER}) center, url(${ASSET})`);
    expect(
      replaceDeclarationImages(
        "url(https://a.test/1.png), url(https://a.test/2.png)",
        replacements,
        NO_TOKENS,
      ),
    ).toBeNull();
  });
});

/** An image in `depth` fallbacks of tokens there are not. */
const nested = (depth: number) =>
  `background-image: ${"var(--none, ".repeat(depth)}url(https://a.test/b.png)${")".repeat(depth)}`;

describe("findStyleImages and replaceStyleImages: `style` text (#150)", () => {
  test("an image in fallbacks deeper than a style may have is not looked for", () => {
    expect(findStyleImages(nested(32), NO_TOKENS)).toHaveLength(1);
    expect(parseInlineStyle(nested(4000), NO_TOKENS).styles).toEqual({});
    expect(findStyleImages(nested(4000), NO_TOKENS)).toEqual([]);
  }, 60_000);

  const style =
    `color: red; background: url("https://a.test/1.png") no-repeat, url(${ASSET}); ` +
    "background-image: url(https://a.test/2.png) 4px; " +
    "color: url(https://a.test/3.png); " +
    "background-image: url(https://a.test/4.png) !important; " +
    "background-image: url(https://a.test/5.png)";

  test("list the images of each declaration that would be accepted, in order", () => {
    expect(findStyleImages(style, NO_TOKENS)).toEqual([
      { property: "background", urls: ["https://a.test/1.png", ASSET] },
      { property: "background-image", urls: ["https://a.test/5.png"] },
    ]);
    expect(findStyleImages("color: red", NO_TOKENS)).toEqual([]);
    // As written: an asset reference is listed, as `findDeclarationImages` lists it.
    expect(findStyleImages(`background-image: url(${ASSET})`, NO_TOKENS)).toEqual([
      { property: "background-image", urls: [ASSET] },
    ]);
  });

  test("replace the outside images; a declaration with one not added is left and listed", () => {
    const replacements = new Map([["https://a.test/1.png", OTHER]]);
    const replaced = replaceStyleImages(style, replacements, NO_TOKENS);
    expect(replaced.dropped).toEqual([
      { property: "background-image", urls: ["https://a.test/5.png"] },
    ]);
    expect(replaced.style).toContain(`background: url(${OTHER}) no-repeat, url(${ASSET});`);
    // Refused declarations stay as written, so the command reports them.
    expect(replaced.style).toContain("background-image: url(https://a.test/2.png) 4px;");
    expect(replaced.style).toContain("url(https://a.test/4.png) !important");
    expect(replaced.style).toContain("background-image: url(https://a.test/5.png)");
    const read = parseInlineStyle(replaced.style, NO_TOKENS);
    expect(read.styles["background-image"]).toBe(`url(${OTHER}),url(${ASSET})`);
    expect(read.diagnostics.map(({ reason }) => reason)).toEqual([
      "invalid-value",
      "invalid-value",
      "important-not-supported",
      "unsupported-value",
    ]);
    expect(replaceStyleImages("color: red", replacements, NO_TOKENS)).toEqual({
      style: "color: red",
      dropped: [],
    });
  });
});

test("a url() written with an escape is not listed: the import refuses it whatever it holds", () => {
  const html = `<div style="background-image: \\75rl(${ASSET})"></div>`;
  expect(findImageUses(html, NO_TOKENS)).toEqual([]);
  expect(importHtml(html, NO_TOKENS).nodes[0]?.styles).toEqual({});
});

describe("images the command would not use (review of #191)", () => {
  const url = "https://a.test/1.png";
  const TOKENS: Tokens = {
    modes: ["default"],
    items: { "--brand": { type: "color", values: { default: "#3366ff" } } },
  };

  test("one of a box whose `clip-path` is refused, which takes its background", () => {
    const style = `clip-path: path('M0 0h9v9z'); background-image: url(${url})`;
    expect(findStyleImages(style, NO_TOKENS)).toEqual([]);
    expect(findImageUses(`<div style="${style}"></div>`, NO_TOKENS)).toEqual([]);
    const held = `<div style="clip-path: path('M0 0h9v9z'); background: url(${ASSET})"></div>`;
    expect(findAssetUses(held, NO_TOKENS)).toEqual([]);
    const list = [
      { property: "clip-path", value: "path('M0 0h9v9z')" },
      { property: "background-image", value: `url(${url})` },
    ];
    expect(findListImages(list, NO_TOKENS).map(({ urls }) => urls)).toEqual([[], []]);
    expect(findListImages(list.slice(1), NO_TOKENS)).toEqual([
      { property: "background-image", urls: [url] },
    ]);
  });

  test("one in the fallback of a token that exists, however deep", () => {
    for (const value of [
      `var(--brand, url(${url}))`,
      `var(--nope, var(--brand, url(${url})))`,
      `var(--brand, var(--nope, url(${url})))`,
    ]) {
      expect(findDeclarationImages("background", value, TOKENS)).toEqual([]);
      const html = `<div style="background: ${value}"></div>`;
      expect(findImageUses(html, TOKENS)).toEqual([]);
      expect(replaceImageSources(html, new Map([[url, ASSET]]), TOKENS)).toBe(html);
    }
    // Beside an image that is used, it needs no replacement.
    expect(
      replaceDeclarationImages(
        `url(${url}) var(--brand, url(https://a.test/2.png))`,
        new Map([[url, ASSET]]),
        TOKENS,
      ),
    ).toBe(`url(${ASSET}) var(--brand, url(https://a.test/2.png))`);
  });
});

describe("HTML the parser decodes or rebuilds", () => {
  test("a url() written with character references is found", () => {
    const html = `<div style="background-image:url&#40;https://a.test/1.png&#41;"></div>`;
    expect(findImageSources(html, NO_TOKENS)).toEqual(["https://a.test/1.png"]);
    expect(findAssetUses(`<img src="asset&#58;//${"ab".repeat(32)}">`, NO_TOKENS)).toEqual([
      { source: ASSET, tag: "img", attribute: "src" },
    ]);
  });

  test("elements the parser moves out of a table are rewritten in place", () => {
    const a = "https://a.test/1.png";
    const html =
      `<table style="background:url(${a})"><img src="${a}">` +
      `<div style="background:url(${a})">ok</div></table>`;
    const rewritten = replaceImageSources(html, new Map([[a, ASSET]]), NO_TOKENS);
    expect(rewritten).toBe(
      `<table style="background:url(${ASSET})"><img src="${ASSET}">` +
        `<div style="background:url(${ASSET})">ok</div></table>`,
    );
  });
});
