import type { CssDiagnosticReason } from "./css-parse.ts";
import type { Shorthand } from "./css-styles.ts";
import type { DeclarationReason } from "./css-values.ts";
import type { Tokens } from "./tokens.ts";

/**
 * Examples of every supported longhand, shared by `core`'s tests and the smoke test (which checks
 * them against Chrome's own parser): accepted values as `[value, canonical]`, rejected ones as
 * `[value, reason]`. Part of `@opendesign/core/testing`, not of the app.
 */
export type PropertyExamples = {
  accepted: readonly (readonly [string, string])[];
  rejected: readonly (readonly [string, DeclarationReason])[];
};

/** An image of the library, as a `background-image` refers to it. */
export const EXAMPLE_ASSET = `asset://${"9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08"}`;

/** For each property of `MVP_PROPERTIES`, in its order. */
export const CSS_EXAMPLES: Readonly<Record<string, PropertyExamples>> = {
  display: {
    accepted: [
      ["flex", "flex"],
      ["BLOCK", "block"],
      ["none", "none"],
      ["Grid", "grid"],
      ["inline", "inline"],
      ["inline-block", "inline-block"],
      ["inline-flex", "inline-flex"],
      ["inline-grid", "inline-grid"],
      ["-webkit-box", "-webkit-box"],
    ],
    rejected: [
      ["contents", "unsupported-value"],
      ["table", "unsupported-value"],
      ["block flow", "unsupported-value"],
      ["10px", "invalid-value"],
    ],
  },
  "flex-direction": {
    accepted: [["Column", "column"]],
    rejected: [["vertical", "invalid-value"]],
  },
  "flex-wrap": {
    accepted: [["wrap-reverse", "wrap-reverse"]],
    rejected: [["yes", "invalid-value"]],
  },
  "flex-grow": {
    accepted: [
      ["1", "1"],
      ["0.5", "0.5"],
    ],
    rejected: [
      ["-1", "invalid-value"],
      ["1px", "invalid-value"],
    ],
  },
  "flex-shrink": {
    accepted: [["0", "0"]],
    rejected: [["auto", "invalid-value"]],
  },
  "flex-basis": {
    accepted: [
      ["AUTO", "auto"],
      ["120PX", "120px"],
      ["0%", "0%"],
      ["content", "content"],
      ["calc(10px + 1px)", "calc(10px + 1px)"],
    ],
    rejected: [
      ["10pt", "unsupported-unit"],
      ["10vw", "unsupported-unit"],
    ],
  },
  "justify-content": {
    accepted: [["space-between", "space-between"]],
    rejected: [["middle", "invalid-value"]],
  },
  "align-items": {
    accepted: [["Center", "center"]],
    rejected: [["space-between", "invalid-value"]],
  },
  "align-self": {
    accepted: [["flex-end", "flex-end"]],
    rejected: [["inherit", "unsupported-value"]],
  },
  "row-gap": {
    accepted: [
      ["8px", "8px"],
      ["normal", "normal"],
      ["1rem", "1rem"],
    ],
    rejected: [["1cm", "unsupported-unit"]],
  },
  "column-gap": {
    accepted: [["10%", "10%"]],
    rejected: [["-4px", "invalid-value"]],
  },
  position: {
    accepted: [
      ["static", "static"],
      ["Relative", "relative"],
      ["absolute", "absolute"],
    ],
    rejected: [
      ["fixed", "unsupported-value"],
      ["sticky", "unsupported-value"],
    ],
  },
  top: {
    accepted: [
      ["-4px", "-4px"],
      ["auto", "auto"],
    ],
    rejected: [["10vh", "unsupported-unit"]],
  },
  right: {
    accepted: [
      ["50%", "50%"],
      ["min(1px, 2px)", "min(1px,2px)"],
    ],
    rejected: [["10vmin", "unsupported-unit"]],
  },
  bottom: {
    accepted: [["0", "0"]],
    rejected: [["center", "invalid-value"]],
  },
  left: {
    accepted: [["1.5px", "1.5px"]],
    rejected: [["unset", "unsupported-value"]],
  },
  width: {
    accepted: [
      ["390px", "390px"],
      ["fit-content", "fit-content"],
      ["50%", "50%"],
      ["auto", "auto"],
      ["10EM", "10em"],
      ["calc(100% - 4px)", "calc(100% - 4px)"],
      ["Calc(100% - 2 * 1rem)", "calc(100% - 2*1rem)"],
    ],
    rejected: [
      ["10vw", "unsupported-unit"],
      ["inherit", "unsupported-value"],
      ["10", "invalid-value"],
      // `-` needs whitespace on both sides, and a length and a number do not add.
      ["calc(100% -4px)", "invalid-value"],
      ["calc(1px + 1)", "invalid-value"],
      ["calc(10deg)", "invalid-value"],
    ],
  },
  height: {
    accepted: [["100%", "100%"]],
    rejected: [["-1px", "invalid-value"]],
  },
  "min-width": {
    accepted: [["0", "0"]],
    rejected: [["none", "invalid-value"]],
  },
  "min-height": {
    accepted: [["44px", "44px"]],
    rejected: [["1in", "unsupported-unit"]],
  },
  "max-width": {
    accepted: [
      ["none", "none"],
      ["1200px", "1200px"],
    ],
    rejected: [["revert", "unsupported-value"]],
  },
  "max-height": {
    accepted: [["NONE", "none"]],
    rejected: [["auto", "invalid-value"]],
  },
  "padding-top": {
    accepted: [["8px", "8px"]],
    rejected: [
      ["-4px", "invalid-value"],
      ["auto", "invalid-value"],
    ],
  },
  "padding-right": {
    accepted: [["10%", "10%"]],
    rejected: [["2ch", "unsupported-unit"]],
  },
  "padding-bottom": {
    accepted: [["0", "0"]],
    rejected: [["initial", "unsupported-value"]],
  },
  "padding-left": {
    accepted: [
      ["0px", "0px"],
      ["clamp(1px, 2px, 3px)", "clamp(1px,2px,3px)"],
    ],
    rejected: [["clamp(1px, 2px)", "invalid-value"]],
  },
  "margin-top": {
    accepted: [
      ["-4px", "-4px"],
      ["auto", "auto"],
      ["1em", "1em"],
    ],
    rejected: [["1pt", "unsupported-unit"]],
  },
  "margin-right": {
    accepted: [["AUTO", "auto"]],
    rejected: [["1px 2px", "invalid-value"]],
  },
  "margin-bottom": {
    accepted: [["24px", "24px"]],
    rejected: [["revert-layer", "unsupported-value"]],
  },
  "margin-left": {
    accepted: [["auto", "auto"]],
    rejected: [["left", "invalid-value"]],
  },
  "overflow-x": {
    accepted: [["Hidden", "hidden"]],
    rejected: [["none", "invalid-value"]],
  },
  "overflow-y": {
    accepted: [["auto", "auto"]],
    rejected: [["inherit", "unsupported-value"]],
  },
  "background-color": {
    accepted: [
      ["transparent", "transparent"],
      ["#AbCdEf", "#abcdef"],
      ["RGBA(0, 0, 0, .5)", "rgba(0,0,0,.5)"],
      ["HSL(0 0% 0%)", "hsl(0 0% 0%)"],
    ],
    rejected: [
      ["lab(50% 0 0)", "unsupported-function"],
      ["url(a.png)", "invalid-value"],
    ],
  },
  color: {
    accepted: [
      ["RED", "red"],
      ["#FFF", "#fff"],
      ["currentColor", "currentcolor"],
      ["rgb(0 0 0 / 50%)", "rgb(0 0 0/50%)"],
      ["hsl(210deg 40% 50%)", "hsl(210deg 40% 50%)"],
      ["oklch(70% 0.1 200)", "oklch(70% 0.1 200)"],
      ["OKLab(0.5 0.1 0.1)", "oklab(0.5 0.1 0.1)"],
      // #126
      ["Color-Mix(in OKLAB, Red 20%, transparent)", "color-mix(in oklab,red 20%,transparent)"],
      ["color-mix(in srgb, 30% red, blue 30%)", "color-mix(in srgb,30% red,blue 30%)"],
      ["color-mix(in oklch longer hue, red, blue)", "color-mix(in oklch longer hue,red,blue)"],
      [
        "color-mix(in hsl, currentColor, color-mix(in srgb-linear, #fff, #000))",
        "color-mix(in hsl,currentcolor,color-mix(in srgb-linear,#fff,#000))",
      ],
    ],
    rejected: [
      ["lch(50% 0 0)", "unsupported-function"],
      ["hwb(0 0% 0%)", "unsupported-function"],
      ["color(srgb 1 0 0)", "unsupported-function"],
      ["light-dark(red, blue)", "unsupported-function"],
      ["#ggg", "invalid-value"],
      ["color-mix(in srgb, red)", "invalid-value"],
      ["color-mix(in srgb, red 120%, blue)", "invalid-value"],
      ["color-mix(in lab, red, blue)", "unsupported-value"],
      ["color-mix(in srgb, lab(50% 0 0), blue)", "unsupported-function"],
    ],
  },
  opacity: {
    accepted: [
      ["0.5", "0.5"],
      ["50%", "50%"],
    ],
    rejected: [["half", "invalid-value"]],
  },
  "border-top-width": {
    accepted: [
      ["1px", "1px"],
      ["thin", "thin"],
    ],
    rejected: [["50%", "invalid-value"]],
  },
  "border-right-width": {
    accepted: [
      ["Medium", "medium"],
      ["0.1em", "0.1em"],
    ],
    rejected: [["1pt", "unsupported-unit"]],
  },
  "border-bottom-width": {
    accepted: [["0", "0"]],
    rejected: [["-1px", "invalid-value"]],
  },
  "border-left-width": {
    accepted: [["thick", "thick"]],
    rejected: [["inherit", "unsupported-value"]],
  },
  "border-top-style": {
    accepted: [["solid", "solid"]],
    rejected: [["wavy", "invalid-value"]],
  },
  "border-right-style": {
    accepted: [["DASHED", "dashed"]],
    rejected: [["1px", "invalid-value"]],
  },
  "border-bottom-style": {
    accepted: [["none", "none"]],
    rejected: [["unset", "unsupported-value"]],
  },
  "border-left-style": {
    accepted: [["dotted", "dotted"]],
    rejected: [["solid dotted", "invalid-value"]],
  },
  "border-top-color": {
    accepted: [
      ["#000000", "#000000"],
      ["hsla(0, 0%, 0%, .5)", "hsla(0,0%,0%,.5)"],
    ],
    rejected: [["lch(50% 0 0)", "unsupported-function"]],
  },
  "border-right-color": {
    accepted: [["rgb(1,2,3)", "rgb(1,2,3)"]],
    rejected: [["1px", "invalid-value"]],
  },
  "border-bottom-color": {
    accepted: [["Transparent", "transparent"]],
    rejected: [["initial", "unsupported-value"]],
  },
  "border-left-color": {
    accepted: [["#ffffff80", "#ffffff80"]],
    rejected: [["lab(50% 0 0)", "unsupported-function"]],
  },
  "border-top-left-radius": {
    accepted: [
      ["8px", "8px"],
      ["8px 4px", "8px 4px"],
      ["0.5rem", "0.5rem"],
    ],
    rejected: [["1pt", "unsupported-unit"]],
  },
  "border-top-right-radius": {
    accepted: [["50%", "50%"]],
    rejected: [["-1px", "invalid-value"]],
  },
  "border-bottom-right-radius": {
    accepted: [["0", "0"]],
    rejected: [["1px 2px 3px", "invalid-value"]],
  },
  "border-bottom-left-radius": {
    accepted: [["12PX", "12px"]],
    rejected: [["inherit", "unsupported-value"]],
  },
  "box-shadow": {
    accepted: [
      ["none", "none"],
      [
        "0 1px 2px 0 rgba(0,0,0,.5), inset 0 0 0 1px #000",
        "0 1px 2px 0 rgba(0,0,0,.5),inset 0 0 0 1px #000",
      ],
      ["1px 1px RED INSET", "1px 1px red inset"],
      ["0 0 1em hsl(0 0% 0%)", "0 0 1em hsl(0 0% 0%)"],
    ],
    rejected: [
      ["0 0 1pt red", "unsupported-unit"],
      ["0 0 1px lab(50% 0 0)", "unsupported-function"],
      ["red", "invalid-value"],
    ],
  },
  "font-family": {
    accepted: [
      ["Inter,  'Helvetica Neue', sans-serif", 'Inter,"Helvetica Neue",sans-serif'],
      ["Helvetica   Neue", "Helvetica Neue"],
    ],
    rejected: [
      ["10px", "invalid-value"],
      ["INHERIT", "unsupported-value"],
    ],
  },
  "font-size": {
    accepted: [
      ["16px", "16px"],
      ["larger", "larger"],
      ["1.2rem", "1.2rem"],
    ],
    rejected: [
      ["12pt", "unsupported-unit"],
      ["-1px", "invalid-value"],
    ],
  },
  "font-weight": {
    accepted: [
      ["bold", "bold"],
      ["600", "600"],
    ],
    rejected: [["1001", "invalid-value"]],
  },
  "font-style": {
    accepted: [
      ["Italic", "italic"],
      ["oblique 10deg", "oblique 10deg"],
      ["oblique -90deg", "oblique -90deg"],
      ["oblique 0.25turn", "oblique 0.25turn"],
      ["oblique 2rad", "oblique 2rad"],
    ],
    rejected: [["slanted", "invalid-value"]],
  },
  "line-height": {
    accepted: [
      ["normal", "normal"],
      ["1.5", "1.5"],
      ["24px", "24px"],
      ["1.5em", "1.5em"],
    ],
    rejected: [["1.5ex", "unsupported-unit"]],
  },
  "letter-spacing": {
    accepted: [
      ["normal", "normal"],
      ["-0.5px", "-0.5px"],
      ["0.1em", "0.1em"],
    ],
    rejected: [["0.1ch", "unsupported-unit"]],
  },
  "text-align": {
    accepted: [["Center", "center"]],
    rejected: [["middle", "invalid-value"]],
  },
  // Added for the Image node, through the "Extension" rule.
  "object-fit": {
    accepted: [
      ["Cover", "cover"],
      ["scale-down", "scale-down"],
    ],
    // `auto` is not an `object-fit` value; two keywords are not one.
    rejected: [
      ["auto", "invalid-value"],
      ["cover contain", "invalid-value"],
      ["inherit", "unsupported-value"],
    ],
  },
  "object-position": {
    accepted: [
      ["Right Bottom", "right bottom"],
      ["left 10px top 20%", "left 10px top 20%"],
      ["-10px 0", "-10px 0"],
      ["calc(50% - 4px) 0", "calc(50% - 4px) 0"],
    ],
    rejected: [
      ["1pt 2pt", "unsupported-unit"],
      ["red", "invalid-value"],
    ],
  },
  // Second wave (#56). Box
  "box-sizing": {
    accepted: [
      ["Border-Box", "border-box"],
      ["content-box", "content-box"],
    ],
    rejected: [["padding-box", "invalid-value"]],
  },
  "aspect-ratio": {
    accepted: [
      ["16 / 9", "16/9"],
      ["1", "1"],
      ["auto 4/3", "auto 4/3"],
    ],
    rejected: [
      ["-1", "invalid-value"],
      ["16:9", "invalid-value"],
    ],
  },
  "z-index": {
    accepted: [
      ["10", "10"],
      ["-1", "-1"],
      ["AUTO", "auto"],
    ],
    rejected: [
      ["1.5", "invalid-value"],
      ["unset", "unsupported-value"],
    ],
  },
  visibility: {
    accepted: [
      ["hidden", "hidden"],
      ["Visible", "visible"],
    ],
    rejected: [["none", "invalid-value"]],
  },
  // Display
  order: {
    accepted: [
      ["2", "2"],
      ["-1", "-1"],
    ],
    rejected: [["first", "invalid-value"]],
  },
  "align-content": {
    accepted: [
      ["space-between", "space-between"],
      ["Center", "center"],
    ],
    rejected: [["middle", "invalid-value"]],
  },
  // Grid
  "grid-template-columns": {
    accepted: [
      ["repeat(3, minmax(0, 1fr))", "repeat(3,minmax(0,1fr))"],
      ["200px 1FR", "200px 1fr"],
      ["repeat(auto-fill, minmax(120px, 1fr))", "repeat(auto-fill,minmax(120px,1fr))"],
      ["none", "none"],
    ],
    rejected: [
      ["-10px 1fr", "invalid-value"],
      ["[sidebar] 200px [main] 1fr", "unsupported-value"],
      ["fit-content(100px)", "unsupported-function"],
      ["10vw 1fr", "unsupported-unit"],
    ],
  },
  "grid-template-rows": {
    accepted: [["auto 1fr auto", "auto 1fr auto"]],
    rejected: [
      ["repeat(0, 1fr)", "invalid-value"],
      ["minmax(1fr, 2fr)", "invalid-value"],
    ],
  },
  "grid-auto-flow": {
    accepted: [
      ["Row Dense", "row dense"],
      ["column", "column"],
    ],
    rejected: [["diagonal", "invalid-value"]],
  },
  "grid-auto-columns": {
    accepted: [["minmax(100px, auto)", "minmax(100px,auto)"]],
    rejected: [["-1px", "invalid-value"]],
  },
  "grid-auto-rows": {
    accepted: [
      ["min-content", "min-content"],
      ["48px", "48px"],
    ],
    rejected: [["1pt", "unsupported-unit"]],
  },
  "grid-column-start": {
    accepted: [
      ["2", "2"],
      ["SPAN 2", "span 2"],
      ["-1", "-1"],
      ["auto", "auto"],
    ],
    rejected: [
      ["0", "invalid-value"],
      ["sidebar", "unsupported-value"],
    ],
  },
  "grid-column-end": {
    accepted: [["span 3", "span 3"]],
    rejected: [["span 0", "invalid-value"]],
  },
  "grid-row-start": {
    accepted: [["1", "1"]],
    rejected: [["1.5", "invalid-value"]],
  },
  "grid-row-end": {
    accepted: [["-1", "-1"]],
    rejected: [["header 2", "unsupported-value"]],
  },
  "justify-items": {
    accepted: [
      ["center", "center"],
      ["Start", "start"],
    ],
    rejected: [["middle", "invalid-value"]],
  },
  "justify-self": {
    accepted: [
      ["end", "end"],
      ["stretch", "stretch"],
    ],
    rejected: [["inherit", "unsupported-value"]],
  },
  // Text
  "white-space": {
    accepted: [
      ["nowrap", "nowrap"],
      ["Normal", "normal"],
      // On a Text node only (#72): a Frame refuses them.
      ["pre", "pre"],
      ["PRE-WRAP", "pre-wrap"],
    ],
    rejected: [
      ["pre-line", "unsupported-value"],
      ["break-spaces", "unsupported-value"],
      ["wrap", "unsupported-value"],
      ["10px", "invalid-value"],
    ],
  },
  "text-decoration-line": {
    accepted: [
      ["underline", "underline"],
      ["Underline Line-Through", "underline line-through"],
      ["none", "none"],
    ],
    rejected: [["strike", "invalid-value"]],
  },
  "text-decoration-color": {
    accepted: [["#3366FF", "#3366ff"]],
    rejected: [["1px", "invalid-value"]],
  },
  "text-decoration-style": {
    accepted: [["wavy", "wavy"]],
    rejected: [["bold", "invalid-value"]],
  },
  "text-decoration-thickness": {
    accepted: [
      ["2px", "2px"],
      ["from-font", "from-font"],
    ],
    rejected: [["2pt", "unsupported-unit"]],
  },
  "text-transform": {
    accepted: [
      ["UPPERCASE", "uppercase"],
      ["none", "none"],
    ],
    rejected: [
      ["full-width", "unsupported-value"],
      ["upper", "invalid-value"],
    ],
  },
  "text-overflow": {
    accepted: [["Ellipsis", "ellipsis"]],
    rejected: [
      ['"…"', "unsupported-value"],
      ["dots", "invalid-value"],
    ],
  },
  "overflow-wrap": {
    accepted: [["anywhere", "anywhere"]],
    rejected: [["wrap", "invalid-value"]],
  },
  "word-break": {
    accepted: [["break-all", "break-all"]],
    rejected: [["break", "invalid-value"]],
  },
  "font-variant-numeric": {
    accepted: [
      ["tabular-nums", "tabular-nums"],
      ["Tabular-Nums Slashed-Zero", "tabular-nums slashed-zero"],
    ],
    rejected: [["tabular-nums proportional-nums", "invalid-value"]],
  },
  "text-shadow": {
    accepted: [
      ["0 1px 2px rgba(0,0,0,.4)", "0 1px 2px rgba(0,0,0,.4)"],
      ["none", "none"],
    ],
    rejected: [
      ["0 0 -1px red", "invalid-value"],
      ["0 0 1px 1px red", "invalid-value"],
    ],
  },
  "vertical-align": {
    accepted: [
      ["middle", "middle"],
      ["-2px", "-2px"],
    ],
    rejected: [["center", "invalid-value"]],
  },
  // Background
  "background-image": {
    accepted: [
      ["linear-gradient(to right, #FFF, RED 50%)", "linear-gradient(to right,#fff,red 50%)"],
      [
        "radial-gradient(circle at center, red, blue)",
        "radial-gradient(circle at center,red,blue)",
      ],
      ["conic-gradient(from 90deg, red, blue)", "conic-gradient(from 90deg,red,blue)"],
      // Every part a gradient has before its stops, a band of one color and a midpoint.
      [
        "linear-gradient(in oklch longer hue 0.25turn, red 10% 30%, 40%, #00F8)",
        "linear-gradient(in oklch longer hue 0.25turn,red 10% 30%,40%,#00f8)",
      ],
      [
        "radial-gradient(40px 30% at right 10px top 20% in oklab, red, blue calc(50% + 2px))",
        "radial-gradient(40px 30% at right 10px top 20% in oklab,red,blue calc(50% + 2px))",
      ],
      [
        "radial-gradient(farthest-side circle, red, blue)",
        "radial-gradient(farthest-side circle,red,blue)",
      ],
      [
        "conic-gradient(from 45deg at 20% 30%, red 0deg 90deg, blue 0.5turn)",
        "conic-gradient(from 45deg at 20% 30%,red 0deg 90deg,blue 0.5turn)",
      ],
      [`url("${EXAMPLE_ASSET}")`, `url(${EXAMPLE_ASSET})`],
      [
        `url(${EXAMPLE_ASSET}), linear-gradient(red, blue)`,
        `url(${EXAMPLE_ASSET}),linear-gradient(red,blue)`,
      ],
      ["none", "none"],
    ],
    rejected: [
      ["url(https://example.com/a.png)", "unsupported-value"],
      [`url(${EXAMPLE_ASSET.toUpperCase()})`, "unsupported-value"],
      ["repeating-linear-gradient(red, blue 10px)", "unsupported-function"],
      ["red", "invalid-value"],
    ],
  },
  "background-position": {
    accepted: [
      ["center", "center"],
      ["right 10px top 20%", "right 10px top 20%"],
      ["0 0, center", "0 0,center"],
    ],
    rejected: [["middle", "invalid-value"]],
  },
  "background-size": {
    accepted: [
      ["Cover", "cover"],
      ["50% auto", "50% auto"],
    ],
    rejected: [["-1px", "invalid-value"]],
  },
  "background-repeat": {
    accepted: [
      ["no-repeat", "no-repeat"],
      ["repeat-x", "repeat-x"],
    ],
    rejected: [["once", "invalid-value"]],
  },
  "background-origin": {
    accepted: [["content-box", "content-box"]],
    rejected: [["margin-box", "invalid-value"]],
  },
  "background-clip": {
    accepted: [
      ["padding-box", "padding-box"],
      ["text", "text"],
    ],
    rejected: [["inherit", "unsupported-value"]],
  },
  // Effects
  transform: {
    accepted: [
      ["rotate(45deg)", "rotate(45deg)"],
      ["translateX(-50%) scale(1.1)", "translatex(-50%) scale(1.1)"],
      ["translate(10px, 20px) skew(10deg)", "translate(10px,20px) skew(10deg)"],
      ["rotate(0.25turn)", "rotate(0.25turn)"],
      ["none", "none"],
    ],
    rejected: [
      ["rotateX(45deg)", "unsupported-function"],
      ["translate3d(1px, 2px, 3px)", "unsupported-function"],
      ["rotate(45)", "invalid-value"],
    ],
  },
  "transform-origin": {
    accepted: [
      ["top left", "top left"],
      ["50% 50%", "50% 50%"],
      ["left top 2px", "left top 2px"],
    ],
    // A length only in its own place: horizontal, then vertical.
    rejected: [
      ["middle", "invalid-value"],
      ["top 1px", "invalid-value"],
    ],
  },
  filter: {
    accepted: [
      ["blur(4px)", "blur(4px)"],
      ["grayscale(100%) brightness(1.2)", "grayscale(100%) brightness(1.2)"],
      ["drop-shadow(0 2px 4px rgba(0,0,0,.3))", "drop-shadow(0 2px 4px rgba(0,0,0,.3))"],
      ["hue-rotate(-90deg)", "hue-rotate(-90deg)"],
    ],
    rejected: [
      ["blur(-1px)", "invalid-value"],
      ["brightness(-1)", "invalid-value"],
      ["drop-shadow(0 0 -1px red)", "invalid-value"],
      ["url(#shadow)", "unsupported-function"],
    ],
  },
  "backdrop-filter": {
    accepted: [["blur(12px) saturate(180%)", "blur(12px) saturate(180%)"]],
    rejected: [["saturate(-1)", "invalid-value"]],
  },
  "mix-blend-mode": {
    accepted: [
      ["multiply", "multiply"],
      ["Screen", "screen"],
    ],
    rejected: [["add", "invalid-value"]],
  },
  "outline-width": {
    accepted: [
      ["2px", "2px"],
      ["thin", "thin"],
    ],
    rejected: [["-1px", "invalid-value"]],
  },
  "outline-style": {
    accepted: [
      ["solid", "solid"],
      ["auto", "auto"],
    ],
    rejected: [["wavy", "invalid-value"]],
  },
  "outline-color": {
    accepted: [["#3366ff", "#3366ff"]],
    rejected: [["2px", "invalid-value"]],
  },
  "outline-offset": {
    accepted: [
      ["2px", "2px"],
      ["-1px", "-1px"],
    ],
    rejected: [["auto", "invalid-value"]],
  },
  // Third wave (#126). Text
  "text-wrap-style": {
    accepted: [
      ["balance", "balance"],
      ["Pretty", "pretty"],
      ["auto", "auto"],
    ],
    rejected: [["even", "invalid-value"]],
  },
  "text-underline-offset": {
    accepted: [
      ["4px", "4px"],
      ["-0.1EM", "-0.1em"],
      ["10%", "10%"],
      ["auto", "auto"],
    ],
    rejected: [
      ["from-font", "invalid-value"],
      ["2pt", "unsupported-unit"],
    ],
  },
  "text-indent": {
    accepted: [
      ["2em", "2em"],
      ["-10%", "-10%"],
      ["calc(1px + 5%)", "calc(1px + 5%)"],
    ],
    rejected: [
      ["auto", "invalid-value"],
      ["2ch", "unsupported-unit"],
    ],
  },
  "word-spacing": {
    accepted: [
      ["2px", "2px"],
      ["-0.1em", "-0.1em"],
      ["normal", "normal"],
    ],
    rejected: [["wide", "invalid-value"]],
  },
  "-webkit-line-clamp": {
    accepted: [
      ["3", "3"],
      ["none", "none"],
    ],
    rejected: [
      ["0", "invalid-value"],
      ["-1", "invalid-value"],
      ["1.5", "invalid-value"],
    ],
  },
  "-webkit-box-orient": {
    accepted: [["Vertical", "vertical"]],
    rejected: [
      ["horizontal", "unsupported-value"],
      ["column", "invalid-value"],
    ],
  },
  "-webkit-text-stroke-width": {
    accepted: [
      ["2px", "2px"],
      ["Thin", "thin"],
      ["0.05em", "0.05em"],
    ],
    rejected: [
      ["-1px", "invalid-value"],
      ["10%", "invalid-value"],
    ],
  },
  "-webkit-text-stroke-color": {
    accepted: [
      ["#3366FF", "#3366ff"],
      ["currentColor", "currentcolor"],
    ],
    rejected: [["1px", "invalid-value"]],
  },
  // Effects
  "clip-path": {
    accepted: [
      ["circle(50%)", "circle(50%)"],
      ["Circle(40px at 10px top)", "circle(40px at 10px top)"],
      ["circle(closest-side at center) border-box", "circle(closest-side at center) border-box"],
      ["ellipse(50% 25% at 50% 100%)", "ellipse(50% 25% at 50% 100%)"],
      ["inset(10px 20% round 4px 8px / 2px)", "inset(10px 20% round 4px 8px/2px)"],
      ["polygon(50% 0%, 100% 100%, 0% 100%)", "polygon(50% 0%,100% 100%,0% 100%)"],
      ["polygon(evenodd, 0 0, 100% 0, 50% 50%)", "polygon(evenodd,0 0,100% 0,50% 50%)"],
      ["none", "none"],
    ],
    rejected: [
      ["circle(-1px)", "invalid-value"],
      ["circle(farthest-corner)", "invalid-value"],
      ["ellipse(10px)", "invalid-value"],
      ["polygon(0)", "invalid-value"],
      ["inset(0 round -1px)", "invalid-value"],
      ["circle(10pt)", "unsupported-unit"],
      ['path("M0 0h1v1z")', "unsupported-function"],
      ["xywh(0 0 10px 10px)", "unsupported-function"],
      ["url(#shape)", "unsupported-function"],
    ],
  },
  translate: {
    accepted: [
      ["-50% 10px", "-50% 10px"],
      ["calc(10px + 5%)", "calc(10px + 5%)"],
      ["none", "none"],
    ],
    rejected: [
      ["10", "invalid-value"],
      ["10px 20px 0", "unsupported-value"],
    ],
  },
  rotate: {
    accepted: [
      ["45deg", "45deg"],
      ["-0.25TURN", "-0.25turn"],
      ["none", "none"],
    ],
    rejected: [
      ["45", "invalid-value"],
      ["z 45deg", "unsupported-value"],
      ["0 0 1 45deg", "unsupported-value"],
    ],
  },
  scale: {
    accepted: [
      ["1.1", "1.1"],
      ["110% -1", "110% -1"],
      ["none", "none"],
    ],
    rejected: [
      ["1.1px", "invalid-value"],
      ["1 1 1", "unsupported-value"],
    ],
  },
};

/**
 * 3D transforms given as input (#123), shared by `core`'s tests and the smoke test, which checks
 * that Chrome computes the same transform from each accepted one as from what `core` stores.
 * `accepted`: the value as written, and the 2D one stored in its place. `rejected`: with its reason.
 */
export const TRANSFORM_EXAMPLES: {
  accepted: [string, string][];
  rejected: [string, CssDiagnosticReason][];
} = {
  accepted: [
    ["rotate(12deg) translateZ(0)", "rotate(12deg)"],
    ["translateZ(0px)rotate(12deg)", "rotate(12deg)"],
    ["translate3d(10px, -50%, 0) rotate(3deg)", "translate(10px,-50%) rotate(3deg)"],
    ["TRANSLATE3D(calc(1px + 2px), 0, 0rem)", "translate(calc(1px + 2px),0)"],
    ["scale3d(1.1, 1.2, 1)", "scale(1.1,1.2)"],
    ["scaleZ(1) scale(2)", "scale(2)"],
    ["rotateZ(45deg)", "rotate(45deg)"],
    ["rotate3d(0, 0, 1, 45deg)", "rotate(45deg)"],
    ["rotateX(0) rotateY(0deg) skewX(4deg)", "skewx(4deg)"],
    // Nothing left to apply, but still a transform: a stacking context, as `none` is not.
    ["translateZ(0)", "translate(0,0)"],
    ["scaleZ(1) translateZ(0)", "translate(0,0)"],
  ],
  rejected: [
    ["rotate(12deg) translateZ(4px)", "unsupported-function"],
    ["translate3d(10px, 20px, 1px)", "unsupported-function"],
    ["translateZ(0) rotateX(45deg)", "unsupported-function"],
    ["scale3d(1, 1, 2)", "unsupported-function"],
    ["rotate3d(1, 0, 0, 45deg)", "unsupported-function"],
    ["perspective(800px) rotate(3deg)", "unsupported-function"],
    ["translate3d(1vw, 0, 0)", "unsupported-unit"],
    ["translateZ(0deg)", "invalid-value"],
    ["translateZ(0%)", "invalid-value"],
    ["translate3d(10px, 0)", "invalid-value"],
  ],
};

/**
 * Examples of every accepted shorthand, shared by `core`'s tests and the smoke test (which checks
 * that Chrome accepts each value and computes the same styles from it as from its longhands):
 * accepted values with the longhands they store, rejected ones with their reason and a part of the
 * message that explains it.
 */
export type ShorthandExamples = {
  accepted: readonly (readonly [string, Readonly<Record<string, string>>])[];
  rejected: readonly (readonly [string, CssDiagnosticReason, string])[];
};

const BORDER_SIDE = (side: string) =>
  ({
    accepted: [
      [
        "2px solid #EEE",
        {
          [`border-${side}-width`]: "2px",
          [`border-${side}-style`]: "solid",
          [`border-${side}-color`]: "#eee",
        },
      ],
      [
        "dashed",
        {
          [`border-${side}-width`]: "medium",
          [`border-${side}-style`]: "dashed",
          [`border-${side}-color`]: "currentcolor",
        },
      ],
    ],
    rejected: [
      ["1px solid red blue", "invalid-value", `not a valid value for \`border-${side}\``],
      ["1pt solid", "unsupported-unit", "`pt` is not supported"],
    ],
  }) as const;

const sides = (prefix: string, suffix: string, [top, right, bottom, left]: readonly string[]) => ({
  [`${prefix}top${suffix}`]: top as string,
  [`${prefix}right${suffix}`]: right as string,
  [`${prefix}bottom${suffix}`]: bottom as string,
  [`${prefix}left${suffix}`]: left as string,
});

/** A name that stands for one longhand: what it takes and what it refuses is the longhand's. */
const OTHER_NAME = (
  longhand: string,
  value: string,
  [refused, reason, hint]: ShorthandExamples["rejected"][number],
): ShorthandExamples => ({
  accepted: [[value, { [longhand]: value }]],
  rejected: [[refused, reason, `read as \`${longhand}: ${refused}\`: ${hint}`]],
});
const LOGICAL_LENGTH = (longhand: string): ShorthandExamples =>
  OTHER_NAME(longhand, "12px", ["10vw", "unsupported-unit", "`vw` is not supported"]);

const oneBorder = (side: string, width: string, style: string, color: string) => ({
  [`border-${side}-width`]: width,
  [`border-${side}-style`]: style,
  [`border-${side}-color`]: color,
});

/** For each shorthand of `SHORTHANDS`, in its order. */
export const SHORTHAND_EXAMPLES: Readonly<Record<Shorthand, ShorthandExamples>> = {
  margin: {
    accepted: [["4px auto", sides("margin-", "", ["4px", "auto", "4px", "auto"])]],
    rejected: [["1px 2px 3px 4px 5px", "invalid-value", "not a valid value for `margin`"]],
  },
  padding: {
    accepted: [["1px 2px 3px", sides("padding-", "", ["1px", "2px", "3px", "2px"])]],
    rejected: [["1px 2vw", "unsupported-unit", "no viewport"]],
  },
  inset: {
    accepted: [["0", sides("", "", ["0", "0", "0", "0"])]],
    rejected: [["1px 2px 3px 4px 5px", "invalid-value", "not a valid value for `inset`"]],
  },
  gap: {
    accepted: [["8px 4px", { "row-gap": "8px", "column-gap": "4px" }]],
    rejected: [["8px 4px 2px", "invalid-value", "not a valid value for `gap`"]],
  },
  overflow: {
    accepted: [["hidden", { "overflow-x": "hidden", "overflow-y": "hidden" }]],
    rejected: [["scroll scroll scroll", "invalid-value", "not a valid value for `overflow`"]],
  },
  border: {
    accepted: [
      [
        "1px solid red",
        {
          ...sides("border-", "-width", ["1px", "1px", "1px", "1px"]),
          ...sides("border-", "-style", ["solid", "solid", "solid", "solid"]),
          ...sides("border-", "-color", ["red", "red", "red", "red"]),
        },
      ],
    ],
    rejected: [["1px 2px solid", "invalid-value", "not a valid value for `border`"]],
  },
  "border-radius": {
    accepted: [
      [
        "4px 8px / 2px",
        {
          "border-top-left-radius": "4px 2px",
          "border-top-right-radius": "8px 2px",
          "border-bottom-right-radius": "4px 2px",
          "border-bottom-left-radius": "8px 2px",
        },
      ],
    ],
    rejected: [["4px / / 2px", "invalid-value", "not a valid value for `border-radius`"]],
  },
  flex: {
    accepted: [["1", { "flex-grow": "1", "flex-shrink": "1", "flex-basis": "0%" }]],
    rejected: [["1 2 3 4", "invalid-value", "not a valid value for `flex`"]],
  },
  "grid-column": {
    accepted: [["1 / span 2", { "grid-column-start": "1", "grid-column-end": "span 2" }]],
    rejected: [["1 / 2 / 3", "invalid-value", "not a valid value for `grid-column`"]],
  },
  "grid-row": {
    accepted: [["2", { "grid-row-start": "2", "grid-row-end": "auto" }]],
    rejected: [["1 / 2 / 3", "invalid-value", "not a valid value for `grid-row`"]],
  },
  "place-items": {
    accepted: [["center", { "align-items": "center", "justify-items": "center" }]],
    rejected: [["middle", "invalid-value", "not a valid value for `place-items`"]],
  },
  "place-content": {
    accepted: [["center end", { "align-content": "center", "justify-content": "end" }]],
    rejected: [["middle", "invalid-value", "not a valid value for `place-content`"]],
  },
  "place-self": {
    accepted: [["end", { "align-self": "end", "justify-self": "end" }]],
    rejected: [["middle", "invalid-value", "not a valid value for `place-self`"]],
  },
  background: {
    accepted: [
      [
        "red",
        {
          "background-image": "none",
          "background-position": "0% 0%",
          "background-size": "auto",
          "background-repeat": "repeat",
          "background-origin": "padding-box",
          "background-clip": "border-box",
          "background-color": "red",
        },
      ],
    ],
    rejected: [["fixed red", "unsupported-value", "no viewport"]],
  },
  "border-top": BORDER_SIDE("top"),
  "border-right": BORDER_SIDE("right"),
  "border-bottom": BORDER_SIDE("bottom"),
  "border-left": BORDER_SIDE("left"),
  "border-width": {
    accepted: [
      ["1px", sides("border-", "-width", ["1px", "1px", "1px", "1px"])],
      ["1px thin 2px", sides("border-", "-width", ["1px", "thin", "2px", "thin"])],
    ],
    rejected: [
      ["1px 2px 3px 4px 5px", "invalid-value", "not a valid value for `border-width`"],
      ["1vw", "unsupported-unit", "no viewport"],
    ],
  },
  "border-style": {
    accepted: [["solid none", sides("border-", "-style", ["solid", "none", "solid", "none"])]],
    rejected: [["solid wavy", "invalid-value", "not a valid value for `border-style`"]],
  },
  "border-color": {
    accepted: [
      ["red #00F transparent", sides("border-", "-color", ["red", "#00f", "transparent", "#00f"])],
    ],
    rejected: [
      ["red 1px", "invalid-value", "not a valid value for `border-color`"],
      ["lab(50% 0 0)", "unsupported-function", "`lab()`"],
    ],
  },
  outline: {
    accepted: [
      [
        "2px solid #3366ff",
        { "outline-width": "2px", "outline-style": "solid", "outline-color": "#3366ff" },
      ],
      [
        "auto",
        { "outline-width": "medium", "outline-style": "auto", "outline-color": "currentcolor" },
      ],
    ],
    rejected: [
      ["2px wavy", "invalid-value", "not a valid value for `outline`"],
      ["2pt solid", "unsupported-unit", "`pt` is not supported"],
    ],
  },
  "text-decoration": {
    accepted: [
      [
        "underline",
        {
          "text-decoration-line": "underline",
          "text-decoration-style": "solid",
          "text-decoration-color": "currentcolor",
          "text-decoration-thickness": "auto",
        },
      ],
      [
        "underline overline wavy red 2px",
        {
          "text-decoration-line": "underline overline",
          "text-decoration-style": "wavy",
          "text-decoration-color": "red",
          "text-decoration-thickness": "2px",
        },
      ],
    ],
    rejected: [
      ["underline underline", "invalid-value", "not a valid value for `text-decoration`"],
      ["underline 1vw", "unsupported-unit", "no viewport"],
    ],
  },
  "flex-flow": {
    accepted: [
      ["wrap column", { "flex-direction": "column", "flex-wrap": "wrap" }],
      ["row-reverse", { "flex-direction": "row-reverse", "flex-wrap": "nowrap" }],
    ],
    rejected: [["row column", "invalid-value", "not a valid value for `flex-flow`"]],
  },
  font: {
    accepted: [
      [
        "14px Inter, sans-serif",
        {
          "font-style": "normal",
          "font-weight": "normal",
          "font-size": "14px",
          "line-height": "normal",
          "font-family": "Inter,sans-serif",
          "font-variant-numeric": "normal",
        },
      ],
      [
        'italic 600 1.25rem/1.5 "SF Pro", Helvetica Neue, sans-serif',
        {
          "font-style": "italic",
          "font-weight": "600",
          "font-size": "1.25rem",
          "line-height": "1.5",
          "font-family": '"SF Pro",Helvetica Neue,sans-serif',
          "font-variant-numeric": "normal",
        },
      ],
      [
        "normal bold 12px/20px serif",
        {
          "font-style": "normal",
          "font-weight": "bold",
          "font-size": "12px",
          "line-height": "20px",
          "font-family": "serif",
          "font-variant-numeric": "normal",
        },
      ],
      [
        "oblique calc(10deg + 5deg) 14px Inter",
        {
          "font-style": "oblique calc(10deg + 5deg)",
          "font-weight": "normal",
          "font-size": "14px",
          "line-height": "normal",
          "font-family": "Inter",
          "font-variant-numeric": "normal",
        },
      ],
      [
        "oblique calc(100deg) 12px serif",
        {
          "font-style": "oblique calc(100deg)",
          "font-weight": "normal",
          "font-size": "12px",
          "line-height": "normal",
          "font-family": "serif",
          "font-variant-numeric": "normal",
        },
      ],
      [
        "calc(500) medium serif",
        {
          "font-style": "normal",
          "font-weight": "calc(500)",
          "font-size": "medium",
          "line-height": "normal",
          "font-family": "serif",
          "font-variant-numeric": "normal",
        },
      ],
      [
        "calc(12px + 1em)/calc(1.5 * 1) serif",
        {
          "font-style": "normal",
          "font-weight": "normal",
          "font-size": "calc(12px + 1em)",
          "line-height": "calc(1.5*1)",
          "font-family": "serif",
          "font-variant-numeric": "normal",
        },
      ],
    ],
    rejected: [
      ["14px", "invalid-value", "`[style] [weight] size[/line-height] family`"],
      ["oblique 100deg 12px serif", "invalid-value", "an oblique angle is from -90deg to 90deg"],
      ["oblique 101grad 12px serif", "invalid-value", "an oblique angle is from -90deg to 90deg"],
      ["-webkit-control", "unsupported-value", "a system font, is not supported"],
      ["caption", "unsupported-value", "a system font, is not supported: write the longhands"],
      ["small-caps 12px serif", "unsupported-value", "`font-variant-caps`"],
      ["condensed 12px serif", "unsupported-value", "`font-stretch`"],
      ["12pt serif", "unsupported-unit", "`pt` is not supported"],
    ],
  },
  "padding-inline": {
    accepted: [
      ["16px", { "padding-left": "16px", "padding-right": "16px" }],
      ["8px 4px", { "padding-left": "8px", "padding-right": "4px" }],
    ],
    rejected: [["1px 2px 3px", "invalid-value", "not a valid value for `padding-inline`"]],
  },
  "padding-block": {
    accepted: [["8px 4px", { "padding-top": "8px", "padding-bottom": "4px" }]],
    rejected: [["-1px", "invalid-value", "not a valid value for `padding-block`"]],
  },
  "margin-inline": {
    accepted: [
      ["4px 8px", { "margin-left": "4px", "margin-right": "8px" }],
      ["auto", { "margin-left": "auto", "margin-right": "auto" }],
    ],
    rejected: [["1px 2px 3px", "invalid-value", "not a valid value for `margin-inline`"]],
  },
  "margin-block": {
    accepted: [["0 24px", { "margin-top": "0", "margin-bottom": "24px" }]],
    rejected: [["1vh", "unsupported-unit", "no viewport"]],
  },
  // Third wave (#126).
  "inset-inline": {
    accepted: [["0 auto", { left: "0", right: "auto" }]],
    rejected: [["1px 2px 3px", "invalid-value", "not a valid value for `inset-inline`"]],
  },
  "inset-block": {
    accepted: [["8px", { top: "8px", bottom: "8px" }]],
    rejected: [["1vh", "unsupported-unit", "no viewport"]],
  },
  "border-inline": {
    accepted: [
      [
        "2px solid red",
        {
          ...oneBorder("left", "2px", "solid", "red"),
          ...oneBorder("right", "2px", "solid", "red"),
        },
      ],
    ],
    rejected: [["1px solid red blue", "invalid-value", "not a valid value for `border-"]],
  },
  "border-block": {
    accepted: [
      [
        "dashed",
        {
          ...oneBorder("top", "medium", "dashed", "currentcolor"),
          ...oneBorder("bottom", "medium", "dashed", "currentcolor"),
        },
      ],
    ],
    rejected: [["1pt solid", "unsupported-unit", "`pt` is not supported"]],
  },
  "border-inline-start": {
    accepted: [["4px solid #EEE", oneBorder("left", "4px", "solid", "#eee")]],
    rejected: [["1px solid red blue", "invalid-value", "not a valid value for `border-"]],
  },
  "border-inline-end": {
    accepted: [["4px solid #EEE", oneBorder("right", "4px", "solid", "#eee")]],
    rejected: [["1px solid red blue", "invalid-value", "not a valid value for `border-"]],
  },
  "border-block-start": {
    accepted: [["4px solid #EEE", oneBorder("top", "4px", "solid", "#eee")]],
    rejected: [["1px solid red blue", "invalid-value", "not a valid value for `border-"]],
  },
  "border-block-end": {
    accepted: [["4px solid #EEE", oneBorder("bottom", "4px", "solid", "#eee")]],
    rejected: [["1px solid red blue", "invalid-value", "not a valid value for `border-"]],
  },
  "grid-area": {
    accepted: [
      [
        "1 / 2 / span 2 / -1",
        {
          "grid-row-start": "1",
          "grid-column-start": "2",
          "grid-row-end": "span 2",
          "grid-column-end": "-1",
        },
      ],
      [
        "2 / 3",
        {
          "grid-row-start": "2",
          "grid-column-start": "3",
          "grid-row-end": "auto",
          "grid-column-end": "auto",
        },
      ],
    ],
    rejected: [
      ["1 / 2 / 3 / 4 / 5", "invalid-value", "not a valid value for `grid-area`"],
      ["header", "unsupported-value", "named grid lines"],
    ],
  },
  "text-wrap": {
    accepted: [
      ["balance", { "text-wrap-style": "balance" }],
      ["wrap Pretty", { "text-wrap-style": "pretty" }],
      ["wrap", { "text-wrap-style": "auto" }],
    ],
    rejected: [
      ["nowrap", "unsupported-value", "`white-space: nowrap`"],
      ["even", "invalid-value", "not a valid value for `text-wrap`"],
    ],
  },
  "-webkit-text-stroke": {
    accepted: [
      ["#EEE 2px", { "-webkit-text-stroke-width": "2px", "-webkit-text-stroke-color": "#eee" }],
      [
        "thin",
        { "-webkit-text-stroke-width": "thin", "-webkit-text-stroke-color": "currentcolor" },
      ],
      ["red", { "-webkit-text-stroke-width": "0", "-webkit-text-stroke-color": "red" }],
    ],
    rejected: [
      ["-1px red", "invalid-value", "not a valid value for `-webkit-text-stroke`"],
      ["1pt red", "unsupported-unit", "`pt` is not supported"],
    ],
  },
  "margin-inline-start": LOGICAL_LENGTH("margin-left"),
  "margin-inline-end": LOGICAL_LENGTH("margin-right"),
  "margin-block-start": LOGICAL_LENGTH("margin-top"),
  "margin-block-end": LOGICAL_LENGTH("margin-bottom"),
  "padding-inline-start": LOGICAL_LENGTH("padding-left"),
  "padding-inline-end": LOGICAL_LENGTH("padding-right"),
  "padding-block-start": LOGICAL_LENGTH("padding-top"),
  "padding-block-end": LOGICAL_LENGTH("padding-bottom"),
  "inset-inline-start": LOGICAL_LENGTH("left"),
  "inset-inline-end": LOGICAL_LENGTH("right"),
  "inset-block-start": LOGICAL_LENGTH("top"),
  "inset-block-end": LOGICAL_LENGTH("bottom"),
  "inline-size": LOGICAL_LENGTH("width"),
  "block-size": LOGICAL_LENGTH("height"),
  "min-inline-size": LOGICAL_LENGTH("min-width"),
  "min-block-size": LOGICAL_LENGTH("min-height"),
  "max-inline-size": LOGICAL_LENGTH("max-width"),
  "max-block-size": LOGICAL_LENGTH("max-height"),
  "-webkit-background-clip": OTHER_NAME("background-clip", "text", [
    "inherit",
    "unsupported-value",
    "`inherit` is not supported",
  ]),
  "-webkit-clip-path": OTHER_NAME("clip-path", "circle(50%)", [
    "circle(-1px)",
    "invalid-value",
    "not a valid value for `clip-path`",
  ]),
};

/** Pieces `cssValueVariants` adds to a value: math, grid, colors, gradients, transforms, operators. */
const EXTRA_PIECES = [
  "calc(1px + 2px)",
  "calc(50% - 1rem)",
  "min(1px, 2%)",
  "max(1em, 2px)",
  "clamp(1px, 2em, 3rem)",
  "calc(2 * 3)",
  "calc(10deg * 2)",
  "0",
  "-1",
  "1",
  "2.5",
  "+",
  "-",
  "auto",
  "none",
  "span 2",
  "1fr",
  "minmax(0, 1fr)",
  "repeat(2, 1fr)",
  "red",
  "#fff",
  "hsl(0 0% 0%)",
  "oklch(50% 0.1 30)",
  "color-mix(in srgb, red, blue)",
  "circle(40%)",
  "polygon(0 0, 10px 0, 5px 5px)",
  "linear-gradient(red, blue)",
  "rotate(10deg)",
  "blur(2px)",
  "center",
  "top",
  "/",
  ",",
] as const;
const VARIANT_UNITS = ["px", "em", "rem", "fr", "deg", "turn", "%", "", "vw", "pt"] as const;

/**
 * `[property, value]` pairs made from the accepted examples of `CSS_EXAMPLES`, changed at random:
 * numbers negated or zeroed, units swapped, pieces added before or after, two values joined. Most
 * are rejected; those `validateDeclaration` accepts must be accepted by Chrome too (smoke test).
 */
export function cssValueVariants(random: () => number, perExample: number): [string, string][] {
  const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)] as T;
  const variants: [string, string][] = [];
  for (const [property, { accepted }] of Object.entries(CSS_EXAMPLES)) {
    for (const [, canonical] of accepted) {
      for (let i = 0; i < perExample; i++) {
        const roll = random();
        let value = canonical;
        if (roll < 0.25) {
          value = value.replace(/-?\d*\.?\d+/g, (number) => {
            if (random() < 0.4) return number.startsWith("-") ? number.slice(1) : `-${number}`;
            return random() < 0.3 ? "0" : number;
          });
        } else if (roll < 0.45) {
          value = value.replace(/(\d)(px|em|rem|fr|deg|turn|%)/g, (_, digit: string) => {
            return digit + pick(VARIANT_UNITS);
          });
        } else if (roll < 0.65) value = `${value} ${pick(EXTRA_PIECES)}`;
        else if (roll < 0.8) value = `${pick(EXTRA_PIECES)} ${value}`;
        else if (roll < 0.9) value = `${value}, ${pick(accepted)[1]}`;
        else value = value.replace(/\d+/, () => pick(EXTRA_PIECES));
        variants.push([property, value]);
      }
    }
  }
  return variants;
}

/** The tokens of `TOKEN_EXAMPLES`, in two modes so each example holds in both. */
export const EXAMPLE_TOKENS: Tokens = {
  modes: ["light", "dark"],
  items: {
    "--space": { type: "dimension", values: { light: "8px", dark: "10px" } },
    "--gutter": { type: "dimension", values: { light: "12px", dark: "1rem" } },
    "--radius": { type: "dimension", values: { light: "6px", dark: "25%" } },
    "--hairline": { type: "dimension", values: { light: "1px", dark: "2px" } },
    "--line": { type: "color", values: { light: "#d0d5dd", dark: "#344054" } },
    "--brand": { type: "color", values: { light: "#3366ff", dark: "oklch(70% 0.1 250)" } },
    "--sunset": {
      type: "gradient",
      values: { light: "linear-gradient(red, blue)", dark: "radial-gradient(#fff, #000)" },
    },
    "--grow": { type: "number", values: { light: "1", dark: "2" } },
    "--none": { type: "dimension", values: { light: "0", dark: "0" } },
    "--fade": { type: "number", values: { light: "0.4", dark: "0.8" } },
    "--tint": { type: "dimension", values: { light: "80%", dark: "60%" } },
    "--body": { type: "fontFamily", values: { light: "Inter, Arial", dark: "Georgia" } },
    "--lift": {
      type: "shadow",
      values: { light: "0 1px 2px #000000", dark: "0 4px 8px 1px rgb(0 0 0 / 0.5)" },
    },
    "--edge": { type: "color", values: { light: "var(--line)", dark: "var(--brand)" } },
  },
};

/**
 * A declaration with tokens of `EXAMPLE_TOKENS` that `core` accepts (#124): the longhands it stores,
 * and the diagnostics it gives (only `var-fallback-used`, the declaration being kept).
 */
export type TokenExample = {
  declaration: string;
  styles: Readonly<Record<string, string>>;
  diagnostics?: readonly CssDiagnosticReason[];
};

const fourSides = (prefix: string, suffix: string, values: readonly string[]) => {
  const [top, right = top, bottom = top, left = right] = values as [string, ...string[]];
  return {
    [`${prefix}top${suffix}`]: top,
    [`${prefix}right${suffix}`]: right,
    [`${prefix}bottom${suffix}`]: bottom,
    [`${prefix}left${suffix}`]: left,
  };
};
const corners = (values: readonly string[]) => {
  const [tl, tr = tl, br = tl, bl = tr] = values as [string, ...string[]];
  return {
    "border-top-left-radius": tl,
    "border-top-right-radius": tr,
    "border-bottom-right-radius": br,
    "border-bottom-left-radius": bl,
  };
};
const borderOf = (width: string, style: string, color: string) => ({
  ...fourSides("border-", "-width", [width]),
  ...fourSides("border-", "-style", [style]),
  ...fourSides("border-", "-color", [color]),
});
const backgroundOf = (image: string, color: string, repeat = "repeat") => ({
  "background-image": image,
  "background-position": "0% 0%",
  "background-size": "auto",
  "background-repeat": repeat,
  "background-origin": "padding-box",
  "background-clip": "border-box",
  "background-color": color,
});

/**
 * Tokens in shorthands and fallbacks (#124) and inside a value (#160), shared by `core`'s tests, the HTML round trip and the
 * smoke test, which checks in Chrome that each declaration as written and the longhands `core`
 * stores compute the same values, in every mode, as the literals the tokens stand for.
 */
export const TOKEN_EXAMPLES: {
  accepted: readonly TokenExample[];
  rejected: readonly (readonly [string, CssDiagnosticReason])[];
} = {
  accepted: [
    // A whole `var()` as each part of a shorthand.
    {
      declaration: "gap: var(--space)",
      styles: { "row-gap": "var(--space)", "column-gap": "var(--space)" },
    },
    {
      declaration: "gap: var(--space) var(--gutter)",
      styles: { "row-gap": "var(--space)", "column-gap": "var(--gutter)" },
    },
    {
      declaration: "padding: var(--space) var(--gutter)",
      styles: fourSides("padding-", "", ["var(--space)", "var(--gutter)"]),
    },
    {
      declaration: "margin: var(--space) auto 0",
      styles: fourSides("margin-", "", ["var(--space)", "auto", "0"]),
    },
    { declaration: "inset: 0 var(--space)", styles: fourSides("", "", ["0", "var(--space)"]) },
    { declaration: "border-radius: var(--radius)", styles: corners(["var(--radius)"]) },
    {
      declaration: "border-radius: var(--radius) 0",
      styles: corners(["var(--radius)", "0"]),
    },
    {
      declaration: "border: 1px solid var(--line)",
      styles: borderOf("1px", "solid", "var(--line)"),
    },
    {
      declaration: "border: var(--line) dashed var(--hairline)",
      styles: borderOf("var(--hairline)", "dashed", "var(--line)"),
    },
    { declaration: "background: var(--brand)", styles: backgroundOf("none", "var(--brand)") },
    {
      declaration: "background: var(--sunset) no-repeat",
      styles: backgroundOf("var(--sunset)", "transparent", "no-repeat"),
    },
    {
      declaration: "background: var(--sunset) var(--brand)",
      styles: backgroundOf("var(--sunset)", "var(--brand)"),
    },
    {
      declaration: "background: var(--sunset) var(--space) / var(--gutter) no-repeat",
      styles: {
        ...backgroundOf("var(--sunset)", "transparent", "no-repeat"),
        "background-position": "var(--space)",
        "background-size": "var(--gutter)",
      },
    },
    // A unitless `0` dimension is a width in `border`, as in CSS; an alias is read by its type.
    {
      declaration: "border: var(--none) solid var(--edge)",
      styles: borderOf("var(--none)", "solid", "var(--edge)"),
    },
    {
      declaration: "gap: var(--none) var(--space)",
      styles: { "row-gap": "var(--none)", "column-gap": "var(--space)" },
    },
    // A fallback: dropped when the token exists, written in its place when it does not.
    { declaration: "color: var(--brand, red)", styles: { color: "var(--brand)" } },
    {
      declaration: "padding: var(--space, 4px) 0",
      styles: fourSides("padding-", "", ["var(--space)", "0"]),
    },
    {
      declaration: "color: var(--missing, #ff0000)",
      styles: { color: "#ff0000" },
      diagnostics: ["var-fallback-used"],
    },
    {
      declaration: "color: var(--missing, var(--brand))",
      styles: { color: "var(--brand)" },
      diagnostics: ["var-fallback-used"],
    },
    {
      declaration: "padding: var(--missing, 4px 8px)",
      styles: fourSides("padding-", "", ["4px", "8px"]),
      diagnostics: ["var-fallback-used"],
    },
    {
      declaration: "width: calc(var(--missing, 8px) * 2)",
      styles: { width: "calc(8px*2)" },
      diagnostics: ["var-fallback-used"],
    },
    // A fallback is substituted as CSS tokens: it never merges with the text next to it.
    {
      declaration: "padding: var(--missing, 8px)0",
      styles: fourSides("padding-", "", ["8px", "0"]),
      diagnostics: ["var-fallback-used"],
    },
    // Several fallbacks of one declaration: one diagnostic.
    {
      declaration: "padding: var(--missing, 4px) var(--absent, 8px)",
      styles: fourSides("padding-", "", ["4px", "8px"]),
      diagnostics: ["var-fallback-used"],
    },
    // Inside a value (#160): a math function, a function's argument, one layer or one part.
    { declaration: "width: calc(var(--space) * 2)", styles: { width: "calc(var(--space)*2)" } },
    {
      declaration: "width: CALC(VAR( --space ) + 10%)",
      styles: { width: "calc(var(--space) + 10%)" },
    },
    {
      declaration: "height: clamp(var(--space), 5%, calc(var(--fade) * var(--gutter)))",
      styles: { height: "clamp(var(--space),5%,calc(var(--fade)*var(--gutter)))" },
    },
    {
      declaration: "width: calc(var(--space, 4px) * 2)",
      styles: { width: "calc(var(--space)*2)" },
    },
    {
      declaration: "width: calc(var(--missing, 8px) + var(--space))",
      styles: { width: "calc(8px + var(--space))" },
      diagnostics: ["var-fallback-used"],
    },
    {
      declaration: "box-shadow: 0 1px 2px var(--line)",
      styles: { "box-shadow": "0 1px 2px var(--line)" },
    },
    {
      declaration: "box-shadow: inset 0 0 0 var(--hairline) var(--brand), var(--lift)",
      styles: { "box-shadow": "inset 0 0 0 var(--hairline) var(--brand),var(--lift)" },
    },
    {
      declaration: "text-shadow: 0 var(--hairline) 0 var(--line)",
      styles: { "text-shadow": "0 var(--hairline) 0 var(--line)" },
    },
    {
      declaration:
        "background-image: linear-gradient(90deg, var(--brand), var(--line) var(--tint))",
      styles: { "background-image": "linear-gradient(90deg,var(--brand),var(--line) var(--tint))" },
    },
    {
      declaration: "background-image: var(--sunset), radial-gradient(var(--edge), red)",
      styles: { "background-image": "var(--sunset),radial-gradient(var(--edge),red)" },
    },
    {
      declaration: "background-position: var(--space) center",
      styles: { "background-position": "var(--space) center" },
    },
    {
      declaration: "color: rgb(0 0 0 / var(--fade))",
      styles: { color: "rgb(0 0 0/var(--fade))" },
    },
    // A mix (#126): a color, its share, and a shorthand that holds it.
    {
      declaration: "color: color-mix(in oklab, var(--brand) 20%, transparent)",
      styles: { color: "color-mix(in oklab,var(--brand) 20%,transparent)" },
    },
    {
      declaration: "background: color-mix(in srgb, var(--brand) var(--tint), var(--line))",
      styles: backgroundOf("none", "color-mix(in srgb,var(--brand) var(--tint),var(--line))"),
    },
    {
      declaration: "border: 1px solid color-mix(in srgb, var(--line) 40%, #fff)",
      styles: borderOf("1px", "solid", "color-mix(in srgb,var(--line) 40%,#fff)"),
    },
    // One side of a border, as `border` takes them (#119).
    ...(["top", "right", "bottom", "left"] as const).flatMap((side) => [
      {
        declaration: `border-${side}: 1px solid var(--line)`,
        styles: oneBorder(side, "1px", "solid", "var(--line)"),
      },
      {
        declaration: `border-${side}: var(--edge) dashed calc(var(--hairline) * 2)`,
        styles: oneBorder(side, "calc(var(--hairline)*2)", "dashed", "var(--edge)"),
      },
    ]),
    {
      declaration: "border-top: var(--none) solid var(--line)",
      styles: oneBorder("top", "var(--none)", "solid", "var(--line)"),
    },
    {
      declaration: "border-left: var(--hairline) solid",
      styles: oneBorder("left", "var(--hairline)", "solid", "currentcolor"),
    },
    {
      declaration: "border-bottom: 1px solid color-mix(in srgb, var(--line) 40%, #fff)",
      styles: oneBorder("bottom", "1px", "solid", "color-mix(in srgb,var(--line) 40%,#fff)"),
    },
    {
      declaration: "border-right: 1px solid var(--missing, var(--brand))",
      styles: oneBorder("right", "1px", "solid", "var(--brand)"),
      diagnostics: ["var-fallback-used"],
    },
    // Logical names, by position, and another name of a property (#126).
    {
      declaration: "padding-inline: var(--space) calc(var(--gutter) * 2)",
      styles: { "padding-left": "var(--space)", "padding-right": "calc(var(--gutter)*2)" },
    },
    {
      declaration: "inset-block: var(--space)",
      styles: { top: "var(--space)", bottom: "var(--space)" },
    },
    { declaration: "margin-inline-end: var(--space)", styles: { "margin-right": "var(--space)" } },
    {
      declaration: "-webkit-text-stroke: var(--hairline) var(--brand)",
      styles: {
        "-webkit-text-stroke-width": "var(--hairline)",
        "-webkit-text-stroke-color": "var(--brand)",
      },
    },
    {
      declaration: "clip-path: inset(var(--space) round var(--gutter))",
      styles: { "clip-path": "inset(var(--space) round var(--gutter))" },
    },
    {
      declaration: "translate: calc(-1 * var(--space)) var(--none)",
      styles: { translate: "calc(-1*var(--space)) var(--none)" },
    },
    {
      declaration: "color: hsl(210 var(--tint) 50%)",
      styles: { color: "hsl(210 var(--tint) 50%)" },
    },
    {
      declaration: "font-family: var(--body), serif",
      styles: { "font-family": "var(--body),serif" },
    },
    {
      declaration: "transform: translate(var(--space), calc(-1 * var(--gutter)))",
      styles: { transform: "translate(var(--space),calc(-1*var(--gutter)))" },
    },
    { declaration: "filter: blur(var(--space))", styles: { filter: "blur(var(--space))" } },
    {
      declaration: "grid-template-columns: var(--space) minmax(var(--gutter), 1fr)",
      styles: { "grid-template-columns": "var(--space) minmax(var(--gutter),1fr)" },
    },
    {
      declaration: "border-top-left-radius: var(--radius) var(--space)",
      styles: { "border-top-left-radius": "var(--radius) var(--space)" },
    },
    // The same in a part of a shorthand, or where a part is only part of a longhand.
    {
      declaration: "padding: calc(var(--space) * 2) var(--gutter)",
      styles: fourSides("padding-", "", ["calc(var(--space)*2)", "var(--gutter)"]),
    },
    {
      declaration: "margin: calc(-1 * var(--space)) auto",
      styles: fourSides("margin-", "", ["calc(-1*var(--space))", "auto"]),
    },
    {
      declaration: "border: calc(var(--hairline) * 2) solid var(--line)",
      styles: borderOf("calc(var(--hairline)*2)", "solid", "var(--line)"),
    },
    {
      declaration: "border-radius: var(--radius) / 4px",
      styles: corners(["var(--radius) 4px"]),
    },
    {
      declaration: "background: linear-gradient(var(--brand), var(--line)) no-repeat",
      styles: backgroundOf("linear-gradient(var(--brand),var(--line))", "transparent", "no-repeat"),
    },
    {
      declaration: "background: hsl(210 var(--tint) 50% / var(--fade))",
      styles: backgroundOf("none", "hsl(210 var(--tint) 50%/var(--fade))"),
    },
    {
      declaration: "background: var(--space) var(--sunset), var(--brand)",
      styles: {
        "background-image": "var(--sunset),none",
        "background-position": "var(--space),0% 0%",
        "background-size": "auto,auto",
        "background-repeat": "repeat,repeat",
        "background-origin": "padding-box,padding-box",
        "background-clip": "border-box,border-box",
        "background-color": "var(--brand)",
      },
    },
  ],
  rejected: [
    // A shorthand that takes no token.
    ["flex: var(--grow)", "var-in-shorthand-not-supported"],
    ["grid-row: var(--grow)", "var-in-shorthand-not-supported"],
    ["border-color: var(--line)", "var-in-shorthand-not-supported"],
    ["border-inline-start: 1px solid var(--line)", "var-in-shorthand-not-supported"],
    // A token whose type, or value in a mode, does not fit.
    ["padding: var(--line)", "invalid-value"],
    ["border: var(--grow) solid", "token-mismatch"],
    ["border: var(--radius) solid", "token-mismatch"],
    ["border-top: var(--grow) solid", "token-mismatch"],
    ["border-left: var(--radius) solid", "token-mismatch"],
    ["border-right: 1px solid var(--missing)", "unknown-token"],
    ["border-bottom: var(--line) solid var(--brand)", "invalid-value"],
    // What the tokens leave does not fit, in a mode or whatever they hold.
    ["width: calc(var(--brand) * 2)", "token-mismatch"],
    ["width: calc(var(--none) + 8px)", "token-mismatch"],
    ["width: calc(1px +var(--space))", "token-mismatch"],
    ["width: var(--fade)px", "token-mismatch"],
    // A fallback adds no space the value does not have: CSS needs one after `+`.
    ["width: calc(1px +var(--missing, 8px))", "invalid-value"],
    ["border-top-style: solid var(--line)", "token-mismatch"],
    ["border: calc(var(--radius) * 2) solid", "token-mismatch"],
    ["padding: calc(var(--lift) * 2)", "token-mismatch"],
    ["color: color-mix(in lab, var(--brand), red)", "unsupported-value"],
    ["color: light-dark(var(--brand), red)", "unsupported-function"],
    ["width: calc(var(--missing) * 2)", "unknown-token"],
    ["width: calc(var(space) * 2)", "invalid-value"],
    // An unknown token, with no fallback or an empty one; a fallback that does not fit.
    ["gap: var(--missing)", "unknown-token"],
    ["color: var(--missing,)", "unknown-token"],
    ["color: var(--missing, 8px)", "invalid-value"],
    ["gap: var(--missing, red)", "invalid-value"],
    ["width: var(--missing, 8)px", "invalid-value"],
    // A malformed `var()` is the reason given, before an unknown token, as in a longhand.
    ["padding: var(--missing) var(space)", "invalid-value"],
    ["background-position: var(--missing) var(space)", "invalid-value"],
    // Not a custom property name: CSS refuses the whole declaration, fallback included.
    ["width: var(missing, 8px)", "invalid-value"],
    ["width: var(--missing, var(missing, 8px))", "invalid-value"],
  ],
};

/**
 * The reasons of `TOKEN_EXAMPLES.rejected` for a declaration Chrome ignores too, in every mode:
 * the smoke test checks that each computes as no declaration at all.
 */
export const IGNORED_BY_CHROME: ReadonlySet<CssDiagnosticReason> = new Set([
  "invalid-value",
  "unknown-token",
]);
