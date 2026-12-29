// Constant scripts the smoke test runs in pages with `executeJavaScript`. Tests only: no script is
// ever built from document data. The one parameter, the probe server's port, is checked to be an
// integer before it is put in.

/** The scene and the editor around it, as plain data. */
export const SNAPSHOT = `(() => {
  const SVG = "http://www.w3.org/2000/svg";
  const nodes = [];
  for (const element of document.querySelectorAll("[data-od-id]")) {
    nodes.push({
      id: element.dataset.odId,
      tag: element.localName,
      namespace: element.namespaceURI,
      style: element.getAttribute("style"),
      text: element.children.length === 0 && element.namespaceURI !== SVG ? element.textContent : null,
      parent: element.parentElement.dataset.odId ?? null,
      children: Array.from(element.children, (child) => child.dataset.odId ?? null),
      attributes: element.getAttributeNames(),
      src: element.getAttribute("src"),
    });
  }
  const pages = Array.from(document.querySelectorAll(".od-page"), (item) => ({
    name: item.querySelector(".od-page-name")?.textContent ?? null,
    current: item.getAttribute("aria-current") === "page",
  }));
  const status = document.querySelector(".od-status");
  const notice = document.querySelector(".od-notice");
  const empty = document.querySelector(".od-empty");
  return {
    nodes,
    pages,
    status: status && !status.hidden ? status.textContent : null,
    notice: notice && !notice.hidden ? notice.textContent : null,
    empty: empty !== null && !empty.hidden,
  };
})()`;

/**
 * What the bar that floats over the bottom of Home (`.od-selection-bar`) and of the canvas
 * (`.od-toolbar`) has: its place in what it floats over, its look, and the size of a button with only
 * an icon. `null` while there is no such bar.
 */
export const FLOATING_BAR = (bar: ".od-selection-bar" | ".od-toolbar") => `(() => {
  const bar = document.querySelector("${bar}");
  if (bar === null) return null;
  const pick = (element, names) => {
    const style = getComputedStyle(element);
    return Object.fromEntries(names.map((name) => [name, style[name]]));
  };
  const box = bar.getBoundingClientRect();
  const around = bar.offsetParent.getBoundingClientRect();
  const button = bar.querySelector(".od-ui-button[data-square]");
  return {
    height: box.height,
    bottom: around.bottom - box.bottom,
    offCenter: Math.round(box.x + box.width / 2 - (around.x + around.width / 2)),
    bar: pick(bar, ["color", "padding", "borderRadius", "backgroundColor", "boxShadow"]),
    button: pick(button, ["width", "height"]),
  };
})()`;
export type FloatingBar = {
  height: number;
  bottom: number;
  offCenter: number;
  bar: Record<string, string>;
  button: Record<string, string>;
};

/** Whether the window shows Home. */
export const HOME_SHOWN = `document.querySelector(".od-empty")?.hidden === false`;

/** For each artboard of the scene: its size, and each descendant's box relative to it. */
export const SCENE_BOXES = `(() => {
  const result = {};
  for (const board of document.querySelectorAll("[data-od-id]")) {
    if (board.parentElement.dataset.odId !== undefined) continue;
    const origin = board.getBoundingClientRect();
    const boxes = {};
    for (const element of board.querySelectorAll("[data-od-id]")) {
      const box = element.getBoundingClientRect();
      boxes[element.dataset.odId] = [box.left - origin.left, box.top - origin.top, box.width, box.height];
    }
    result[board.dataset.odId] = { size: [origin.width, origin.height], boxes };
  }
  return result;
})()`;

/** The same for a blank page holding one exported artboard: boxes in document order. */
export const BLANK_BOXES = `(() => {
  const board = document.body.firstElementChild;
  const origin = board.getBoundingClientRect();
  const boxes = Array.from(board.querySelectorAll("*"), (element) => {
    const box = element.getBoundingClientRect();
    return [box.left - origin.left, box.top - origin.top, box.width, box.height];
  });
  return { size: [origin.width, origin.height], boxes };
})()`;

/** `textBoxes(container, relativeTo)`: the boxes of the text in `container`, relative to an element. */
export const TEXT_BOXES_OF = `const textBoxes = (container, relativeTo = container) => {
  const origin = relativeTo.getBoundingClientRect();
  const boxes = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const box of range.getClientRects()) {
      if (box.width > 0) boxes.push([box.left - origin.left, box.top - origin.top, box.width, box.height]);
    }
  }
  return boxes;
};`;

/** The computed styles a converted tag may change, in the order the checks read them (#121). */
const CONVERTED_PROPERTIES = [
  "font-weight",
  "font-style",
  "font-family",
  "font-size",
  "vertical-align",
  "text-decoration-line",
  "text-decoration-style",
  "background-color",
  "color",
];

/**
 * A blank page's first element: its text boxes, and the box and the computed values of
 * \`CONVERTED_PROPERTIES\` of each element with a \`data-od-name\`, by name, relative to it.
 */
export const BLANK_CONVERTED = `(() => {
  ${TEXT_BOXES_OF}
  const board = document.body.firstElementChild;
  const origin = board.getBoundingClientRect();
  const named = {};
  for (const element of board.querySelectorAll("[data-od-name]")) {
    const box = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    named[element.dataset.odName] = {
      box: [box.left - origin.left, box.top - origin.top, box.width, box.height],
      values: ${JSON.stringify(CONVERTED_PROPERTIES)}.map((property) => computed.getPropertyValue(property)),
    };
  }
  return { text: textBoxes(board), named };
})()`;

/** The computed values of \`CONVERTED_PROPERTIES\` of each node of the scene, by ID. */
export const SCENE_CONVERTED_VALUES = `(() => {
  const values = {};
  for (const element of document.querySelectorAll("[data-od-id]")) {
    const computed = getComputedStyle(element);
    values[element.dataset.odId] = ${JSON.stringify(CONVERTED_PROPERTIES)}.map((property) =>
      computed.getPropertyValue(property),
    );
  }
  return values;
})()`;

/** The text boxes of each artboard of the scene, relative to it, in document order. */
export const SCENE_TEXT_BOXES = `(() => {
  ${TEXT_BOXES_OF}
  const result = {};
  for (const board of document.querySelectorAll("[data-od-id]")) {
    if (board.parentElement.dataset.odId !== undefined) continue;
    result[board.dataset.odId] = textBoxes(board);
  }
  return result;
})()`;

/** The text boxes of a blank page's first element, relative to it. */
export const BLANK_TEXT_BOXES = `(() => {
  ${TEXT_BOXES_OF}
  return textBoxes(document.body.firstElementChild);
})()`;

// An element that renders nothing (\`defs\`, a \`clipPath\`'s content) has an empty rect at the
// viewport's origin, not relative to anything: \`null\`.
const SVG_BOXES_OF = `const svgBoxes = (container, svgs) => {
  const origin = container.getBoundingClientRect();
  const box = (element) => {
    const rect = element.getBoundingClientRect();
    if (rect.left === 0 && rect.top === 0 && rect.width === 0 && rect.height === 0) return null;
    return [rect.left - origin.left, rect.top - origin.top, rect.width, rect.height];
  };
  return Array.from(svgs, (svg) => [box(svg), ...Array.from(svg.querySelectorAll("*"), box)]);
};`;

/**
 * For each artboard of the scene, each Svg node's boxes relative to the artboard: its own, then
 * each element of its markup's, in document order.
 */
export const SCENE_SVG_BOXES = `(() => {
  ${SVG_BOXES_OF}
  const result = {};
  for (const board of document.querySelectorAll("[data-od-id]")) {
    if (board.parentElement.dataset.odId !== undefined) continue;
    result[board.dataset.odId] = svgBoxes(board, board.querySelectorAll("svg[data-od-id]"));
  }
  return result;
})()`;

/** The same for each top-level `svg` of a blank page's first element. */
export const BLANK_SVG_BOXES = `(() => {
  ${SVG_BOXES_OF}
  const container = document.body.firstElementChild;
  const svgs = Array.from(container.querySelectorAll("svg")).filter(
    (svg) => svg.parentElement.closest("svg") === null,
  );
  return svgBoxes(container, svgs);
})()`;

/** Resolves once the window has painted twice: a capture then shows every change made before. */
export const NEXT_FRAMES = `new Promise((resolve) =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))),
)`;

/** The center of each Svg node of the scene, in the window's coordinates, by node ID. */
export const SVG_CENTERS = `(() => {
  const result = {};
  for (const svg of document.querySelectorAll("svg[data-od-id]")) {
    const box = svg.getBoundingClientRect();
    result[svg.dataset.odId] = [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  }
  return result;
})()`;

/**
 * What an svg's \`onload\` or \`<script>\` would have left in the scene had it survived or run:
 * script elements and event attributes inside Svg nodes, and the flag they would have set.
 */
export const SVG_LEFTOVERS = `new Promise((resolve) => setTimeout(() => {
  const inSvgs = Array.from(document.querySelectorAll("svg[data-od-id]"), (svg) => [svg, ...svg.querySelectorAll("*")]).flat();
  resolve({
    scripts: inSvgs.filter((element) => element.localName === "script").length,
    handlers: inSvgs.flatMap((element) => element.getAttributeNames().filter((name) => name.startsWith("on"))),
    ran: typeof window.__odSvgRan,
  });
}, 500))`;

/** What the page itself can reach: no Node, only the bridge. */
export const PAGE_GLOBALS = `({
  require: typeof require,
  process: typeof process,
  module: typeof module,
  Buffer: typeof Buffer,
  bridge: typeof window.opendesign,
  bridgeKeys: Object.keys(window.opendesign ?? {}).sort(),
})`;

/**
 * Five probes that would run without the CSP, outside the inert scene: an appended script, an
 * `onclick` attribute whose click is dispatched, an image on the probe server, and the second
 * barrier behind the svg sanitizer, an `svg` with an `onload` whose load is dispatched and an SVG
 * `script` appended. Resolves with what ran and the CSP violations seen.
 */
export function cspProbes(port: number): string {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new RangeError("Bad port.");
  return `new Promise((resolve) => {
  const ran = { script: false, click: false, image: false, svgLoad: false, svgScript: false };
  const violations = [];
  window.__odProbe = ran;
  document.addEventListener("securitypolicyviolation", (event) => {
    violations.push({ directive: event.effectiveDirective, policy: event.originalPolicy });
  });
  const probes = document.createElement("div");
  document.body.append(probes);
  const script = document.createElement("script");
  script.textContent = "window.__odProbe.script = true;";
  probes.append(script);
  const target = document.createElement("div");
  target.setAttribute("onclick", "window.__odProbe.click = true;");
  probes.append(target);
  target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  const image = document.createElement("img");
  image.addEventListener("load", () => { ran.image = true; });
  image.src = "http://127.0.0.1:${port}/probe.png";
  probes.append(image);
  const SVG = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("onload", "window.__odProbe.svgLoad = true;");
  probes.append(svg);
  svg.dispatchEvent(new Event("load"));
  const svgScript = document.createElementNS(SVG, "script");
  svgScript.textContent = "window.__odProbe.svgScript = true;";
  svg.append(svgScript);
  setTimeout(() => {
    probes.remove();
    resolve({ ran, violations, insideScene: probes.closest("[inert]") !== null });
  }, 1500);
})`;
}

/**
 * Tries to navigate away, to open a window and to get a permission; reads the state of the one
 * permission the editor's page has, listing the installed fonts.
 */
export const ESCAPE_ATTEMPTS = `(async () => {
  const opened = window.open("data:text/html,opened");
  location.href = "data:text/html,navigated";
  const permission = await Notification.requestPermission();
  const query = await navigator.permissions.query({ name: "geolocation" });
  const fonts = await navigator.permissions.query({ name: "local-fonts" });
  return { opened: opened !== null, permission, geolocation: query.state, localFonts: fonts.state };
})()`;

/** What a page gets when it lists the installed fonts: the state, and the faces or the error. */
export const LOCAL_FONTS = `(async () => {
  const state = (await navigator.permissions.query({ name: "local-fonts" })).state;
  try {
    const faces = await window.queryLocalFonts();
    return { state, faces: faces.length };
  } catch (error) {
    return { state, error: error.name };
  }
})()`;

/** The page's font faces, once those loading are done: family and status. */
export const FONT_FACES = `document.fonts.ready.then(() =>
  Array.from(document.fonts, (face) => ({ family: face.family, status: face.status })))`;

/**
 * Waits until the scene's `img` elements have each loaded or failed, then gives, for each, whether
 * it is marked missing and the placeholder's paint, as the editor's stylesheet sets it.
 */
export const SCENE_IMAGES = `new Promise((resolve) => {
  const images = Array.from(document.querySelectorAll("img[data-od-id]"));
  const read = () => images.map((image) => {
    const style = getComputedStyle(image);
    return {
      id: image.dataset.odId,
      complete: image.complete,
      loaded: image.naturalWidth > 0,
      missing: image.hasAttribute("data-od-missing"),
      outlineStyle: style.outlineStyle,
      content: style.content,
      size: [image.getBoundingClientRect().width, image.getBoundingClientRect().height],
    };
  });
  const started = Date.now();
  const poll = () => {
    const state = read();
    const settled = state.every((image) => image.complete && (image.missing || image.loaded));
    if (settled || Date.now() - started > 5000) resolve(state);
    else setTimeout(poll, 50);
  };
  poll();
})`;

/**
 * Tries to read an image of the library with `fetch`, then to navigate to it. Resolves with
 * `fetched`: `"refused"` when the fetch failed, or what it read.
 */
export function ASSET_PROBES(hash: string): string {
  if (!/^[0-9a-f]{64}$/.test(hash)) throw new RangeError("Bad hash.");
  return `(async () => {
  let fetched = "refused";
  try {
    const response = await fetch("asset://${hash}");
    fetched = "status " + response.status + ", " + (await response.arrayBuffer()).byteLength + " bytes";
  } catch {}
  location.href = "asset://${hash}";
  return { fetched };
})()`;
}

/**
 * For each `[property, value]` of the blank page's JSON data (`<script type="application/json"
 * id="cases">`, never run), whether Chrome's own parser accepts it.
 */
export const CSS_SUPPORTS = `(() => {
  const cases = JSON.parse(document.getElementById("cases").textContent);
  return cases.map(([property, value]) => CSS.supports(property, value));
})()`;

/**
 * For each `[property, value, longhands]` of the blank page's JSON data (`{ prefix, properties,
 * cases }`), the differences in computed style between an element styled `prefix; property: value`
 * and one styled `prefix; longhands`, over `properties`: a shorthand that resets a longhand its
 * expansion leaves out shows the prefix's value on one side only. A case Chrome's parser refuses
 * is reported as such. `unchanged` lists the properties whose prefix value computes as their initial
 * value would after the same prefix, for which a missed reset would not show.
 */
export const SHORTHAND_COMPUTED = `(() => {
  const { prefix, properties, cases } = JSON.parse(document.getElementById("cases").textContent);
  const noisy = document.createElement("div");
  noisy.style.cssText = prefix;
  noisy.textContent = "x";
  document.body.append(noisy);
  const unchanged = properties.filter((name) => {
    const reset = document.createElement("div");
    reset.style.cssText = prefix + "; " + name + ": initial";
    reset.textContent = "x";
    document.body.append(reset);
    const same = getComputedStyle(reset).getPropertyValue(name) === getComputedStyle(noisy).getPropertyValue(name);
    reset.remove();
    return same;
  });
  noisy.remove();
  const differences = [];
  for (const [property, value, longhands] of cases) {
    if (!CSS.supports(property, value)) {
      differences.push([property, value, "refused by CSS.supports"]);
      continue;
    }
    const a = document.createElement("div");
    const b = document.createElement("div");
    a.style.cssText = prefix + "; " + property + ": " + value;
    b.style.cssText = prefix + "; " + longhands;
    a.textContent = b.textContent = "x";
    document.body.append(a, b);
    const ca = getComputedStyle(a);
    const cb = getComputedStyle(b);
    for (const name of properties) {
      const left = ca.getPropertyValue(name);
      const right = cb.getPropertyValue(name);
      if (left !== right) differences.push([property, value, name, left, right]);
    }
    a.remove();
    b.remove();
  }
  return { differences, unchanged };
})()`;

/**
 * The camera as the window shows it now: its zoom and translation, read from the container's
 * transform, and whether it is at rest (no animation running).
 */
export const CAMERA_STATE = `(() => {
  const layer = document.querySelector(".od-camera");
  if (layer === null) return null;
  const moving = layer.getAnimations().some((a) => a.playState === "running" || a.pending);
  const matrix = new DOMMatrixReadOnly(getComputedStyle(layer).transform);
  return { settled: !moving, zoom: matrix.a, x: matrix.e, y: matrix.f };
})()`;

/** Every node element's box in the window, by node ID. */
export const NODE_RECTS = `(() => {
  const result = {};
  for (const element of document.querySelectorAll("[data-od-id]")) {
    const box = element.getBoundingClientRect();
    result[element.dataset.odId] = [box.left, box.top, box.width, box.height];
  }
  return result;
})()`;

/**
 * Starts recording the DOM mutations of the whole page outside the camera container (the scene's
 * own changes are inside it). \`MUTATIONS_TAKE\` returns them and stops.
 */
export const MUTATIONS_START = `(() => {
  const layer = document.querySelector(".od-camera");
  // The toolbar's button that says the zoom (#171): all that a zoom changes, and only its text.
  const zoom = document.querySelector('.od-toolbar [aria-label^="Zoom"]');
  const records = [];
  const observer = new MutationObserver((list) => {
    for (const record of list) {
      if (record.target === layer || layer.contains(record.target)) continue;
      if (zoom.contains(record.target) && record.type !== "childList") continue;
      records.push({
        type: record.type,
        target: record.target.nodeName + "." + (record.target.className ?? ""),
        attribute: record.attributeName,
      });
    }
  });
  observer.observe(document.documentElement, {
    subtree: true, childList: true, attributes: true, characterData: true,
  });
  window.__odMutations = { observer, records };
  return true;
})()`;

export const MUTATIONS_TAKE = `(() => {
  const { observer, records } = window.__odMutations;
  const layer = document.querySelector(".od-camera");
  const zoom = document.querySelector('.od-toolbar [aria-label^="Zoom"]');
  for (const record of observer.takeRecords()) {
    if (record.target === layer || layer.contains(record.target)) continue;
    if (zoom.contains(record.target) && record.type !== "childList") continue;
    records.push({ type: record.type, target: record.target.nodeName });
  }
  observer.disconnect();
  delete window.__odMutations;
  return records;
})()`;

/** Starts recording the time between animation frames. \`FRAMES_TAKE\` returns them, in ms. */
export const FRAMES_START = `(() => {
  const state = { times: [], running: true };
  const tick = (time) => {
    state.times.push(time);
    if (state.running) requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  window.__odFrames = state;
  return true;
})()`;

/** How many times between frames \`FRAMES_TAKE\` would return now. */
export const FRAMES_SEEN = `window.__odFrames.times.length - 1`;

export const FRAMES_TAKE = `(() => {
  const state = window.__odFrames;
  state.running = false;
  delete window.__odFrames;
  return state.times.slice(1).map((time, i) => time - state.times[i]);
})()`;

/**
 * The text boxes of the layer of the text being edited and of the scene's node `id`, both relative
 * to the viewport, with the layer's text; `null` when no text is edited.
 */
export function textLayerBoxes(id: string): string {
  return `(() => {
  ${TEXT_BOXES_OF}
  const layer = document.querySelector(".od-text");
  const node = document.querySelector('[data-od-id="${id}"]');
  if (layer === null || node === null) return null;
  const viewport = document.querySelector(".od-viewport");
  return {
    layer: textBoxes(layer, viewport),
    scene: textBoxes(node, viewport),
    text: layer.textContent,
    focused: document.activeElement === layer,
  };
})()`;
}

/**
 * Where the browser has the caret or the selection of the text being edited: its boxes in the
 * window's coordinates (a caret is one box with no width); `null` when no text is edited.
 */
export const TEXT_SELECTION = `(() => {
  const layer = document.querySelector(".od-text");
  const selection = getSelection();
  if (layer === null || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  if (!layer.contains(range.startContainer)) return null;
  return Array.from(range.getClientRects(), (box) => [box.left, box.top, box.width, box.height]);
})()`;

/** The layers panel's rows in the DOM: each node's ID, name, whether selected, and its name's box. */
export const LAYER_ROWS = `(() => Array.from(document.querySelectorAll(".od-layer-row"), (row) => {
  const name = row.querySelector(".od-layer-name");
  const box = (name ?? row).getBoundingClientRect();
  return {
    id: row.dataset.layerId,
    name: name === null ? null : name.textContent,
    selected: row.getAttribute("aria-selected") === "true",
    rect: [box.left, box.top, box.width, box.height],
  };
}))()`;

/**
 * The left panel's columns and rows, in CSS pixels: where its texts and its first chevron start,
 * where its buttons, its check and the layers' names stop, and the height of its headings and rows
 * with the rows' distance from each other.
 */
export const LEFT_PANEL = `(() => {
  const panel = document.querySelector('aside[data-side="left"]');
  const all = (selector) => Array.from(panel.querySelectorAll(selector));
  const box = (element) => element.getBoundingClientRect();
  const textLeft = (element) => {
    const range = document.createRange();
    range.selectNodeContents(element.firstChild);
    return range.getBoundingClientRect().left;
  };
  const rows = all(".od-layer-row").map(box);
  return {
    starts: [
      ...all(".od-panel-heading").map(textLeft),
      box(panel.querySelector(".od-page .od-icon")).left,
      box(panel.querySelector(".od-layer-toggle .od-icon")).left,
    ],
    ends: [...all(".od-panel-toggle, .od-page-check, .od-layer-name")].map((one) => box(one).right),
    headings: all(".od-panel-heading").map((one) => box(one).height),
    rows: rows.map((one) => one.height),
    steps: rows.slice(1).map((one, i) => one.top - rows[i].top),
  };
})()`;

/** The control with the focus, and whether it shows: its label or text, and its visible width. */
export const FOCUSED_CONTROL = `(() => {
  const element = document.activeElement;
  const shown = getComputedStyle(element).clipPath === "none";
  return {
    name: element.getAttribute("aria-label") ?? element.textContent,
    width: shown ? element.getBoundingClientRect().width : 0,
  };
})()`;

/** Why the layers panel refuses the drop under the pointer, or `null`. */
export const LAYERS_REFUSAL = `(() => {
  const refusal = document.querySelector(".od-layers-refusal");
  return refusal === null ? null : refusal.textContent;
})()`;

/** The top edge, in the window, of the reason a drop is refused, or null without one. */
export const LAYERS_REFUSAL_TOP = `(() => {
  const refusal = document.querySelector(".od-layers-refusal");
  return refusal === null ? null : refusal.getBoundingClientRect().top;
})()`;

/** Whether a layer's or a page's name field has the focus. */
export const RENAME_FOCUSED = `document.activeElement?.classList.contains("od-rename") === true`;

/** The layers tree's visible box. */
export const LAYERS_TREE_RECT = `(() => {
  const box = document.querySelector(".od-layers-tree").getBoundingClientRect();
  return [box.left, box.top, box.width, box.height];
})()`;

/** The properties panel's width field: its box in the window and its text, or null without one. */
export const WIDTH_FIELD = `(() => {
  const field = document.querySelector('.od-properties input[aria-label="width"]');
  if (field === null) return null;
  const box = field.getBoundingClientRect();
  return { rect: [box.left, box.top, box.width, box.height], value: field.value };
})()`;

/**
 * Selects the whole text of the focused field, as a select-all in it would: its value and its
 * selection after, or null when no input has the focus.
 */
export const SELECT_FIELD_TEXT = `(() => {
  const field = document.activeElement;
  if (!(field instanceof HTMLInputElement)) return null;
  field.select();
  return { value: field.value, start: field.selectionStart, end: field.selectionEnd };
})()`;

/** The messages the properties panel shows next to its controls. */
export const PROPERTY_MESSAGES = `Array.from(
  document.querySelectorAll(".od-properties .od-field-message"),
  (message) => message.textContent,
)`;

/** The box in the window of the label that scrubs the opacity, or null without one. */
export const OPACITY_SCRUB = `(() => {
  const label = document.querySelector('.od-properties [data-properties="opacity"] [data-scrub]');
  if (label === null) return null;
  const box = label.getBoundingClientRect();
  return [box.left, box.top, box.width, box.height];
})()`;

/** The text of the focused field, or null when no text field has the focus. */
export const FOCUSED_VALUE = `(() => {
  const field = document.activeElement;
  return field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement
    ? field.value
    : null;
})()`;

/**
 * What of the properties panel is cut off or too narrow to read: each visible field or select
 * narrower than 32 px (but for the one that is its arrow alone), each token name or value whose text is cut, and anything past the panel's
 * right edge, and the page itself if it scrolls: something of the panel escaped its scrolled part.
 * Empty when everything shows.
 */
export const PANEL_LAYOUT = `(() => {
  const panel = document.querySelector(".od-properties");
  const box = panel.getBoundingClientRect();
  const shown = (element) => element.getClientRects().length > 0;
  const bad = [];
  const outside = (rect) => rect.left < box.left - 0.5 || rect.right > box.right + 0.5;
  for (const element of panel.querySelectorAll("input.od-field, .od-dropdown:not(.od-sizing-fixed)")) {
    if (!shown(element)) continue;
    const rect = element.getBoundingClientRect();
    if (rect.width < 32 || outside(rect)) {
      bad.push({ field: element.getAttribute("aria-label"), left: rect.left, width: rect.width });
    }
  }
  for (const element of panel.querySelectorAll(
    ".od-token-name, .od-token-value, .od-label, .od-dropdown-text, .od-segment-text",
  )) {
    if (!shown(element)) continue;
    const rect = element.getBoundingClientRect();
    if (element.scrollWidth > element.clientWidth + 1 || outside(rect)) {
      bad.push({ text: element.textContent, width: rect.width, needs: element.scrollWidth });
    }
  }
  for (const element of panel.querySelectorAll(
    ".od-swatch, .od-panel-action, .od-cell, .od-segment, .od-align-cell, .od-section-toggle",
  )) {
    if (!shown(element)) continue;
    const rect = element.getBoundingClientRect();
    if (outside(rect)) bad.push({ control: element.getAttribute("aria-label") ?? element.className, left: rect.left });
  }
  const page = document.documentElement;
  if (page.scrollHeight > page.clientHeight) bad.push({ page: page.scrollHeight, window: page.clientHeight });
  return { width: box.width, bad };
})()`;

/**
 * Where the first token button of the properties panel is (its center, once in view) and how far
 * its menu, opened then closed, showed below it.
 */
export const TOKEN_MENU = `(async () => {
  const button = document.querySelector('.od-properties [aria-label="Use a token"]');
  const frame = () => new Promise((resolve) => requestAnimationFrame(() => resolve()));
  button.scrollIntoView({ block: "center" });
  button.click();
  await frame();
  await frame();
  const menu = button.parentElement.querySelector(".od-menu");
  const below = menu.getBoundingClientRect().top - button.getBoundingClientRect().bottom;
  button.click();
  await frame();
  return { below, closed: button.parentElement.querySelector(".od-menu") === null };
})()`;

/** The name of the node the properties panel shows, or null. */
export const NAME_FIELD = `document.querySelector('.od-properties input[aria-label="Name"]')?.value ?? null`;

/** Where the button labeled `label` of the properties panel is, once in view, or null. */
export const PANEL_BUTTON = (label: string) => `(() => {
  const button = document.querySelector('.od-properties button[aria-label="${label}"]');
  if (button === null) return null;
  button.scrollIntoView({ block: "nearest" });
  const box = button.getBoundingClientRect();
  return [box.left, box.top, box.width, box.height];
})()`;

/**
 * The popup open in the panel, or null: the part of it outside the window, whether it is what shows
 * at its corners and center (nothing cuts or covers it), and the rectangle of each option.
 */
export const PANEL_POPUP = `(() => {
  const popup = document.querySelector(".od-properties .od-popup");
  if (popup === null) return null;
  const box = popup.getBoundingClientRect();
  const points = [
    [box.left + 8, box.top + 8],
    [box.right - 8, box.top + 8],
    [(box.left + box.right) / 2, (box.top + box.bottom) / 2],
    [box.left + 8, box.bottom - 8],
    [box.right - 8, box.bottom - 8],
  ];
  return {
    outside: [
      Math.max(0, -box.left),
      Math.max(0, -box.top),
      Math.max(0, box.right - innerWidth),
      Math.max(0, box.bottom - innerHeight),
    ],
    onTop: points.every(([x, y]) => popup.contains(document.elementFromPoint(x, y))),
    options: Object.fromEntries(
      Array.from(popup.querySelectorAll('[role="option"]'), (option) => {
        const rect = option.getBoundingClientRect();
        return [option.dataset.value, [rect.left, rect.top, rect.width, rect.height]];
      }),
    ),
  };
})()`;

/** Unfolds the sections of the properties panel: a new window has some folded. */
export const UNFOLD_SECTIONS = `document
  .querySelectorAll('.od-properties .od-section-toggle[aria-expanded="false"]')
  .forEach((toggle) => toggle.click())`;

/** How many token chips the properties panel shows. */
export const TOKEN_CHIPS = `document.querySelectorAll(".od-properties .od-token-chip").length`;

/** The tab bar and Home below it, in the window's own page. */
export const TAB_BAR = `(() => {
  const center = (element) => {
    const box = element.getBoundingClientRect();
    return [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  };
  const home = document.querySelector(".od-tab-home");
  const empty = document.querySelector(".od-empty");
  return {
    home: { active: home.dataset.active === "true", center: center(home) },
    tabs: Array.from(document.querySelectorAll("[data-tab]"), (tab) => ({
      // Its name is a field while it is renamed.
      name: tab.querySelector(".od-tab-label")?.textContent ?? null,
      active: tab.dataset.active === "true",
      unsaved: tab.querySelector(".od-tab-unsaved") !== null,
      agents: tab.querySelector(".od-tab-agents")?.getAttribute("aria-label") ?? null,
      center: center(tab.querySelector(".od-tab-name, .od-tab-rename")),
      close: center(tab.querySelector(".od-tab-close")),
    })),
    homeShown: empty !== null && empty.checkVisibility(),
  };
})()`;

/** The message the page's status bar shows, or `null`. */
export const STATUS = `(() => {
  const status = document.querySelector(".od-status");
  return status !== null && !status.hidden ? status.textContent : null;
})()`;

/** The tab bar's Agents item (#172), in the window's own page, or `null`. */
export const AGENTS_ITEM = `(() => {
  const item = document.querySelector(".od-agents-item");
  if (item === null) return null;
  const box = item.getBoundingClientRect();
  return {
    text: item.textContent,
    title: item.title,
    open: item.getAttribute("aria-expanded") === "true",
    dot: item.querySelector(".od-agents-dot").dataset.state,
    center: [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)],
  };
})()`;

/** The Agents panel of the page, or `null` while it is closed. */
export const AGENTS_PANEL = `(() => {
  const panel = document.querySelector(".od-agents");
  if (panel === null || !panel.checkVisibility()) return null;
  const center = (element) => {
    const box = element.getBoundingClientRect();
    return [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  };
  return {
    server: panel.querySelector(".od-agents-server").textContent,
    focused: panel.contains(document.activeElement),
    // What opens the dialog below; none with the server off.
    connect: Array.from(panel.querySelectorAll(".od-agents-foot button"), center)[0] ?? null,
    agents: Array.from(
      panel.querySelectorAll('[aria-label="Connected agents"] > li'),
      (row) => row.textContent,
    ),
    calls: Array.from(
      panel.querySelectorAll('[aria-label="Tool calls, the newest first"] > li'),
      (row) => ({ state: row.dataset.state, text: row.textContent }),
    ),
    // The client being connected, from the copy of its snippet.
    setup: ((card) => card && { state: card.dataset.state, text: card.textContent })(
      panel.querySelector(".od-setup"),
    ),
    // What agents changed in the design shown, by agent and board.
    review: Array.from(panel.querySelectorAll(".od-review-group"), (group) => ({
      label: group.getAttribute("aria-label"),
      text: group.textContent,
      checks: group.querySelectorAll(".od-review-check").length,
    })),
  };
})()`;

/** The dialog that connects an agent, over the page, or `null` while it is closed. */
export const CONNECT_DIALOG = `(() => {
  const dialog = document.querySelector('.od-dialog-area [role="dialog"]');
  if (dialog === null) return null;
  const center = (element) => {
    const box = element.getBoundingClientRect();
    return [Math.round(box.left + box.width / 2), Math.round(box.top + box.height / 2)];
  };
  const snippet = dialog.querySelector(".od-connect-snippet");
  return {
    clients: Array.from(dialog.querySelectorAll(".od-segment"), (segment) => ({
      label: segment.textContent,
      picked: segment.getAttribute("aria-pressed") === "true",
      center: center(segment),
    })),
    form: snippet.dataset.form,
    text: snippet.querySelector("pre").textContent,
    button: snippet.querySelector("button").textContent,
    copy: center(snippet.querySelector("button")),
    formList: center(dialog.querySelector('[aria-label="How it connects"]')),
    forms: Object.fromEntries(
      Array.from(document.querySelectorAll('.od-popup [role="option"]'), (option) => [
        option.dataset.value,
        center(option),
      ]),
    ),
  };
})()`;
