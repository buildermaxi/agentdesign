import type { Connection } from "./connection.ts";

/** The guide's `devices` topic: artboard sizes, safe areas, and the phone's own bars as HTML. */

/** Common screens, in CSS pixels, portrait for phones and tablets. */
const DEVICES: readonly { name: string; width: number; height: number; safe?: string }[] = [
  { name: "Phone (iPhone 14)", width: 390, height: 844, safe: "47 top, 34 bottom" },
  { name: "Phone (iPhone 16)", width: 393, height: 852, safe: "59 top, 34 bottom" },
  { name: "Phone (iPhone 17)", width: 402, height: 874, safe: "62 top, 34 bottom" },
  { name: "Phone (Android)", width: 360, height: 800, safe: "24 top, 24 bottom" },
  { name: "Tablet (iPad Pro 11″)", width: 834, height: 1194, safe: "24 top, 20 bottom" },
  { name: "Tablet (small)", width: 768, height: 1024, safe: "20 top" },
  { name: "Laptop", width: 1280, height: 800 },
  { name: "Desktop", width: 1440, height: 900 },
  { name: "Desktop (large)", width: 1920, height: 1080 },
];

const STATUS_BAR = [
  '<div data-od-name="Status bar" style="display: flex; justify-content: space-between; align-items: center; flex-shrink: 0; box-sizing: border-box; width: 100%; height: 47px; padding: 12px 24px 0 32px; color: #111827">',
  '  <span data-od-name="Time" style="font-size: 16px; font-weight: 600; line-height: 20px">9:41</span>',
  '  <div data-od-name="Status icons" style="display: flex; align-items: center; gap: 6px">',
  '    <svg data-od-name="Signal" viewBox="0 0 18 12" fill="currentColor" style="width: 18px; height: 12px"><rect x="0" y="8" width="3" height="4" rx="1"/><rect x="5" y="5" width="3" height="7" rx="1"/><rect x="10" y="2.5" width="3" height="9.5" rx="1"/><rect x="15" y="0" width="3" height="12" rx="1"/></svg>',
  '    <svg data-od-name="Wi-Fi" viewBox="0 0 16 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" style="width: 16px; height: 12px"><path d="M1.2 4.2a9.6 9.6 0 0 1 13.6 0M3.8 7a6 6 0 0 1 8.4 0"/><circle cx="8" cy="10" r="1" fill="currentColor" stroke="none"/></svg>',
  '    <svg data-od-name="Battery" viewBox="0 0 26 12" fill="none" style="width: 26px; height: 12px"><rect x="0.5" y="0.5" width="22" height="11" rx="3" stroke="currentColor" opacity="0.4"/><rect x="2" y="2" width="19" height="8" rx="1.6" fill="currentColor"/><path d="M24 4v4c0.8-0.3 1.4-1.1 1.4-2S24.8 4.3 24 4z" fill="currentColor" opacity="0.4"/></svg>',
  "  </div>",
  "</div>",
];

const HOME_INDICATOR = [
  '<div data-od-name="Home indicator" style="display: flex; justify-content: center; align-items: flex-end; flex-shrink: 0; box-sizing: border-box; width: 100%; height: 34px; padding-bottom: 8px">',
  '  <div data-od-name="Bar" style="width: 134px; height: 5px; border-radius: 3px; background-color: #111827"></div>',
  "</div>",
];

export function devicesTopic({ writes }: Connection): string[] {
  const table = [
    "| Screen | Width × height | Safe area |",
    "|---|---|---|",
    ...DEVICES.map(
      ({ name, width, height, safe = "none" }) => `| ${name} | ${width} × ${height} | ${safe} |`,
    ),
  ];
  if (!writes) {
    return [
      "# Device sizes",
      "Sizes in CSS px, to know which screen an artboard is for.",
      "",
      ...table,
      "",
      "- **Safe area**: what the device covers (status bar, camera, home indicator). Backgrounds go " +
        "under it, text and controls never do.",
      "- **Touch targets** are at least 44 × 44 px on phones and tablets.",
      "- render_breakpoints shows one design at other widths, and changes nothing.",
    ];
  }
  return [
    "# Device sizes",
    "Sizes in CSS px, to pass to create_artboard as `width` and `height`. Ask, or take the size of " +
      "the artboards already there, before choosing one.",
    "",
    ...table,
    "",
    "- **Safe area**: what the device covers (status bar, camera, home indicator). Backgrounds go " +
      "under it, text and controls never do. Nothing adds it for you: keep it with the bars below, " +
      "or with a padding on the artboard.",
    "- **A screen** keeps the device's height: what must stay in view (a tab bar, the main button) " +
      "sits above the bottom safe area. **A page that scrolls** is as tall as its content: set " +
      "`height: fit-content; min-height: 844px` on the artboard after creating it.",
    "- **Margins**: 16 to 24 px on the sides of a phone, 24 to 32 on a tablet. On a desktop, center " +
      "a container with a `max-width` (1120 to 1280 px) rather than stretching text across.",
    "- **Touch targets** are at least 44 × 44 px on phones and tablets.",
    "- Check one design at other widths with render_breakpoints before drawing it again for each.",
    "",
    "## Status bar",
    "For a 390 × 844 phone, first in its artboard; its height is the top safe area. Its `color` " +
      "paints it (light on a dark screen), and its time takes the artboard's `font-family`.",
    "```html",
    ...STATUS_BAR,
    "```",
    "",
    "## Home indicator",
    "Last in the artboard. Put the screen's content between the two, in one container with " +
      "`flex: 1; min-height: 0` and the side padding (the artboard has none, so both bars reach its " +
      "edges): it takes the height left and keeps the indicator at the bottom.",
    "```html",
    ...HOME_INDICATOR,
    "```",
    "",
    "Both are decoration: on the other artboards, copy them with " +
      '`<od-clone node="ID"></od-clone>`, and leave them out of a design that is not a phone screen.',
  ];
}
