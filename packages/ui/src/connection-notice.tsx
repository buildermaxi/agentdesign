/** @jsxImportSource preact */
import type { Timers } from "@opendesign/core";
import { CircleAlert, CirclePause, type LucideIcon, RefreshCw } from "lucide-preact";
import { useEffect, useState } from "preact/hooks";
import { Button } from "./controls.tsx";
import { Icon } from "./icon.tsx";
import type { LinkNotice, ShownLinkNotice } from "./link-notice.ts";

export type ConnectionNoticeProps = {
  shown: Pick<ShownLinkNotice, "notice" | "said">;
  /** Asks the server now, and again by itself if it was paused. */
  retry(): void;
  /** Shows all that is known of the connection; `null` where there is no such screen. */
  details: (() => void) | null;
  timers: Timers;
};

/** For how long a press shows that it was heard: a refusal may come at once, and says nothing new. */
const HEARD_MS = 1_500;

const ICONS: Readonly<Partial<Record<LinkNotice["kind"], LucideIcon>>> = {
  paused: CirclePause,
  unusable: CircleAlert,
};

/**
 * What is said of the connection of the design shown, over the top of its canvas: it takes no room from it,
 * no focus, and nothing of what is being typed.
 */
export function ConnectionNotice({ shown, retry, details, timers }: ConnectionNoticeProps) {
  const notice = shown.notice.value;
  /** The person asked just now, or the try they asked for goes on: one of its own is no news. */
  const [asked, setAsked] = useState<"just-now" | "before" | null>(null);
  const isTrying = notice?.trying === true && notice.action !== null;
  useEffect(() => {
    if (asked !== "just-now") return undefined;
    const timer = timers.setTimeout(() => setAsked("before"), HEARD_MS);
    return () => timers.clearTimeout(timer);
  }, [asked]);
  useEffect(() => {
    if (asked === "before" && !isTrying) setAsked(null);
  }, [asked, isTrying]);
  // What was asked of one outage is not of the next.
  useEffect(() => {
    if (notice === null) setAsked(null);
  }, [notice === null]);
  return (
    <>
      {/* Always there: a reader hears only of what changes in a region it knows. */}
      <p class="od-icon-word" role="status">
        {shown.said.value}
      </p>
      {notice === null ? null : (
        <section
          class="od-connection"
          data-kind={notice.kind}
          aria-label="Connection"
          // A press takes no focus: what is being typed goes on.
          onPointerDown={(event) => event.preventDefault()}
          onMouseDown={(event) => event.preventDefault()}
          onKeyDown={(event) => {
            // On one of its buttons, Enter is not the canvas's.
            if (!event.ctrlKey && !event.metaKey) event.stopPropagation();
          }}
        >
          <Icon of={ICONS[notice.kind] ?? RefreshCw} size={16} />
          <div class="od-connection-text">
            <p class="od-connection-title">{notice.title}</p>
            {notice.detail === null ? null : <p>{notice.detail}</p>}
          </div>
          {notice.action === null ? null : (
            <Button
              onClick={() => {
                setAsked("just-now");
                retry();
              }}
            >
              {notice.action === "resume" ? "Resume" : asked !== null ? "Trying…" : "Retry now"}
            </Button>
          )}
          {details === null || !notice.hasDetails ? null : (
            <Button quiet onClick={details}>
              Details
            </Button>
          )}
        </section>
      )}
    </>
  );
}
