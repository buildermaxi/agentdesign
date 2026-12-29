/** @jsxImportSource preact */
import { MAX_NOTES_LENGTH } from "@opendesign/core";
import { useContext, useEffect, useLayoutEffect, useRef } from "preact/hooks";
import { Button, TextArea } from "./controls.tsx";
import { Message } from "./field-message.tsx";
import { lengthNote } from "./notes-draft.ts";
import type { PanelHost } from "./panel-host.ts";
import { Section, Writable } from "./panel-section.tsx";

/**
 * The project notes (#4), with nothing selected: what agents read before they design. Saved when the
 * field loses the focus, as any field of the panel. Who may not write reads and copies them.
 */
export function NotesSection({ host }: { host: PanelHost }) {
  return (
    <Section id="notes" title="Notes" mixed>
      <div class="od-notes">
        <Notes host={host} />
      </div>
    </Section>
  );
}

function Notes({ host }: { host: PanelHost }) {
  const writable = useContext(Writable);
  const notes = host.store.notes.value;
  const { text, conflict, message, held, type, commit, keepMine, useTheirs } = host.notes;
  const shown = text.value ?? notes;
  const field = useRef<HTMLTextAreaElement>(null);
  // By hand: writing the value it has already would move the caret.
  useLayoutEffect(() => {
    if (field.current !== null && field.current.value !== shown) field.current.value = shown;
  }, [shown]);
  // The field may go with the focus in it: what was typed is written as when it loses it.
  useEffect(() => (writable ? commit : undefined), []);
  /** The buttons go once one is pressed: the keys stay with the field. */
  const choose = (choice: () => void) => () => {
    choice();
    field.current?.focus();
  };
  if (!writable && notes === "") return <p class="od-notes-hint">This design has no notes.</p>;
  const length = writable ? lengthNote(shown) : null;
  return (
    <>
      <TextArea
        ref={field}
        rows={4}
        aria-label="Project notes"
        aria-describedby="od-notes-hint"
        aria-invalid={shown.length > MAX_NOTES_LENGTH || undefined}
        readOnly={!writable || held.value}
        placeholder="Who it is for, its tone, what to avoid…"
        onInput={(event) => type(event.currentTarget.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          // Leaves the field, and keeps what was typed: Undo takes it back.
          event.preventDefault();
          event.stopPropagation();
          event.currentTarget.blur();
        }}
      />
      <p id="od-notes-hint" class="od-notes-hint">
        {length ?? "Agents read them before they design."}
      </p>
      {writable ? <Message message={message} /> : null}
      <div role="status">
        {conflict.value ? (
          <p class="od-field-message">
            The notes changed while you wrote, and yours are not saved. They now say:
          </p>
        ) : null}
      </div>
      {conflict.value ? (
        <>
          <TextArea rows={4} readOnly aria-label="The notes as they are now" value={notes} />
          <div class="od-notes-choice">
            <Button onClick={choose(keepMine)}>Keep mine</Button>
            <Button onClick={choose(useTheirs)}>Use these</Button>
          </div>
        </>
      ) : null}
    </>
  );
}
