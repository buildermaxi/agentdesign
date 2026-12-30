/** @jsxImportSource preact */
import { useEffect, useRef } from "preact/hooks";
import { keepDraft } from "./drafts.ts";

/**
 * A text field over a name: Enter or leaving it renames, Escape keeps the name. Removed before
 * any of those, it gives `onGone` the text typed, if there is one to give it to. A hold renames as
 * Enter does (#236).
 */
export function RenameField(props: {
  name: string;
  maxLength?: number;
  onDone(name: string): void;
  onCancel(): void;
  onGone?(name: string): void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  // The name when the field opened: left as it was, the field changes nothing, not even back
  // over a newer name an agent gave meanwhile.
  const initial = useRef(props.name);
  const finish = (keep: boolean) => {
    if (done.current) return;
    done.current = true;
    const text = input.current?.value ?? initial.current;
    if (keep && text !== initial.current) props.onDone(text);
    else props.onCancel();
  };
  const settle = useRef(finish);
  settle.current = finish;
  const gone = useRef(props.onGone);
  gone.current = props.onGone;
  // Its text is set once: a render of the row meanwhile never puts back the name being replaced.
  useEffect(() => {
    const field = input.current;
    if (field === null) return;
    field.value = initial.current;
    field.focus();
    field.select();
    const forget = keepDraft(field, {
      pending: () => (!done.current && field.value !== initial.current ? field.value : null),
      settle() {
        settle.current(true);
        return null;
      },
    });
    // A removed element gets no blur: without this, what was typed would be lost.
    return () => {
      forget();
      if (done.current) return;
      done.current = true;
      if (field.value !== initial.current) gone.current?.(field.value);
    };
  }, []);
  return (
    <input
      ref={input}
      class="od-rename"
      aria-label="Name"
      maxLength={props.maxLength}
      spellcheck={false}
      onKeyDown={(event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          finish(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          finish(false);
        }
      }}
      onBlur={() => finish(true)}
      onPointerDown={(event) => event.stopPropagation()}
    />
  );
}
