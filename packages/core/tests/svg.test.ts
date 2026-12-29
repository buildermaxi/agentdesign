import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  exportHtml,
  type ImportDiagnostic,
  importHtml,
  isCanonicalSvg,
  openDocument,
  parseSvg,
  sanitizeSvgMarkup,
  nodeFontFamilies,
  scopeSvgIds,
  serializeDocument,
  type SvgElement,
  type SvgNode,
  type Tokens,
  validateDocument,
} from "../src/index.ts";
import { HOSTILE_SVGS, SVG_ICONS } from "../src/testing.ts";
import { cloneDocument, seededRandom, workspace } from "./helpers.ts";

const NO_TOKENS: Tokens = { modes: ["default"], items: {} };
const ICONS_DIR = join(import.meta.dir, "fixtures/icons");

/** The committed icon sets: each folder holds its license and its `.svg` files. */
function iconSets(): { set: string; name: string; markup: string }[] {
  const icons: { set: string; name: string; markup: string }[] = [];
  const sets = readdirSync(ICONS_DIR, { withFileTypes: true }).filter((entry) =>
    entry.isDirectory(),
  );
  for (const set of sets.map((entry) => entry.name).toSorted()) {
    for (const file of readdirSync(join(ICONS_DIR, set)).toSorted()) {
      if (!file.endsWith(".svg")) continue;
      icons.push({ set, name: file, markup: readFileSync(join(ICONS_DIR, set, file), "utf8") });
    }
  }
  return icons;
}

/** The elements `element` holds, its text left out. */
function elementsIn(element: SvgElement | undefined): SvgElement[] {
  return (element?.children ?? []).filter((child) => typeof child !== "string");
}

/** The markup of the only node `html` imports, which must be an Svg, and the diagnostics. */
function importSvg(html: string): { markup: string; diagnostics: ImportDiagnostic[] } {
  const { nodes, diagnostics } = importHtml(html, NO_TOKENS);
  expect(nodes.map((node) => node.type)).toEqual(["Svg"]);
  return { markup: nodes[0]?.markup as string, diagnostics };
}

function reasons(diagnostics: readonly ImportDiagnostic[]): [string, string, string?][] {
  return diagnostics.map(({ reason, tag, attribute }) =>
    attribute === undefined ? [reason, tag] : [reason, tag, attribute],
  );
}

describe("real icons", () => {
  const icons = iconSets();

  test("at least 20 icons from two MIT-licensed sets are committed with their license", () => {
    expect(icons.length).toBeGreaterThanOrEqual(20);
    const sets = [...new Set(icons.map((icon) => icon.set))];
    expect(sets.length).toBeGreaterThanOrEqual(2);
    for (const set of sets) {
      expect(readFileSync(join(ICONS_DIR, set, "LICENSE"), "utf8")).toStartWith("MIT License");
    }
  });

  test.each(icons.map((icon) => [`${icon.set}/${icon.name}`, icon.markup]))(
    "%s imports as one Svg with zero diagnostics, and its markup is canonical",
    (_, markup) => {
      const imported = importSvg(markup.trim());
      expect(imported.diagnostics).toEqual([]);
      expect(isCanonicalSvg(imported.markup)).toBe(true);
      // Only what HTML ignores is gone: the namespace declaration and the whitespace between elements.
      expect(imported.markup).not.toContain("xmlns");
      expect(imported.markup).not.toMatch(/>\s+</);
    },
  );
});

/** An icon around `inside`: what is kept of it besides `inside` is the same in every case. */
const iconAround = (inside: string, rootAttributes = "") =>
  `<svg viewBox="0 0 24 24"${rootAttributes}><path d="M4 12h16"/>${inside}<circle cx="12" cy="12" r="4"/></svg>`;
const KEPT = `<svg viewBox="0 0 24 24"><path d="M4 12h16"></path><circle cx="12" cy="12" r="4"></circle></svg>`;

describe("sanitizer: what is never kept", () => {
  test.each([
    ["a `script`", "<script>alert(1)</script>", [["unsupported-element", "script"]]],
    [
      "an SVG-namespaced `script`",
      '<script href="x.js"></script>',
      [["unsupported-element", "script"]],
    ],
    [
      "the `style` element",
      "<style>path { fill: red }</style>",
      [["unsupported-element", "style"]],
    ],
    [
      "a `foreignObject`",
      '<foreignObject><div onclick="x()">html</div></foreignObject>',
      [["unsupported-element", "foreignObject"]],
    ],
    ["an `image`", '<image href="https://example.com/a.png"/>', [["unsupported-element", "image"]]],
    [
      "an `a`",
      '<a href="https://example.com"><rect width="4"/></a>',
      [["unsupported-element", "a"]],
    ],
    ["`animate`", '<animate attributeName="r" to="8"/>', [["unsupported-element", "animate"]]],
    ["`animateMotion`", '<animateMotion path="M0 0"/>', [["unsupported-element", "animateMotion"]]],
    [
      "`animateTransform`",
      '<animateTransform attributeName="transform" type="rotate"/>',
      [["unsupported-element", "animateTransform"]],
    ],
    ["`set`", '<set attributeName="fill" to="red"/>', [["unsupported-element", "set"]]],
    ["an unknown element", "<sparkle/>", [["unsupported-element", "sparkle"]]],
    [
      "a filter primitive outside the subset",
      "<filter><feTurbulence/></filter>",
      [["unsupported-element", "feTurbulence"]],
    ],
    [
      "an `feImage`, which can load a URL",
      '<filter><feImage href="https://example.com/a.png"/></filter>',
      [["unsupported-element", "feImage"]],
    ],
  ] as const)("%s is removed with its content, with a diagnostic", (_, inside, expected) => {
    const { markup, diagnostics } = importSvg(iconAround(inside));
    expect(markup).toBe(
      inside.startsWith("<filter>") ? KEPT.replace("</path>", "</path><filter></filter>") : KEPT,
    );
    expect(reasons(diagnostics)).toEqual(expected.map((entry) => [...entry]));
  });

  test("an `feDropShadow`, which parse5 reads in lowercase, is kept in SVG's case, as Chrome reads it", () => {
    const kept = `<svg><filter id="f"><feDropShadow dx="1" dy="1" flood-color="#000" stdDeviation="1"></feDropShadow></filter></svg>`;
    for (const written of [kept, kept.replaceAll("feDropShadow", "fedropshadow")]) {
      expect(importSvg(written)).toEqual({ markup: kept, diagnostics: [] });
    }
    expect(isCanonicalSvg(kept)).toBe(true);
    expect(elementsIn(elementsIn(parseSvg(kept))[0])[0]?.name).toBe("feDropShadow");
  });

  test.each([
    ["an `on*` attribute on the root", "", ' onload="alert(1)"', ["svg", "onload"]],
    ["an `on*` attribute inside", '<g onclick="x()"></g>', "", ["g", "onclick"]],
    ["a `class`", '<g class="c"></g>', "", ["g", "class"]],
  ] as const)("%s is removed, with a diagnostic", (_, inside, root, [tag, attribute]) => {
    const { markup, diagnostics } = importSvg(iconAround(inside, root));
    expect(markup).toBe(inside === "" ? KEPT : KEPT.replace("</path>", "</path><g></g>"));
    expect(reasons(diagnostics)).toEqual([["unsupported-attribute", tag, attribute]]);
  });

  test.each([
    ["an outside URL", "https://example.com/sprite.svg#a"],
    ["a `javascript:` URL", "javascript:alert(1)"],
    ["a `data:` URL", "data:image/svg+xml,<svg/>"],
    ["a relative path", "sprite.svg#a"],
    ["an empty fragment", "#"],
    ["a fragment with a backslash", "#a\\b"],
  ])("an `href` to %s is removed, with a diagnostic", (_, href) => {
    for (const attribute of ["href", "xlink:href"]) {
      const { markup, diagnostics } = importSvg(iconAround(`<use ${attribute}="${href}"/>`));
      expect(markup).toBe(KEPT.replace("</path>", "</path><use></use>"));
      expect(reasons(diagnostics)).toEqual([["unsupported-reference", "use", attribute]]);
      expect(diagnostics[0]?.value).toBe(href);
    }
  });

  test.each([
    ["an outside `url()`", "url(https://example.com/p.svg#a)"],
    ["a `url()` in capitals", "URL(https://example.com/p.svg#a)"],
    ["a `url()` after a local one", "url(#a) url(x.svg)"],
    ["a `url()` hidden in a CSS escape", "\\75 rl(https://example.com/p.svg)"],
  ])("%s is removed, with a diagnostic", (_, fill) => {
    const { markup, diagnostics } = importSvg(iconAround(`<rect fill="${fill}" width="4"/>`));
    expect(markup).toBe(KEPT.replace("</path>", '</path><rect width="4"></rect>'));
    expect(reasons(diagnostics)).toEqual([["unsupported-reference", "rect", "fill"]]);
  });

  test.each([
    ["an image set of quoted URLs", "image-set('https://example.com/a.png' 1x)"],
    ["a prefixed image set", "-webkit-image-set('data:image/png;base64,AA' 1x)"],
    ["a `src()`", "src('https://example.com/a.png')"],
    ["a string after a local `url()`", "url(#m) 'x.png'"],
    [
      "an image set between comments",
      "/*url('#a*/image-set(&quot;https://example.com/a.png&quot; 1x)/*')*/",
    ],
    ["a comment", "url(#m) /* x */"],
  ])("%s, which could fetch an image with no `url(`, is removed, with a diagnostic", (_, mask) => {
    const { markup, diagnostics } = importSvg(iconAround(`<rect mask="${mask}" width="4"/>`));
    expect(markup).toBe(KEPT.replace("</path>", '</path><rect width="4"></rect>'));
    expect(reasons(diagnostics)).toEqual([["unsupported-reference", "rect", "mask"]]);
  });

  test.each([
    ["fill", "var(--brand)"],
    ["stroke", "VAR( --brand )"],
    ["stop-color", "var(--brand, #000)"],
    ["stroke-width", "calc(var(--w) * 2)"],
    ["opacity", "Var(--o)"],
  ])(
    "a token in `%s` (`%s`) is removed, with a diagnostic pointing to `currentColor`",
    (attribute, value) => {
      const { markup, diagnostics } = importSvg(
        iconAround(`<rect ${attribute}="${value}" width="4"/>`),
      );
      expect(markup).toBe(KEPT.replace("</path>", '</path><rect width="4"></rect>'));
      expect(reasons(diagnostics)).toEqual([["unsupported-token", "rect", attribute]]);
      expect(diagnostics[0]?.value).toBe(value);
      expect(diagnostics[0]?.message).toContain("currentColor");
      expect(diagnostics[0]?.message).toContain("color: var(--");
    },
  );

  test("a token on the root is removed too; an `id` or `title` that reads `var(` is not a token", () => {
    const { markup, diagnostics } = importSvg(
      `<svg viewBox="0 0 24 24" fill="var(--brand)"><title>var(--brand)</title>` +
        `<linearGradient id="var(--g)"></linearGradient></svg>`,
    );
    expect(markup).toBe(
      `<svg viewBox="0 0 24 24"><title>var(--brand)</title>` +
        `<linearGradient id="var(--g)"></linearGradient></svg>`,
    );
    expect(reasons(diagnostics)).toEqual([["unsupported-token", "svg", "fill"]]);
  });

  test("a local `url()` to an ID that reads `var(` is a reference, not a token", () => {
    const icon =
      `<svg><linearGradient id="var(--g)"></linearGradient>` +
      `<path fill="url('#var(--g)')" stroke="url(&quot;#var(--g)&quot;) none"></path></svg>`;
    const { markup, diagnostics } = importSvg(icon);
    expect(diagnostics).toEqual([]);
    expect(markup).toBe(icon);
  });

  test("text outside a `title` and elements inside a `title` are removed, with a diagnostic", () => {
    const { markup, diagnostics } = importSvg(
      `<svg>stray<g> more </g><title>Hi <b>bold</b>there</title></svg>`,
    );
    expect(markup).toBe("<svg><g></g><title>Hi there</title></svg>");
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-text", "#text"],
      ["unsupported-text", "#text"],
      ["unsupported-element", "b"],
    ]);
  });

  test("what is kept: same-document references, gradients, clips, masks and a title", () => {
    const kept =
      `<svg viewBox="0 0 24 24"><defs><linearGradient gradientTransform="rotate(90)" id="g" spreadMethod="pad">` +
      `<stop offset="0" stop-color="#fff" stop-opacity="0.5"></stop></linearGradient>` +
      `<radialGradient cx="0.5" fr="0" fx="0.5" href="#g" id="r"></radialGradient>` +
      `<clipPath clipPathUnits="userSpaceOnUse" id="c"><rect height="24" width="24"></rect></clipPath>` +
      `<mask id="m" maskContentUnits="userSpaceOnUse" maskUnits="userSpaceOnUse"><ellipse cx="1" cy="1" rx="1" ry="1"></ellipse></mask></defs>` +
      `<g clip-path="url(#c)" mask="url('#m')"><path d="M0 0" fill="url(&quot;#g&quot;) red" fill-rule="evenodd"></path>` +
      `<line x1="0" x2="1" y1="0" y2="1"></line><polyline points="0,0 1,1"></polyline><polygon points="0,0 1,1 1,0"></polygon></g>` +
      `<use href="#g" x="1" y="1"></use><title>Logo &amp; name</title></svg>`;
    expect(importSvg(kept)).toEqual({ markup: kept, diagnostics: [] });
  });

  test("what is kept: a `<use>` of a `<symbol>`, a pattern and a filter", () => {
    const kept =
      `<svg viewBox="0 0 24 24"><defs>` +
      `<symbol id="i" preserveAspectRatio="xMidYMid" viewBox="0 0 16 16"><path d="M0 0h16v16z"></path></symbol>` +
      `<pattern height="4" href="#q" id="p" patternContentUnits="userSpaceOnUse" patternTransform="rotate(45)" ` +
      `patternUnits="userSpaceOnUse" viewBox="0 0 4 4" width="4"><rect height="2" width="2"></rect></pattern>` +
      `<filter color-interpolation-filters="sRGB" filterUnits="userSpaceOnUse" height="24" id="f" primitiveUnits="userSpaceOnUse" width="24" x="0" y="0">` +
      `<feFlood flood-color="#000" flood-opacity="0.2" result="flood"></feFlood>` +
      `<feColorMatrix in="SourceAlpha" result="alpha" type="matrix" values="0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 127 0"></feColorMatrix>` +
      `<feMorphology in="alpha" operator="dilate" radius="1"></feMorphology>` +
      `<feOffset dx="0" dy="2"></feOffset>` +
      `<feGaussianBlur edgeMode="none" stdDeviation="2"></feGaussianBlur>` +
      `<feComposite in2="alpha" k1="0" k2="1" k3="-1" k4="0" operator="arithmetic"></feComposite>` +
      `<feComponentTransfer><feFuncA slope="0.5" type="linear"></feFuncA><feFuncR tableValues="0 1" type="table"></feFuncR>` +
      `<feFuncG amplitude="1" exponent="2" offset="0" type="gamma"></feFuncG><feFuncB intercept="0" type="linear"></feFuncB></feComponentTransfer>` +
      `<feBlend in="SourceGraphic" in2="flood" mode="multiply"></feBlend>` +
      `<feMerge><feMergeNode in="flood"></feMergeNode><feMergeNode in="SourceGraphic"></feMergeNode></feMerge>` +
      `</filter></defs>` +
      `<g filter="url(#f)"><use height="24" href="#i" width="24"></use><rect fill="url(#p)" height="24" width="24"></rect></g></svg>`;
    expect(importSvg(kept)).toEqual({ markup: kept, diagnostics: [] });
    // As an agent writes it: `xlink:href`, lowercase names, whitespace.
    expect(
      importSvg(
        `<svg>\n  <symbol id="i" viewbox="0 0 8 8"><path d="M0 0"/></symbol>\n` +
          `  <use xlink:href="#i" width="8"/>\n</svg>`,
      ),
    ).toEqual({
      markup: `<svg><symbol id="i" viewBox="0 0 8 8"><path d="M0 0"></path></symbol><use href="#i" width="8"></use></svg>`,
      diagnostics: [],
    });
  });

  test.each([
    ["`filter`", "filter"],
    ["`flood-color`", "flood-color"],
  ])("an outside `url()` in %s is removed, with a diagnostic", (_, attribute) => {
    const { markup, diagnostics } = importSvg(
      iconAround(`<rect ${attribute}="url(https://example.com/f.svg#f)" width="4"/>`),
    );
    expect(markup).toBe(KEPT.replace("</path>", '</path><rect width="4"></rect>'));
    expect(reasons(diagnostics)).toEqual([["unsupported-reference", "rect", attribute]]);
  });

  test("a `<use>` of a `<symbol>` and a `filter` reference are scoped like any other", () => {
    const tree = parseSvg(
      `<svg><symbol id="i"></symbol><filter id="f"></filter><use filter="url(#f)" href="#i"></use></svg>`,
    );
    expect(tree).toBeDefined();
    expect(elementsIn(scopeSvgIds(tree!, "p-")).map((child) => child.attributes)).toEqual([
      [["id", "p-i"]],
      [["id", "p-f"]],
      [
        ["filter", "url(#p-f)"],
        ["href", "#p-i"],
      ],
    ]);
  });

  test("an `id` is not CSS: a quote in it is kept, and so are the references to it", () => {
    const kept =
      `<svg><linearGradient id="O'Brien"></linearGradient><use href="#O'Brien"></use>` +
      `<rect fill="url(&quot;#O'Brien&quot;)"></rect></svg>`;
    expect(importSvg(kept)).toEqual({ markup: kept, diagnostics: [] });
  });

  test("`xlink:href` is read as `href`, and loses to an `href` on the same element", () => {
    expect(importSvg(`<svg><use xlink:href="#a"/></svg>`)).toEqual({
      markup: `<svg><use href="#a"></use></svg>`,
      diagnostics: [],
    });
    const both = importSvg(`<svg><use href="#a" xlink:href="#b"/></svg>`);
    expect(both.markup).toBe(`<svg><use href="#a"></use></svg>`);
    expect(reasons(both.diagnostics)).toEqual([["unsupported-attribute", "use", "xlink:href"]]);
  });

  test("a namespace declaration other than the standard ones is removed, with a diagnostic", () => {
    const { markup, diagnostics } = importSvg(
      `<svg xmlns="http://example.com/ns" xmlns:xlink="http://www.w3.org/1999/xlink"></svg>`,
    );
    expect(markup).toBe("<svg></svg>");
    expect(reasons(diagnostics)).toEqual([["unsupported-attribute", "svg", "xmlns"]]);
  });

  test("the diagnostics come in document order, after the root's own", () => {
    const { diagnostics } = importHtml(
      `<svg style="width: 1pt" onload="x()"><g onclick="y()"><script></script></g><image/></svg>`,
      NO_TOKENS,
    );
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-unit", "svg", "style"],
      ["unsupported-attribute", "svg", "onload"],
      ["unsupported-attribute", "g", "onclick"],
      ["unsupported-element", "script"],
      ["unsupported-element", "image"],
    ]);
  });

  test("deeply nested markup does not overflow the call stack", () => {
    const depth = 50_000;
    const html = `<svg>${"<g>".repeat(depth)}<path d="M0 0"/>${"</g>".repeat(depth)}</svg>`;
    const { markup, diagnostics } = importSvg(html);
    expect(diagnostics).toEqual([]);
    expect(markup.length).toBeGreaterThan(depth * 3);
    const tree = parseSvg(markup);
    expect(tree).toBeDefined();
    expect(scopeSvgIds(tree!, "p-").name).toBe("svg");
  });

  test("markup a million elements wide does not overflow the call stack", () => {
    const count = 1_000_000;
    const html = `<svg>${"<x></x>".repeat(count)}</svg>`;
    const sanitized = sanitizeSvgMarkup(html);
    expect(sanitized.ok && sanitized.diagnostics.length).toBe(count);
    expect(importHtml(html, NO_TOKENS).diagnostics).toHaveLength(count);
  }, 60_000);
});

/** The markup kept of `<path d="M0 0" …>`, written with `attributes`, and the diagnostics. */
const styledPath = (attributes: string) => importSvg(`<svg><path d="M0 0" ${attributes}/></svg>`);
const path = (attributes: string) => `<svg><path d="M0 0"${attributes}></path></svg>`;

describe("sanitizer: a `style` inside the svg", () => {
  test("its declarations become presentation attributes, silently (Paper's `opacity: .35`)", () => {
    expect(styledPath(`style="opacity: .35"`)).toEqual({
      markup: path(` opacity=".35"`),
      diagnostics: [],
    });
    expect(
      styledPath(`style="FILL: Red ; stroke:#000;stroke-width : 2px;fill-rule: evenodd;"`),
    ).toEqual({
      markup: path(` fill="Red" fill-rule="evenodd" stroke="#000" stroke-width="2px"`),
      diagnostics: [],
    });
    expect(
      importSvg(
        `<svg><linearGradient id="g"><stop offset="0" style="stop-color: #fff; stop-opacity: .5"/></linearGradient>` +
          `<filter id="f"><feFlood style="flood-color: red; flood-opacity: 0.5"/></filter>` +
          `<rect style="fill: url('#g'); filter: url(#f); clip-path: url(#c); mask: url(#m)"/></svg>`,
      ),
    ).toEqual({
      markup:
        `<svg><linearGradient id="g"><stop offset="0" stop-color="#fff" stop-opacity=".5"></stop></linearGradient>` +
        `<filter id="f"><feFlood flood-color="red" flood-opacity="0.5"></feFlood></filter>` +
        `<rect clip-path="url(#c)" fill="url('#g')" filter="url(#f)" mask="url(#m)"></rect></svg>`,
      diagnostics: [],
    });
  });

  test("it wins over an attribute of the same name, as in CSS; the last declaration wins", () => {
    expect(styledPath(`opacity="0.5" style="opacity: .35"`).markup).toBe(path(` opacity=".35"`));
    expect(styledPath(`style="opacity: .35" opacity="0.5"`).markup).toBe(path(` opacity=".35"`));
    expect(styledPath(`style="fill: red; fill: blue" fill="green"`).markup).toBe(
      path(` fill="blue"`),
    );
    expect(styledPath(`style="fill: red !important"`)).toEqual({
      markup: path(` fill="red"`),
      diagnostics: [],
    });
  });

  test("an `!important` declaration wins over a later one that is not, as in CSS", () => {
    expect(styledPath(`style="fill: red !important; fill: blue"`).markup).toBe(path(` fill="red"`));
    expect(styledPath(`style="fill: red !important; fill: blue !important"`).markup).toBe(
      path(` fill="blue"`),
    );
    expect(styledPath(`style="fill: red; fill: blue !important; fill: green"`).markup).toBe(
      path(` fill="blue"`),
    );
  });

  test("a value the property's grammar refuses is dropped with a diagnostic: the attribute stays, as in CSS", () => {
    const { markup, diagnostics } = styledPath(
      `opacity=".35" fill="blue" style="opacity: banana; fill: red; fill: 12px; stroke-width: red"`,
    );
    expect(markup).toBe(path(` fill="red" opacity=".35"`));
    expect(diagnostics.map(({ reason, value }) => [reason, value])).toEqual([
      ["unsupported-attribute", "opacity: banana"],
      ["unsupported-attribute", "fill: 12px"],
      ["unsupported-attribute", "stroke-width: red"],
    ]);
    expect(diagnostics[0]?.message).toContain("not a valid value");
    // What exported icons write is valid.
    expect(
      styledPath(
        `style="fill: url('#g') none; stroke: currentColor; stroke-dasharray: 1,2; stroke-width: 0.26458332; ` +
          `opacity: 35%; filter: drop-shadow(0 0 2px red); clip-path: circle(50% at 50% 50%); ` +
          `color-interpolation-filters: linearRGB; stroke-linejoin: round; fill-opacity: inherit"`,
      ).diagnostics,
    ).toEqual([]);
  });

  test("a declaration it cannot keep is dropped with a diagnostic; the others and the attributes stay", () => {
    const { markup, diagnostics } = styledPath(
      `fill="blue" stroke="#111" style="paint-order: stroke; fill: url(https://example.com/p.svg#a); ` +
        `opacity: .5; stroke: var(--brand); transform: rotate(45deg); stroke-width: 1\\30 px; ` +
        `d: path('M0 0'); stroke-linecap: round"`,
    );
    expect(markup).toBe(path(` fill="blue" opacity=".5" stroke="#111" stroke-linecap="round"`));
    expect(
      diagnostics.map(({ reason, tag, attribute, value }) => [reason, tag, attribute, value]),
    ).toEqual([
      ["unsupported-attribute", "path", "style", "paint-order: stroke"],
      ["unsupported-reference", "path", "style", "fill: url(https://example.com/p.svg#a)"],
      ["unsupported-token", "path", "style", "stroke: var(--brand)"],
      ["unsupported-attribute", "path", "style", "transform: rotate(45deg)"],
      ["unsupported-reference", "path", "style", "stroke-width: 1\\30 px"],
      ["unsupported-attribute", "path", "style", "d: path('M0 0')"],
    ]);
    expect(diagnostics[0]?.message).toContain("`paint-order`");
    expect(diagnostics[2]?.message).toContain("currentColor");
  });

  test("what cannot be read is dropped with a diagnostic, and reading goes on", () => {
    const { markup, diagnostics } = styledPath(`style="fill:; opacity: 1; /* fill: red"`);
    expect(markup).toBe(path(` opacity="1"`));
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-attribute", "path", "style"],
      ["unsupported-attribute", "path", "style"],
    ]);
    expect(styledPath(`style=""`)).toEqual({ markup: path(""), diagnostics: [] });
  });

  test("the root's `style` stays the node's styles, never presentation attributes", () => {
    const { nodes, diagnostics } = importHtml(
      `<svg style="color: red; opacity: 0.5"><path d="M0 0" style="opacity: .35"/></svg>`,
      NO_TOKENS,
    );
    expect(diagnostics).toEqual([]);
    expect(nodes[0]).toMatchObject({
      styles: { color: "red", opacity: "0.5" },
      markup: path(` opacity=".35"`),
    });
    const sanitized = sanitizeSvgMarkup(`<svg style="opacity: 0.5"></svg>`);
    expect(sanitized.ok && sanitized.markup).toBe("<svg></svg>");
    expect(sanitized.ok && reasons(sanitized.diagnostics)).toEqual([
      ["unsupported-attribute", "svg", "style"],
    ]);
  });
});

/** What sanitized markup never holds: a script, a handler, an outside reference, a `style`. */
const assertInert = (tree: SvgElement, written: string) => {
  const stack = [tree];
  for (let element = stack.pop(); element !== undefined; element = stack.pop()) {
    expect(
      ["script", "style", "foreignObject", "feImage", "image", "a", "textPath"],
      written,
    ).not.toContain(element.name);
    for (const [name, value] of element.attributes) {
      expect(name, written).not.toMatch(/^on|^style$/i);
      if (name === "href") expect(value, written).toMatch(/^#/);
      else if (name === "xml:space") expect(value, written).toMatch(/^(?:preserve|default)$/);
      // Names and commas: with its strings away, nothing is left that could be a function.
      else if (name === "font-family") {
        expect(value, written).not.toMatch(/url\(|var\(|\\|\/\*/i);
        expect(value.replaceAll(/"[^"]*"|'[^']*'/g, ""), written).toMatch(/^[^()"'@;:]*$/);
      } else if (name !== "id") {
        const outside = value.replaceAll(/url\(\s*(?:"#[^"]+"|'#[^']+'|#[^\s"'()]+)\s*\)/gi, "");
        expect(value, written).not.toContain("/*");
        expect(outside, written).not.toMatch(/url\(|\\|["']|var\(/i);
      }
    }
    for (const [i, child] of element.children.entries()) {
      if (typeof child !== "string") {
        stack.push(child);
        continue;
      }
      expect(["title", "text", "tspan"], written).toContain(element.name);
      expect(child, written).not.toBe("");
      expect(typeof element.children[i + 1], written).not.toBe("string");
    }
  }
};

describe("sanitizer: canonical form", () => {
  test("attributes are sorted, double-quoted and escaped; names take SVG's case; no whitespace", () => {
    const written = [
      `<SVG VIEWBOX='0 0 8 8' Fill=currentColor>`,
      `  <LINEARGRADIENT ID="a&amp;b" GRADIENTUNITS="userSpaceOnUse"/>`,
      `  <PATH D="M0 0" STROKE='url("#a&amp;b") <c>d'/>`,
      `  <!-- a comment -->`,
      `</SVG>`,
    ].join("\n");
    expect(importSvg(written)).toEqual({
      markup:
        `<svg fill="currentColor" viewBox="0 0 8 8"><linearGradient gradientUnits="userSpaceOnUse" id="a&amp;b"></linearGradient>` +
        `<path d="M0 0" stroke="url(&quot;#a&amp;b&quot;) &lt;c&gt;d"></path></svg>`,
      diagnostics: [],
    });
  });

  test("a carriage return written as a character reference stays one, escaped", () => {
    // Written as is, the next parse would read it as a line feed: never a fixed point.
    const markup = `<svg><path d="M0&#13;0"></path><title>A&#13;B</title></svg>`;
    expect(importSvg(`<svg><path d="M0&#13;0"/><title>A&#xD;B</title></svg>`)).toEqual({
      markup,
      diagnostics: [],
    });
    expect(isCanonicalSvg(markup)).toBe(true);
    expect(elementsIn(parseSvg(markup)).map((child) => child.children)).toEqual([[], ["A\rB"]]);
  });

  test("the same icon written two ways serializes the same way", () => {
    const a = importSvg(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" fill="none"><path d="M1 1"/></svg>`,
    );
    const b = importSvg(`<svg fill="none"\n viewBox="0 0 8 8">\n  <path d="M1 1"></path>\n</svg>`);
    expect(a.markup).toBe(b.markup);
  });

  test("sanitizing sanitized markup changes nothing (random markup)", () => {
    const PIECES = [
      "<svg>",
      "</svg>",
      '<svg viewBox="0 0 8 8" onload="x()" style="color: red" data-od-name="n">',
      "<g>",
      "</g>",
      '<g transform="rotate(45)" CLASS="c">',
      '<path d="M0 0 L1\r\n1" fill="url(#a)"/>',
      "<path d='M1 1' stroke=\"a&amp;b\">",
      "</path>",
      '<linearGradient id="a"><stop offset="0" stop-color="red"/></linearGradient>',
      '<use xlink:href="#a" href="https://x"/>',
      "<title>",
      "</title>",
      "<b>",
      "<script>",
      "</script>",
      "<style>",
      "<foreignObject>",
      "<p>",
      "<!--",
      "-->",
      "text &amp; more",
      " ",
      "\n",
      "\u0000",
      "<",
      ">",
      '"',
      " é🎨",
      "&lt;",
      "&#13;",
      '<path d="M0&#13;0"/>',
      '<symbol id="s" viewBox="0 0 8 8">',
      "</symbol>",
      '<use href="#s" style="fill: red; stroke: url(http://x); opacity: .5"/>',
      '<pattern id="p" patternUnits="userSpaceOnUse" style="opacity: var(--o)">',
      "</pattern>",
      '<filter id="f"><feFlood flood-color="red"/><feGaussianBlur stdDeviation="2" in="SourceGraphic"/>',
      "</filter>",
      '<feImage href="https://example.com/a.png" xlink:href="#a"/>',
      "<feDropShadow dx='1'/>",
      '<rect filter="url(#f) url(x.svg)" style="filter: url(#f); fill: url(&quot;javascript:x&quot;)"/>',
      ' style="fill: red; stroke: blue"',
      "style='opacity: .35; d: path(\"M0 0\")'",
      '<g style="fill: red; /* x */ stroke: \\75 rl(x)">',
      '<text x="1" y="2" font-family="\'Open Sans\', serif" font-size="12">',
      "</text>",
      '<text xml:space="preserve" style="white-space: pre; font-family: Inter; letter-spacing: 2">',
      "<tspan>",
      '<tspan dx="1" xml:space="default" style="font: 12px url(x); font-weight: bold">',
      "</tspan>",
      '<g xml:space="preserve" font-family="url(https://x/f.woff)" text-anchor="middle">',
      '<text font-family="url(#a), &quot;url(x)&quot;" font-size="var(--s)">',
      '<text font-family=\'"a&quot;, src("x")\' style=\'font-family: "</text><script>"\'>',
      '<textPath href="#a">',
      "</textPath>",
      ' font-family="x" ',
      "  a\n\t b ",
    ];
    const rng = seededRandom(51);
    let checked = 0;
    for (let round = 0; round < 3000; round++) {
      let markup = round % 2 === 0 ? "<svg>" : "<svg><text>";
      const length = Math.floor(rng() * 24);
      for (let i = 0; i < length; i++) markup += PIECES[Math.floor(rng() * PIECES.length)];
      const first = sanitizeSvgMarkup(markup);
      if (!first.ok) continue;
      const second = sanitizeSvgMarkup(first.markup);
      expect(second, markup).toEqual({
        ok: true,
        tree: first.tree,
        markup: first.markup,
        diagnostics: [],
      });
      expect(isCanonicalSvg(first.markup), markup).toBe(true);
      assertInert(first.tree, markup);
      checked++;
    }
    expect(checked).toBeGreaterThan(2500);
  });

  test("`sanitizeSvgMarkup` reports what lies outside the svg, and fails with no svg", () => {
    const result = sanitizeSvgMarkup(
      `<!-- c --> <p>x</p><svg style="color: red"></svg> tail <svg></svg>`,
    );
    expect(result).toMatchObject({ ok: true, markup: "<svg></svg>" });
    expect(result.ok && reasons(result.diagnostics)).toEqual([
      ["unsupported-element", "p"],
      ["unsupported-attribute", "svg", "style"],
      ["unsupported-text", "#text"],
      ["unsupported-element", "svg"],
    ]);
    expect(
      result.ok && result.diagnostics.map((diagnostic) => diagnostic.message.split(":")[0]),
    ).toEqual([
      "`<p>` is outside the `<svg>` element",
      "The root's `style` is the node's own styles, not part of the markup",
      "Text outside a `<text>` or a `title` is not rendered in an svg",
      "Only one `<svg>` element is kept",
    ]);
    const after = sanitizeSvgMarkup(`<svg></svg><div>x</div>`);
    expect(after.ok && after.diagnostics.map((diagnostic) => diagnostic.message)).toEqual([
      "`<div>` is outside the `<svg>` element: dropped with its content.",
    ]);
    for (const markup of ["", "  ", "<div><svg></svg></div>", "<path/>", "<math></math>"]) {
      expect(sanitizeSvgMarkup(markup)).toMatchObject({ ok: false, reason: "no-svg" });
    }
  });

  test.each([...Object.values(SVG_ICONS), ...HOSTILE_SVGS])(
    "the generators' markup sanitizes to canonical markup: %s",
    (markup) => {
      const sanitized = sanitizeSvgMarkup(markup);
      expect(sanitized.ok && isCanonicalSvg(sanitized.markup)).toBe(true);
    },
  );
});

/** SVGs with lettering as tools export them, and what of them is not kept. */
const LETTERED: Record<string, { source: string; markup: string }> = {
  Figma: {
    source:
      `<svg width="120" height="40" viewBox="0 0 120 40" fill="none" xmlns="http://www.w3.org/2000/svg">` +
      `<text fill="black" xml:space="preserve" style="white-space: pre" font-family="Open Sans" font-size="16" ` +
      `font-weight="600" letter-spacing="0em"><tspan x="0" y="15.3182">Hello &amp;  you</tspan></text></svg>`,
    markup:
      `<svg fill="none" height="40" viewBox="0 0 120 40" width="120">` +
      `<text fill="black" font-family="Open Sans" font-size="16" font-weight="600" letter-spacing="0em" ` +
      `xml:space="preserve"><tspan x="0" y="15.3182">Hello &amp;  you</tspan></text></svg>`,
  },
  Illustrator: {
    source:
      `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ` +
      `viewBox="0 0 90 30" xml:space="preserve">\n<text transform="matrix(1 0 0 1 5 20)">` +
      `<tspan x="0" y="0" style="font-family:'Open Sans'; font-size:12px;">One</tspan>` +
      `<tspan x="0" y="14" style="font-family:'Open Sans'; font-style:italic; font-size:12px;">Two</tspan></text>\n</svg>`,
    markup:
      `<svg viewBox="0 0 90 30"><text transform="matrix(1 0 0 1 5 20)">` +
      `<tspan font-family="'Open Sans'" font-size="12px" x="0" y="0">One</tspan>` +
      `<tspan font-family="'Open Sans'" font-size="12px" font-style="italic" x="0" y="14">Two</tspan></text></svg>`,
  },
  "a badge": {
    source:
      `<svg xmlns="http://www.w3.org/2000/svg" width="90" height="20">` +
      `<g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" font-size="110">` +
      `<text x="315" y="150" fill="#010101" fill-opacity=".3" transform="scale(.1)">build</text></g></svg>`,
    markup:
      `<svg height="20" width="90"><g fill="#fff" font-family="Verdana,Geneva,DejaVu Sans,sans-serif" ` +
      `font-size="110" text-anchor="middle"><text fill="#010101" fill-opacity=".3" transform="scale(.1)" ` +
      `x="315" y="150">build</text></g></svg>`,
  },
};

/** The markup and the diagnostics of a text with these attributes. */
const text = (attributes: string) => importSvg(`<svg><text ${attributes}>a</text></svg>`);
const quoted = (value: string) => value.replaceAll('"', "&quot;");
/** Two parts of a text, `space` before each. */
const spaced = (space: string) =>
  `${space}<tspan>a </tspan>${space}<tspan xml:space="preserve"> </tspan>`;

describe("text", () => {
  test.each(Object.entries(LETTERED))(
    "the lettering of an SVG from %s is kept, with no diagnostic",
    (_, { source, markup }) => {
      expect(importSvg(source)).toEqual({ markup, diagnostics: [] });
      expect(isCanonicalSvg(markup)).toBe(true);
    },
  );

  test("text and parts of text keep their order, and the text is escaped as a title's", () => {
    const markup = `<svg><text>a &lt;<tspan>b<tspan>&amp;</tspan></tspan>c&#13;<title>T</title> "d"</text></svg>`;
    expect(importSvg(markup)).toEqual({ markup, diagnostics: [] });
    expect(parseSvg(markup)?.children).toEqual([
      {
        name: "text",
        attributes: [],
        children: [
          "a <",
          {
            name: "tspan",
            attributes: [],
            children: ["b", { name: "tspan", attributes: [], children: ["&"] }],
          },
          "c\r",
          { name: "title", attributes: [], children: ["T"] },
          ' "d"',
        ],
      },
    ]);
  });

  test("white space stays as written: what Chrome makes of it depends on what is around", () => {
    const markup = `<svg><text>\n  <tspan>a</tspan>\n\t<tspan> b  c </tspan>\n</text></svg>`;
    expect(importSvg(markup)).toEqual({ markup, diagnostics: [] });
  });

  test("what is around something dropped is one text, as the next parse reads it", () => {
    const { markup, diagnostics } = importSvg(
      `<svg><text>a<!-- x --> b <a href="https://x">link</a><textPath href="#p">on a path</textPath>c</text></svg>`,
    );
    expect(markup).toBe("<svg><text>a b c</text></svg>");
    expect(parseSvg(markup)?.children).toEqual([
      { name: "text", attributes: [], children: ["a b c"] },
    ]);
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-element", "a"],
      ["unsupported-element", "textPath"],
    ]);
  });

  test("a `tspan` outside a `text`, which nothing draws, is dropped; so is text in a shape", () => {
    const { markup, diagnostics } = importSvg(
      `<svg><tspan>a</tspan><text>b<g>c<tspan>d</tspan></g></text></svg>`,
    );
    expect(markup).toBe("<svg><text>b<g></g></text></svg>");
    expect(reasons(diagnostics)).toEqual([
      ["unsupported-element", "tspan"],
      ["unsupported-text", "#text"],
      ["unsupported-element", "tspan"],
    ]);
    expect(diagnostics[0]?.message).toContain("only inside a `<text>`");
  });

  test("`xml:space` and the `white-space` of a style are one attribute, the style's first", () => {
    for (const value of ["pre", "PRE", "pre-wrap", "break-spaces"]) {
      expect(text(`style="white-space: ${value}"`)).toEqual({
        markup: `<svg><text xml:space="preserve">a</text></svg>`,
        diagnostics: [],
      });
    }
    for (const value of ["normal", "nowrap", "pre-line"]) {
      expect(text(`xml:space="preserve" style="white-space: ${value}"`)).toEqual({
        markup: `<svg><text xml:space="default">a</text></svg>`,
        diagnostics: [],
      });
    }
    expect(text(`xml:space="other"`).markup).toBe(`<svg><text xml:space="default">a</text></svg>`);
    for (const value of ["constructor", "inherit"]) {
      const { markup, diagnostics } = text(`style="white-space: ${value}"`);
      expect(markup).toBe("<svg><text>a</text></svg>");
      expect(reasons(diagnostics)).toEqual([["unsupported-attribute", "text", "style"]]);
    }
  });

  test("a text that is only white space is left out where Chrome draws none: under `pre-wrap`", () => {
    for (const value of ["pre-wrap", "break-spaces"]) {
      const source = `<svg><text style="white-space: ${value}">${spaced("\n ")}</text></svg>`;
      expect(importSvg(source)).toEqual({
        markup: `<svg><text xml:space="preserve">${spaced("")}</text></svg>`,
        diagnostics: [],
      });
    }
  });

  test("`xml:space` outside a text changes nothing drawn: left out with no diagnostic", () => {
    expect(importSvg(`<svg xml:space="preserve"><g xml:space="preserve"></g></svg>`)).toEqual({
      markup: "<svg><g></g></svg>",
      diagnostics: [],
    });
  });

  test("every text property is kept, as an attribute and in a `style`", () => {
    const values = [
      ["dominant-baseline", "central"],
      ["font-family", `"Open Sans", 'A, B', Arial, sans-serif`],
      ["font-size", "12px"],
      ["font-style", "italic"],
      ["font-weight", "600"],
      ["letter-spacing", "-0.01em"],
      ["text-anchor", "middle"],
    ] as const;
    const attributes = values.map(([name, value]) => ` ${name}="${quoted(value)}"`).join("");
    const markup = `<svg><text${attributes}>a</text></svg>`;
    expect(importSvg(markup)).toEqual({ markup, diagnostics: [] });
    const style = values.map(([name, value]) => `${name}: ${quoted(value)}`).join("; ");
    expect(importSvg(`<svg><text style="${style}">a</text></svg>`)).toEqual({
      markup,
      diagnostics: [],
    });
  });

  test("a size with no unit in a `style` is one, as Chrome reads it in an svg", () => {
    expect(text(`style="font-size: 12; letter-spacing: -.5"`)).toEqual({
      markup: `<svg><text font-size="12" letter-spacing="-.5">a</text></svg>`,
      diagnostics: [],
    });
    expect(reasons(text(`style="font-size: -4"`).diagnostics)).toEqual([
      ["unsupported-attribute", "text", "style"],
    ]);
  });

  test.each([
    ["an outside `url()`", "url(https://example.com/f.woff2)", "unsupported-reference"],
    ["a local `url()`", "url(#a)", "unsupported-reference"],
    ["a `url()` in a name", "'url(#a)'", "unsupported-reference"],
    ["a `url()` after a name", "Inter, URL(x)", "unsupported-reference"],
    ["a CSS escape", "\\75 rl(x)", "unsupported-reference"],
    ["a CSS comment", "Inter/* x */", "unsupported-reference"],
    ["a token", "var(--font), serif", "unsupported-token"],
    ["a function that fetches a string", "src('https://example.com/f')", "unsupported-attribute"],
    ["an image set", "image-set('a.png' 1x)", "unsupported-attribute"],
    ["a name that needs quotes", "Press Start 2P", "unsupported-attribute"],
    ["a list with a keyword in it", "Inter, inherit", "unsupported-attribute"],
    ["nothing", "", "unsupported-attribute"],
  ] as const)("a `font-family` with %s is dropped, with a diagnostic", (_, value, reason) => {
    const attribute = importSvg(`<svg><text font-family="${value}">a</text></svg>`);
    const style = importSvg(`<svg><text style="font-family: ${value}">a</text></svg>`);
    expect(attribute.markup).toBe("<svg><text>a</text></svg>");
    expect(style.markup).toBe("<svg><text>a</text></svg>");
    expect(reasons(attribute.diagnostics)).toEqual([[reason, "text", "font-family"]]);
    expect(style.diagnostics).toHaveLength(1);
  });

  test("the families of an icon are read from its attributes, not from what its text says", () => {
    const { nodes } = importHtml(
      `<svg font-family="Inter" style="font-family: Karla"><g font-family="inherit"></g>` +
        `<text font-family="&quot;A &amp; B&quot;, serif">x font-family="Lora"</text>` +
        `<title> font-family="Lora"</title><text style="font-family: 'Open Sans'">y</text>` +
        `<text font-family="Inter">z</text></svg>`,
      NO_TOKENS,
    );
    expect(nodeFontFamilies({ ...nodes[0], name: null } as unknown as SvgNode)).toEqual([
      "Karla",
      "Inter",
      `"A & B", serif`,
      "'Open Sans'",
    ]);
  });

  test("an icon with no text names no family: nothing in it is drawn with one", () => {
    const { nodes } = importHtml(
      `<svg font-family="Inter"><path style="font-family: 'Myriad Pro'" d="M0 0"/><title>x</title></svg>`,
      NO_TOKENS,
    );
    expect(nodeFontFamilies({ ...nodes[0], name: null } as unknown as SvgNode)).toEqual([]);
  });

  test("a text property no node style holds is kept from the root's `style`; the rest is the node's", () => {
    const style = "text-anchor: middle; color: red; dominant-baseline: central !important";
    const { nodes, diagnostics } = importHtml(
      `<svg style="${style}"><text>a</text></svg>`,
      NO_TOKENS,
    );
    const markup = `<svg dominant-baseline="central" text-anchor="middle"><text>a</text></svg>`;
    expect(diagnostics).toEqual([]);
    expect(nodes[0]).toMatchObject({ styles: { color: "red" }, markup });
    // `setSvg` reads no node style: it keeps those, and says that the others are left out.
    const alone = sanitizeSvgMarkup(`<svg style="${style}"><text>a</text></svg>`);
    expect(alone.ok && [alone.markup, reasons(alone.diagnostics)]).toEqual([
      markup,
      [["unsupported-attribute", "svg", "style"]],
    ]);
    const only = sanitizeSvgMarkup(`<svg style="text-anchor: middle"></svg>`);
    expect(only.ok && only.diagnostics).toEqual([]);
    for (const value of ["bogus", "var(--a)", "url(https://x)"]) {
      const refused = importSvg(`<svg style="text-anchor: ${value}"></svg>`);
      expect(refused.markup).toBe("<svg></svg>");
      expect(refused.diagnostics).toHaveLength(1);
    }
  });

  test("a lettered icon is saved, reopened and exported, its IDs scoped", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), LETTERED.Figma?.source);
    const opened = openDocument(serializeDocument(w.doc));
    expect(opened).toMatchObject({ ok: true, document: { nodes: w.doc.nodes } });
    const exported = exportHtml(w.doc, icon);
    expect(exported.ok && exported.html).toContain(`xml:space="preserve"><tspan x="0"`);
    const tree = parseSvg(`<svg><text fill="url(#g)" id="t">a<tspan>b</tspan></text></svg>`);
    expect(scopeSvgIds(tree as SvgElement, "p-").children).toEqual([
      {
        name: "text",
        attributes: [
          ["fill", "url(#p-g)"],
          ["id", "p-t"],
        ],
        children: ["a", { name: "tspan", attributes: [], children: ["b"] }],
      },
    ]);
  });
});

describe("scoped IDs", () => {
  test("`parseSvg` only reads canonical markup", () => {
    expect(elementsIn(parseSvg(`<svg><path d="M0 0"></path></svg>`))[0]?.name).toBe("path");
    expect(parseSvg(`<svg><path d="M0 0"/></svg>`)).toBeUndefined();
    expect(parseSvg(`<svg onload="x()"></svg>`)).toBeUndefined();
  });

  test("IDs and every reference to them get the prefix; a dangling reference does too", () => {
    const canonical = sanitizeSvgMarkup(
      `<svg><defs><linearGradient id="g"></linearGradient></defs>` +
        `<rect fill="url(#g)" stroke="url('#g') red" clip-path="url( &quot;#nope&quot; )"></rect>` +
        `<use href="#g"></use><use href="#missing"></use></svg>`,
    );
    expect(canonical.ok).toBe(true);
    if (!canonical.ok) return;
    const scoped = scopeSvgIds(canonical.tree, "od-1-a-");
    expect(elementsIn(scoped).map((child) => child.attributes)).toEqual([
      [],
      [
        ["clip-path", 'url( "#od-1-a-nope" )'],
        ["fill", "url(#od-1-a-g)"],
        ["stroke", "url('#od-1-a-g') red"],
      ],
      [["href", "#od-1-a-g"]],
      [["href", "#od-1-a-missing"]],
    ]);
    expect(elementsIn(elementsIn(scoped)[0])[0]?.attributes).toEqual([["id", "od-1-a-g"]]);
    // A prefix is taken as written, `$` included.
    expect(elementsIn(scopeSvgIds(canonical.tree, "$1$&-"))[1]?.attributes[1]).toEqual([
      "fill",
      "url(#$1$&-g)",
    ]);
    // The stored tree is left as it was.
    expect(elementsIn(elementsIn(canonical.tree)[0])[0]?.attributes).toEqual([["id", "g"]]);
  });
});

describe("Svg node: import, export, commands", () => {
  test("the root's `style` and `data-od-*` are the node's; the rest of the root is markup", () => {
    const { nodes, diagnostics } = importHtml(
      `<svg data-od-name="Send icon" data-od-hidden="true" style="width: 16px; color: #3366ff" ` +
        `viewBox="0 0 24 24" fill="none" stroke="currentColor"><path d="M5 12h14"/></svg>`,
      NO_TOKENS,
    );
    expect(diagnostics).toEqual([]);
    expect(nodes).toEqual([
      {
        type: "Svg",
        tag: "svg",
        name: "Send icon",
        styles: { width: "16px", color: "#3366ff" },
        hidden: true,
        locked: false,
        markup: `<svg fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M5 12h14"></path></svg>`,
        children: [],
      },
    ]);
  });

  test("`data-od-type` must be `Svg` on an `svg`, and is only for one", () => {
    const onSvg = importHtml(`<svg data-od-type="Frame"></svg>`, NO_TOKENS);
    expect(onSvg.nodes[0]?.type).toBe("Svg");
    expect(reasons(onSvg.diagnostics)).toEqual([["invalid-type", "svg", "data-od-type"]]);
    const elsewhere = importHtml(`<div data-od-type="Svg"></div>`, NO_TOKENS);
    expect(elsewhere.nodes[0]?.type).toBe("Frame");
    expect(reasons(elsewhere.diagnostics)).toEqual([["invalid-type", "div", "data-od-type"]]);
  });

  test("an svg sits in a `p` and keeps the spaces around it, like an inline element", () => {
    const { nodes, diagnostics } = importHtml(`<p>Pay ${SVG_ICONS.fill} now</p>`, NO_TOKENS);
    expect(diagnostics).toEqual([]);
    expect(nodes[0]?.children.map((child) => child.text ?? child.type)).toEqual([
      "Pay ",
      "Svg",
      " now",
    ]);
  });

  test("the export writes the node's attributes, then the markup's root attributes, then `style`", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const icon = w.svg(
      board,
      `<svg data-od-name='Arrow "big"' data-od-locked="true" style="color: red" viewBox="0 0 8 8"><path d="M0 0"/></svg>`,
    );
    expect(exportHtml(w.doc, icon)).toEqual({
      ok: true,
      html:
        `<svg data-od-type="Svg" data-od-name="Arrow &quot;big&quot;" data-od-locked="true" ` +
        `viewBox="0 0 8 8" style="color: red"><path d="M0 0"></path></svg>`,
    });
    const exported = exportHtml(w.doc, board);
    if (!exported.ok) throw new Error(exported.message);
    const reimported = importHtml(exported.html, NO_TOKENS);
    expect(reimported.diagnostics).toEqual([]);
    expect(reimported.nodes[0]?.children[0]).toMatchObject({
      type: "Svg",
      name: 'Arrow "big"',
      locked: true,
      markup: (w.doc.nodes[icon] as SvgNode).markup,
    });
  });

  test("an Svg is a leaf: nothing goes under it, and it has no text", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const icon = w.svg(board);
    const other = w.frame(board);
    w.rejected("insertHtml", { parent: icon, html: "<span>x</span>" }, "rejected");
    w.rejected("moveNodes", { nodeIds: [other], parent: icon }, "rejected");
    w.rejected("createNode", { parent: icon, type: "Frame", tag: "div", name: "x" }, "rejected");
    w.rejected("setText", { nodeId: icon, text: "x" }, "rejected");
    w.rejected("setImageSource", { nodeId: icon, src: "asset://" + "0".repeat(64) }, "rejected");
  });

  test("`setSvg` sanitizes the new markup and reports what it drops", () => {
    const w = workspace();
    const icon = w.svg(
      w.frame(w.page()),
      `<svg style="color: red" viewBox="0 0 8 8"><path d="M0 0"/></svg>`,
    );
    // `ok` also checks that the inverse gives back the document from before.
    const { output, patches } = w.ok<{ diagnostics: ImportDiagnostic[] }>("setSvg", {
      nodeId: icon,
      markup: `<svg viewBox="0 0 16 16" style="width: 4px" onload="x()"><script>x()</script><circle r="4"/></svg>`,
    });
    const markup = `<svg viewBox="0 0 16 16"><circle r="4"></circle></svg>`;
    expect(patches).toEqual([{ op: "update", path: ["nodes", icon, "markup"], value: markup }]);
    expect(reasons(output.diagnostics)).toEqual([
      ["unsupported-attribute", "svg", "style"],
      ["unsupported-attribute", "svg", "onload"],
      ["unsupported-element", "script"],
    ]);
    // The node's styles stay: a root `style` in the markup does not reach them.
    expect(w.doc.nodes[icon]).toMatchObject({ styles: { color: "red" }, markup });
    expect(w.ok("setSvg", { nodeId: icon, markup }).patches).toEqual([]);
  });

  test("markup holding a carriage return is saved and reopened", () => {
    const w = workspace();
    const markup = `<svg><path d="M0&#13;0"></path><title>A&#13;B</title></svg>`;
    const icon = w.svg(w.frame(w.page()), markup);
    expect(w.doc.nodes[icon]).toMatchObject({ markup });
    expect(w.ok("setSvg", { nodeId: icon, markup: SVG_ICONS.fill }).patches).toHaveLength(1);
    expect(w.ok("setSvg", { nodeId: icon, markup }).output).toEqual({ diagnostics: [] });
    const opened = openDocument(serializeDocument(w.doc));
    expect(opened.ok && opened.document.nodes[icon]).toMatchObject({ markup });
  });

  test("a symbol, a pattern, a filter and a converted `style` are saved, reopened and exported", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const icons = (["symbol", "pattern", "filter", "styled"] as const).map((name) =>
      w.svg(board, SVG_ICONS[name]),
    );
    expect(validateDocument(w.doc).ok).toBe(true);
    const opened = openDocument(serializeDocument(w.doc));
    expect(opened).toMatchObject({ ok: true, document: w.doc });
    const exported = exportHtml(w.doc, board);
    if (!exported.ok) throw new Error(exported.message);
    const reimported = importHtml(exported.html, NO_TOKENS);
    expect(reimported.diagnostics).toEqual([]);
    expect(reimported.nodes[0]?.children.map((child) => child.markup)).toEqual(
      icons.map((id) => (w.doc.nodes[id] as SvgNode).markup),
    );
    expect((w.doc.nodes[icons[3] as string] as SvgNode).markup).toBe(
      `<svg viewBox="0 0 16 16"><rect fill="#ff00ff" height="16" stroke-width=".5" width="16"></rect></svg>`,
    );
  });

  test("`setSvg` refuses markup with no svg, another type of node and an unknown node", () => {
    const w = workspace();
    const board = w.frame(w.page());
    const icon = w.svg(board);
    w.rejected("setSvg", { nodeId: icon, markup: "<div></div>" }, "rejected");
    w.rejected("setSvg", { nodeId: board, markup: SVG_ICONS.fill }, "rejected");
    w.rejected("setSvg", { nodeId: "zz-unknown", markup: SVG_ICONS.fill }, "rejected");
    w.rejected("setSvg", { nodeId: icon, markup: 1 }, "invalid-input");
    w.rejected("setSvg", { nodeId: icon }, "invalid-input");
  });

  test("`setSvg` drops a token in the markup: the token stays deletable and unused", () => {
    const w = workspace();
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.fill);
    const { output } = w.ok<{ diagnostics: ImportDiagnostic[] }>("setSvg", {
      nodeId: icon,
      markup: `<svg viewBox="0 0 8 8"><path d="M0 0" stroke="var(--brand)"/></svg>`,
    });
    expect(reasons(output.diagnostics)).toEqual([["unsupported-token", "path", "stroke"]]);
    expect(w.doc.nodes[icon]).toMatchObject({
      markup: `<svg viewBox="0 0 8 8"><path d="M0 0"></path></svg>`,
    });
    w.ok("deleteToken", { name: "--brand" });
  });

  test("an icon painted through the node's `color` is a token reference every token command sees", () => {
    const w = workspace();
    w.ok("setToken", { name: "--brand", type: "color", value: "#3366ff" });
    const icon = w.svg(
      w.frame(w.page()),
      `<svg style="color: var(--brand)" viewBox="0 0 8 8"><path d="M0 0" stroke="currentColor"/></svg>`,
    );
    w.rejected("deleteToken", { name: "--brand" }, "rejected");
    w.ok("renameToken", { name: "--brand", newName: "--accent" });
    expect(w.doc.nodes[icon]).toMatchObject({
      styles: { color: "var(--accent)" },
      markup: `<svg viewBox="0 0 8 8"><path d="M0 0" stroke="currentColor"></path></svg>`,
    });
  });

  test("`validateDocument` re-sanitizes the markup and refuses any that is not its own fixed point", () => {
    const w = workspace();
    const icon = w.svg(w.frame(w.page()), SVG_ICONS.gradient);
    expect(validateDocument(w.doc).ok).toBe(true);
    for (const markup of [
      `<svg xmlns="http://www.w3.org/2000/svg"></svg>`,
      `<svg> <path d="M0 0"></path></svg>`,
      `<svg><path d="M0 0"/></svg>`,
      `<svg viewBox="0 0 8 8" fill="none"></svg>`,
      `<svg onload="x()"></svg>`,
      `<svg><script>x()</script></svg>`,
      `<svg><path stroke="var(--brand)"></path></svg>`,
      `<svg></svg>\n`,
      "",
      "<div></div>",
    ]) {
      const doc = cloneDocument(w.doc);
      (doc.nodes[icon] as SvgNode).markup = markup;
      expect(validateDocument(doc), markup).toMatchObject({
        ok: false,
        errors: [{ path: ["nodes", icon, "markup"], reason: "invalid-svg-markup" }],
      });
    }
    const doc = cloneDocument(w.doc);
    (doc.nodes[icon] as { tag: string }).tag = "div";
    expect(validateDocument(doc)).toMatchObject({ ok: false, errors: [{ reason: "invalid-tag" }] });
  });
});
