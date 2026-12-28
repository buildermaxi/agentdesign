/** @jsxImportSource preact */
import { createContext } from "preact";
import { useContext, useEffect, useRef } from "preact/hooks";
import { keepDraft } from "./drafts.ts";

/**
 * What the panel's fields stand for: the selection, as a string of node IDs. When it changes, a
 * field left untouched or refused shows the new value, and a control's message goes.
 */
export const SelectionScope = createContext("");

/**
 * A text field that shows `value` (empty with `placeholder` when there is none) and commits what
 * was typed on Enter or when it loses the focus. Escape puts the value back. Untouched, even with
 * the focus, it follows `value` (an undo, an agent, another selection) and commits nothing. Typed
 * in, it keeps the text, and the commit goes to what the field stood for when typing began. A
 * text `onCommit` refuses (returns `false`) stays to be corrected, until the selection changes. With
 * `clears`, a commit that `onCommit` accepts empties the field: a field that adds something. A
 * hold commits what was typed as Enter would, and is told of a refused text (#236).
 */
export function TextField(props: {
  value: string | null;
  placeholder?: string;
  label: string;
  /** Returns whether `text` was accepted. */
  onCommit(text: string): boolean;
  list?: string;
  clears?: boolean;
}) {
  const scope = useContext(SelectionScope);
  const input = useRef<HTMLInputElement>(null);
  /** The text the field showed before any typing: the field is untouched while it holds it. */
  const base = useRef<string | null>(null);
  /** The commit of the render where typing began: `null` while the field is untouched. */
  const target = useRef<((text: string) => boolean) | null>(null);
  /** The text the field holds was refused, and nothing replaced it since. */
  const refused = useRef(false);
  const shown = props.value ?? "";
  useEffect(() => {
    const field = input.current;
    if (field === null || target.current !== null) return;
    field.value = shown;
    base.current = shown;
    refused.current = false;
  }, [shown, scope]);
  const commit = () => {
    const field = input.current;
    const onCommit = target.current;
    target.current = null;
    // Untouched since it showed the value, or since its last commit: nothing to send. A refused
    // text stays to be corrected; a new value or selection replaces it (the effect above).
    if (field === null || onCommit === null || field.value === base.current) return;
    base.current = field.value;
    const accepted = onCommit(field.value.trim());
    refused.current = !accepted;
    if (accepted && props.clears === true) {
      field.value = shown;
      base.current = shown;
    }
  };
  // Read by the hold through the element: the latest commit, with the latest props.
  const settle = useRef(() => null as string | null);
  settle.current = () => {
    commit();
    const field = input.current;
    return field === null || !refused.current
      ? null
      : `“${field.value.trim()}” in the ${props.label} field was refused`;
  };
  useEffect(() => {
    const field = input.current;
    return field === null
      ? undefined
      : keepDraft(field, {
          settle: () => settle.current(),
          pending: () =>
            refused.current || (target.current !== null && field.value !== base.current)
              ? field.value
              : null,
        });
  }, []);
  return (
    <input
      ref={input}
      class="od-field"
      aria-label={props.label}
      placeholder={props.placeholder ?? ""}
      spellcheck={false}
      list={props.list}
      onInput={() => {
        if (target.current === null) target.current = props.onCommit;
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          commit();
        } else if (event.key === "Escape") {
          event.preventDefault();
          target.current = null;
          refused.current = false;
          (event.currentTarget as HTMLInputElement).value = shown;
          base.current = shown;
        }
      }}
    />
  );
}
