/** @jsxImportSource preact */
import { type Signal, useSignal } from "@preact/signals";
import { useContext, useEffect } from "preact/hooks";
import type { CommandRun } from "./editor.ts";
import { SelectionScope } from "./text-field.tsx";

/** A control's message: the last refusal, cleared by the next success. */
export function useMessage(): [Signal<string | null>, (result: CommandRun) => boolean] {
  const message = useSignal<string | null>(null);
  // A message is about the selection it was for: another selection clears it.
  const scope = useContext(SelectionScope);
  useEffect(() => {
    message.value = null;
  }, [scope]);
  return [
    message,
    (result) => {
      message.value = result.ok ? null : result.message;
      return result.ok;
    },
  ];
}

/** What a control has to say, next to it. */
export function Message({ message }: { message: Signal<string | null> }) {
  return message.value === null ? null : (
    <div class="od-field-message" role="status">
      {message.value}
    </div>
  );
}
