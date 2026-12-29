/** @jsxImportSource preact */
import { MousePointer2 } from "lucide-preact";
import { Icon } from "./icon.tsx";

/**
 * The agents' mark: two pointers, one behind the other. It stands for an agent wherever the editor
 * shows one (`drawAgentMark` in `hud.ts` draws the same on the canvas).
 */
export function AgentMark(props: { size?: number }) {
  const { size = 18 } = props;
  const each = Math.round(size * 0.72);
  return (
    <span class="od-agent-mark" style={{ width: `${size}px`, height: `${size}px` }}>
      <Icon of={MousePointer2} size={each} />
      <Icon of={MousePointer2} size={each} />
    </span>
  );
}

/** An agent's picture, beside its name: its mark on a soft round. */
export function AgentAvatar(props: { size?: number }) {
  const { size = 28 } = props;
  return (
    <span class="od-avatar" data-kind="agent" style={{ width: `${size}px`, height: `${size}px` }}>
      <AgentMark size={Math.round(size * 0.58)} />
    </span>
  );
}
