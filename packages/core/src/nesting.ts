import type { NodeTag } from "./document.ts";

/**
 * The HTML nesting rule: the model only holds trees that an HTML parser reads back identically,
 * or the HTML round trip breaks. Checked against `parse5` on every nesting chain of the tags up to
 * 4 levels deep. Deliberately a little stricter than the parser, so it stays simple to state.
 */
export type NestingViolation =
  /** A tag other than `span`, `a`, `label`, `button`, `img` or `svg` under a `p`: the parser closes the `p`. */
  | "block-in-p"
  /** An `h1`–`h6` as the direct child of an `h1`–`h6`: the parser closes the parent heading. */
  | "heading-in-heading"
  | "a-in-a"
  | "button-in-button"
  /** An `li` under an `li` with no `ul` or `ol` in between: the parser makes them siblings. */
  | "li-in-li";

/** What the rule needs to know about a node's ancestors. */
export type NestingContext = {
  readonly inP: boolean;
  readonly inA: boolean;
  readonly inButton: boolean;
  /** The nearest `li`, `ul` or `ol` ancestor is an `li`. */
  readonly inLi: boolean;
  readonly parentIsHeading: boolean;
};

/** The context of a page's direct children. */
export const PAGE_CONTEXT: NestingContext = {
  inP: false,
  inA: false,
  inButton: false,
  inLi: false,
  parentIsHeading: false,
};

/**
 * `img` and `svg` are phrasing content the parser never moves (`img` is void, `svg` opens foreign
 * content): they may sit anywhere.
 */
const ALLOWED_IN_P: ReadonlySet<NodeTag> = new Set(["span", "a", "label", "button", "img", "svg"]);
const HEADINGS: ReadonlySet<NodeTag> = new Set(["h1", "h2", "h3", "h4", "h5", "h6"]);

/** Why `tag` cannot sit in `context`, or `undefined` when it can. */
export function nestingViolation(
  context: NestingContext,
  tag: NodeTag,
): { reason: NestingViolation; message: string } | undefined {
  if (context.inP && !ALLOWED_IN_P.has(tag)) {
    return {
      reason: "block-in-p",
      message: `\`${tag}\` cannot be inside a \`p\`: only span, a, label, button, img and svg can.`,
    };
  }
  if (context.parentIsHeading && HEADINGS.has(tag)) {
    return {
      reason: "heading-in-heading",
      message: `\`${tag}\` cannot be the direct child of a heading.`,
    };
  }
  if (context.inA && tag === "a") {
    return { reason: "a-in-a", message: "An `a` cannot be inside another `a`." };
  }
  if (context.inButton && tag === "button") {
    return {
      reason: "button-in-button",
      message: "A `button` cannot be inside another `button`.",
    };
  }
  if (context.inLi && tag === "li") {
    return {
      reason: "li-in-li",
      message: "An `li` cannot be inside another `li` without a `ul` or `ol` in between.",
    };
  }
  return undefined;
}

/** The context of the children of a `tag` node sitting in `context`. An `img` or an `svg` has none. */
export function enterTag(context: NestingContext, tag: NodeTag): NestingContext {
  const inP = context.inP || tag === "p";
  const inA = context.inA || tag === "a";
  const inButton = context.inButton || tag === "button";
  const inLi = tag === "li" || (context.inLi && tag !== "ul" && tag !== "ol");
  const parentIsHeading = HEADINGS.has(tag);
  if (
    inP === context.inP &&
    inA === context.inA &&
    inButton === context.inButton &&
    inLi === context.inLi &&
    parentIsHeading === context.parentIsHeading
  ) {
    return context;
  }
  return { inP, inA, inButton, inLi, parentIsHeading };
}
