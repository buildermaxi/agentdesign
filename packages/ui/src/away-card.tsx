/** @jsxImportSource preact */
import type { ReadonlySignal } from "@preact/signals";
import { ChevronLeft, ChevronRight, Eye, Undo2, X } from "lucide-preact";
import { useLayoutEffect, useRef } from "preact/hooks";
import type { ReviewedDesign } from "./agent-review.tsx";
import { awayText, stepNodes, stepTitle } from "./away-work.ts";
import { Button } from "./controls.tsx";

/**
 * The summary of what agents did since the person last saw the design (#110), over the canvas's bars: it
 * takes no focus and moves nothing. In the app, it goes to the Agents panel once it is to be reviewed
 * (`openPanel`); a browser has none, so its steps show here.
 */
export function AwayCard(props: {
  design: ReadonlySignal<ReviewedDesign | null>;
  openPanel: (() => void) | null;
}) {
  const design = props.design.value;
  const { openPanel } = props;
  const shows =
    design !== null &&
    design.away.work.value !== null &&
    !(openPanel !== null && design.away.taken.value);
  return (
    <>
      {/* Always there: a reader hears only of what changes in a region it knows. */}
      <p class="od-icon-word" role="status">
        {design?.away.said.value}
      </p>
      {shows ? (
        <section
          class="od-away-card"
          aria-label="Since you last looked"
          // A press takes no focus: what is being typed goes on until the review is asked for.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            // Its keys are its own: on one of its buttons, Enter or Delete is not the canvas's.
            if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
          }}
        >
          <AwaySteps
            design={design}
            review={() => {
              design.away.taken.value = true;
              openPanel?.();
            }}
          />
        </section>
      ) : null}
    </>
  );
}

/** The same in the Agents panel, once the person chose to review it. */
export function AwaySection({ design }: { design: ReviewedDesign }) {
  if (design.away.work.value === null || !design.away.taken.value) return null;
  return (
    <section class="od-away-section" aria-label="Since you last looked">
      <AwaySteps design={design} />
    </section>
  );
}

const DID = { resolved: "Resolved", replied: "Answered" } as const;

/** What was done, then one thing after the other, each shown on the canvas. */
function AwaySteps({ design, review }: { design: ReviewedDesign; review?: () => void }) {
  const { doc, away } = design;
  const root = useRef<HTMLDivElement>(null);
  const focused = root.current?.contains(root.current.ownerDocument.activeElement) === true;
  // The button pressed goes as the steps come or end: the keys stay in the summary.
  useLayoutEffect(() => {
    const element = root.current;
    if (!focused || element === null) return;
    if (element.contains(element.ownerDocument.activeElement)) return;
    element.querySelector<HTMLElement>("[data-goes-on]")?.focus({ preventScroll: true });
  });
  const work = away.work.value;
  if (work === null) return null;
  const { steps } = work;
  const reviewing = away.reviewing.value;
  const going = reviewing !== null && reviewing.step !== null;
  const at = going ? steps.findIndex(({ key }) => key === reviewing.step) : -1;
  const step = steps[at];
  /** Around the ends, so that no button goes from under the keys. */
  const show = (index: number) => {
    const next = steps.at(index % steps.length);
    if (next === undefined) return false;
    return design.showStep(next, `${place(steps.indexOf(next))}. ${words(next)}`);
  };
  const place = (index: number) => `${index + 1} of ${steps.length}`;
  const words = (one: (typeof steps)[number]) => [stepTitle(doc, one), ...notes(one)].join(". ");
  const notes = (one: (typeof steps)[number]) => [
    `${one.kind === "board" ? "Changed" : DID[one.did]} by ${one.agents.join(", ")}`,
    ...(stepNodes(doc, one).length > 0
      ? []
      : [one.kind === "board" && one.board === null ? "Not on the canvas" : "No longer there"]),
  ];
  return (
    <div ref={root} class="od-away" key="away">
      <div class="od-away-head">
        <h3>Since you last looked</h3>
        {going ? null : (
          <Button quiet icon={X} aria-label="Dismiss" title="Dismiss" onClick={away.dismiss} />
        )}
      </div>
      {step === undefined ? (
        <p>{awayText(work)}</p>
      ) : (
        <div class="od-away-step">
          <p class="od-away-what">{stepTitle(doc, step)}</p>
          <p class="od-agents-detail">{[place(at), ...notes(step)].join(" · ")}</p>
        </div>
      )}
      <div class="od-away-actions">
        {step === undefined ? (
          steps.length === 0 ? null : (
            <Button
              data-goes-on
              variant="primary"
              icon={Eye}
              onClick={() => {
                // The panel comes in place of the fields: only once what they hold is kept.
                if (show(0)) review?.();
              }}
            >
              Review changes
            </Button>
          )
        ) : steps.length === 1 ? null : (
          <>
            <Button icon={ChevronLeft} onClick={() => show(at - 1)}>
              Previous
            </Button>
            <Button data-goes-on icon={ChevronRight} onClick={() => show(at + 1)}>
              Next
            </Button>
          </>
        )}
        {going ? (
          <Button
            data-goes-on={steps.length === 1 ? "" : undefined}
            icon={Undo2}
            onClick={design.back}
          >
            Back to my view
          </Button>
        ) : null}
      </div>
    </div>
  );
}
