import type { ReadonlySignal } from "@preact/signals";

/**
 * Calls `cancel` when a drag of the panel must stop before the pointer is up, until the returned
 * function is called: on Escape anywhere in `element`'s window, which then reaches nothing else (the
 * canvas would change the selection), and when its gesture was taken back by something else
 * (`interrupted` changes). Going on would begin another gesture, that nobody asked for.
 */
export function onCancel(
  element: Element,
  interrupted: ReadonlySignal<number>,
  cancel: () => void,
): () => void {
  const view = element.ownerDocument.defaultView;
  const listener = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  };
  view?.addEventListener("keydown", listener, true);
  const now = interrupted.peek();
  const unsubscribe = interrupted.subscribe((count) => {
    if (count !== now) cancel();
  });
  return () => {
    view?.removeEventListener("keydown", listener, true);
    unsubscribe();
  };
}

/**
 * Takes the focus from the text field that holds it, as a drag of the panel starts: the drag's
 * `preventDefault` would leave it there, and Undo in a text field is the field's, not the
 * document's. Blurred, the field commits what was typed in it, before the drag begins.
 */
export function releaseFocus(element: Element): void {
  const focused = element.ownerDocument.activeElement as HTMLElement | null;
  if (focused !== null && focused !== element && typeof focused.blur === "function") focused.blur();
}
