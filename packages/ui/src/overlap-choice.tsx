/** @jsxImportSource preact */
import type { Document } from "@opendesign/core";
import { Button } from "./controls.tsx";
import {
  agentOf,
  type DraftOverlap,
  draftTexts,
  MAX_VERSIONS,
  overlapText,
  type Version,
  versionsOf,
} from "./overlap-words.ts";

/** What the person may do about it. `both` only where two can be (`Overlap.both`). */
export type OverlapActions = {
  keep(n: number, how: "mine" | "both"): void;
  keepTheirs(n: number): void;
};

/**
 * What the person made and what is there, side by side, with the choice between them (#110). Beside the
 * layer both changed, or in the bar over the design when there is no such layer to show it at.
 */
export function OverlapChoice(props: {
  doc: Document;
  of: DraftOverlap;
  actions: OverlapActions;
  /** The design cannot be changed from here just now. */
  disabled: boolean;
  /** Why the last choice was not made. */
  problem: string | null;
}) {
  const { doc, of, actions, disabled, problem } = props;
  const { overlap, draft } = of;
  const agent = agentOf(overlap);
  const isLost = overlap.lost !== null;
  const versions: Version[] = isLost
    ? [
        {
          label: null,
          mine: draftTexts(draft).join("\n") || "The layer, with your change",
          theirs: "Deleted",
        },
      ]
    : versionsOf(doc, overlap);
  const more = versions.length - MAX_VERSIONS;
  const theirs = agent === null ? "Now" : agent;
  return (
    <div class="od-overlap-choice">
      <p class="od-overlap-what">{overlapText(doc, of)}</p>
      {versions.slice(0, MAX_VERSIONS).map(({ label, ...version }, i) => (
        // In the order of the patches: nothing else tells them apart.
        <div key={i} class="od-overlap-version">
          {label === null ? null : <p class="od-overlap-label">{label}</p>}
          <dl>
            <dt>Yours</dt>
            <dd>{version.mine}</dd>
            <dt>{theirs}</dt>
            <dd>{version.theirs}</dd>
          </dl>
        </div>
      ))}
      {more <= 0 ? null : <p class="od-overlap-label">And {more} more</p>}
      {problem === null ? null : (
        <p class="od-overlap-problem" role="alert">
          It could not be made: {problem}
        </p>
      )}
      <div class="od-overlap-actions">
        <Button
          disabled={disabled}
          title={
            isLost
              ? "Brings it back with your change, without its comments"
              : "Puts yours in place of what is there"
          }
          onClick={() => actions.keep(draft.n, "mine")}
        >
          Keep mine
        </Button>
        <Button
          title={isLost ? "It stays deleted" : "Drops your change"}
          onClick={() => actions.keepTheirs(draft.n)}
        >
          {agent === null ? "Keep what is there" : "Keep the agent’s"}
        </Button>
        {overlap.both === null ? null : (
          <Button
            disabled={disabled}
            title="Puts yours in a copy of the layer, right after it"
            onClick={() => actions.keep(draft.n, "both")}
          >
            Keep both
          </Button>
        )}
      </div>
    </div>
  );
}
