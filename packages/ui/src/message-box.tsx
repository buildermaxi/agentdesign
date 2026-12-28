/** @jsxImportSource preact */
import { X } from "lucide-preact";
import { Button } from "./controls.tsx";

/**
 * A message in a card of its own: a title, its details one line each in a list that scrolls, and a
 * button that closes it. Whoever shows it places it, in a `role="status"` area that is always there.
 */
export function MessageBox(props: {
  title: string;
  lines: readonly string[];
  onClose: () => void;
}) {
  const { title, lines, onClose } = props;
  return (
    <div class="od-message-box">
      <div class="od-message-box-head">
        <span class="od-message-box-title">{title}</span>
        <Button quiet icon={X} aria-label="Close" title="Close" onClick={onClose} />
      </div>
      {lines.length === 0 ? null : (
        <ul class="od-message-box-lines" tabIndex={0} aria-label="Details">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
