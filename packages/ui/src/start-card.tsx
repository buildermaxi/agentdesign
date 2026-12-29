/** @jsxImportSource preact */
import { type Platform, type RendererActionId, actionById, shortcutLabel } from "@opendesign/core";
import type { ReadonlySignal } from "@preact/signals";
import { ChevronRight, Frame, ImagePlus, type LucideIcon, Mountain } from "lucide-preact";
import type { ComponentChildren } from "preact";
import { AgentMark } from "./agent-mark.tsx";
import type { CanvasTool } from "./editor.ts";
import { Icon } from "./icon.tsx";
import type { PanelHost } from "./panel-host.ts";

export type StartHost = {
  readonly platform: Platform;
  readonly version: ReadonlySignal<number>;
  readonly tool: ReadonlySignal<CanvasTool>;
  has(id: RendererActionId): boolean;
  run(id: RendererActionId): void;
  /** Opens what connects an agent; none where that is not the page's to do. */
  connectAgent?: (() => void) | undefined;
};

/**
 * What an empty page shows in the middle of the canvas: the ways to begin. It goes with the page's
 * first node, whoever adds it, and makes room for a tool: the canvas is then for what is drawn on it.
 */
export function StartCard({ host, panels }: { host: StartHost; panels: PanelHost }) {
  void host.version.value;
  const page = panels.shownPage.value;
  if (!panels.writable || page === null) return null;
  if (host.tool.value !== "move") return null;
  if (panels.store.children(page).value.length > 0) return null;
  const [key] = actionById("frame-tool").shortcuts[host.platform];
  return (
    <section class="od-start" aria-label="Start a design">
      <div class="od-start-picture" aria-hidden="true">
        <span class="od-start-sheet" />
        <span class="od-start-sheet">
          <span class="od-start-image">
            <Icon of={Mountain} size={22} />
          </span>
          <span class="od-start-line" />
          <span class="od-start-line" />
        </span>
        <AgentMark size={34} />
      </div>
      <h2 class="od-start-title">Start a design</h2>
      <div class="od-start-card">
        <Way
          icon={Frame}
          first
          run={() => host.run("frame-tool")}
          end={key && shortcutLabel(key, host.platform)}
        >
          Draw an artboard
        </Way>
        {host.has("place-image") ? (
          <Way icon={ImagePlus} run={() => host.run("place-image")}>
            Place an image
          </Way>
        ) : null}
        {host.connectAgent === undefined ? null : (
          <Way icon={null} run={host.connectAgent}>
            Connect an agent
          </Way>
        )}
      </div>
      {host.has("place-image") ? (
        <p class="od-start-note">You can also drop an image on the canvas.</p>
      ) : null}
    </section>
  );
}

function Way(props: {
  /** `null`: the agents' mark. */
  icon: LucideIcon | null;
  first?: boolean;
  /** What is at its end, in place of an arrow: a shortcut. */
  end?: string | undefined;
  run(): void;
  children: ComponentChildren;
}) {
  return (
    <button
      type="button"
      class="od-start-way"
      data-first={props.first === true ? "" : undefined}
      // The keys stay the canvas's after a press.
      onPointerDown={(event) => event.preventDefault()}
      onClick={props.run}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") event.stopPropagation();
      }}
    >
      {props.icon === null ? <AgentMark size={18} /> : <Icon of={props.icon} size={18} />}
      <span class="od-start-way-name">{props.children}</span>
      {props.end === undefined ? (
        <Icon of={ChevronRight} size={16} />
      ) : (
        <span class="od-start-key">{props.end}</span>
      )}
    </button>
  );
}
