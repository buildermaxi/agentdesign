/** @jsxImportSource preact */
import { File } from "lucide-preact";
import { Message, useMessage } from "./field-message.tsx";
import { Icon } from "./icon.tsx";
import { NotesSection } from "./notes-section.tsx";
import type { PanelHost } from "./panel-host.ts";
import { Writing } from "./panel-section.tsx";
import { TextField } from "./text-field.tsx";

/**
 * The page shown, when nothing is selected: its name, then the project notes. No canvas color: the canvas follows the
 * app's appearance (#185), and a page has none in the file.
 */
export function PageSection({ host }: { host: PanelHost }) {
  const id = host.shownPage.value;
  const page = host.store.pages.value.find((one) => one.id === id);
  return (
    <>
      {page === undefined ? (
        <p class="od-panel-empty">Nothing selected.</p>
      ) : (
        <PageName key={page.id} host={host} page={page} />
      )}
      <NotesSection host={host} />
    </>
  );
}

/** One page's name: its text and its message are for that page only. */
function PageName({ host, page }: { host: PanelHost; page: { id: string; name: string } }) {
  const [message, report] = useMessage();
  return (
    <section class="od-node" data-section="page" aria-label="Page">
      <div class="od-node-head">
        <span class="od-node-icon" title="Page">
          <Icon of={File} label="Page" />
        </span>
        <Writing>
          <TextField
            label="Page name"
            value={page.name}
            onCommit={(text) => {
              if (text === "") {
                message.value = "A page's name cannot be empty.";
                return false;
              }
              return report(host.run("renamePage", { pageId: page.id, name: text }));
            }}
          />
        </Writing>
      </div>
      <Message message={message} />
      <p class="od-panel-empty">Select a layer to see what it is made of.</p>
    </section>
  );
}
