# Reference screens

Five screens written for the CSS subset's second wave (#56), with inline styles only and the
supported tags only. They are ours, not copies of an existing product.

- `core` checks that each one imports with no diagnostic (`tests/css-subset.test.ts`).
- The smoke test inserts each one in an artboard and checks that every box on the canvas matches the
  box of the same element in the original HTML, rendered alone in the same Chromium.

Rules that keep the two renderings comparable: one root element, no text next to an element in the
same parent (the import wraps such text in a `span`), no `svg` or `img`, and no whitespace between
inline elements (the import drops it).
