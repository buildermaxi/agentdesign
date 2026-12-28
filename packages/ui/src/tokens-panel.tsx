/** @jsxImportSource preact */
import { TOKEN_TYPES, type Tokens, tokensInMode, type TokenType } from "@opendesign/core";
import { signal, useSignal } from "@preact/signals";
import { Plus, X } from "lucide-preact";
import { useMemo } from "preact/hooks";
import { ColorPicker } from "./color-picker.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Message, useMessage } from "./field-message.tsx";
import { Icon } from "./icon.tsx";
import { swatchProps } from "./panel-fields.tsx";
import type { PanelHost } from "./panel-host.ts";
import { Section, Writing } from "./panel-section.tsx";
import { resolvedValue } from "./properties-model.ts";
import { Segmented } from "./segmented.tsx";
import { TextField } from "./text-field.tsx";

/**
 * The page shown, when nothing is selected: its name. No canvas color: the canvas follows the
 * system's appearance (#185), and a page has none in the file.
 */
export function PageSection({ host }: { host: PanelHost }) {
  const id = host.shownPage.value;
  const page = host.store.pages.value.find((one) => one.id === id);
  if (page === undefined) return <p class="od-panel-empty">Nothing selected.</p>;
  return (
    <Section id="page" title="Page">
      <PageName key={page.id} host={host} page={page} />
    </Section>
  );
}

/** One page's name: its text and its message are for that page only. */
function PageName({ host, page }: { host: PanelHost; page: { id: string; name: string } }) {
  const [message, report] = useMessage();
  return (
    <div class="od-control">
      <div class="od-row">
        <span class="od-label">Name</span>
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
      </div>
      <Message message={message} />
    </div>
  );
}

const TYPE_TITLES: Readonly<Record<TokenType, string>> = {
  color: "Colors",
  dimension: "Dimensions",
  number: "Numbers",
  fontFamily: "Font families",
  fontWeight: "Font weights",
  shadow: "Shadows",
  gradient: "Gradients",
};

/** The columns of every row of the list: the name, a value per mode, the delete button. */
const columns = (modes: number) => ({ "--od-token-modes": `${modes}` });

/** The first free name among `Mode 2`, `Mode 3`…, for a mode added from the panel. */
export function nextModeName(modes: readonly string[]): string {
  for (let n = modes.length + 1; ; n++) {
    const name = `Mode ${n}`;
    if (!modes.includes(name)) return name;
  }
}

/**
 * The document's tokens, by type: each with its name (renamed with every reference, `renameToken`)
 * and its value in each mode, a column (a literal, or `var(--other)` for an alias); deleted when no
 * style or token uses it, else the refusal lists them. The last row creates one, with its value in
 * every mode.
 */
export function TokensSection({ host }: { host: PanelHost }) {
  const tokens = host.store.tokens.value;
  const { modes } = tokens;
  const names = Object.keys(tokens.items).toSorted();
  const [message, report] = useMessage();
  if (!host.writable && names.length === 0 && modes.length < 2) return null;
  return (
    <Section
      id="tokens"
      title="Tokens"
      mixed
      action={
        <button
          type="button"
          class="od-panel-action"
          aria-label="Add a mode"
          title="Add a mode"
          onClick={() => report(host.run("addMode", { name: nextModeName(modes) }))}
        >
          <Icon of={Plus} size={14} />
        </button>
      }
    >
      {modes.length < 2 ? null : (
        <div class="od-control">
          <div class="od-row">
            <span class="od-label">Show</span>
            <Segmented
              label="Mode shown on the canvas"
              value={host.shownMode.value}
              segments={modes.map((mode) => ({ value: mode, label: mode }))}
              onPick={(mode) => {
                if (mode !== null) host.showMode(mode);
              }}
            />
          </div>
        </div>
      )}
      <Writing>
        <div class="od-tokens" style={columns(modes.length)}>
          <ModeNames host={host} modes={modes} />
          {TOKEN_TYPES.map((type) => {
            const own = names.filter((name) => tokens.items[name]?.type === type);
            if (own.length === 0) return null;
            return (
              <div key={type} role="group" aria-label={TYPE_TITLES[type]} data-type={type}>
                <div class="od-token-group">{TYPE_TITLES[type]}</div>
                {own.map((name) => (
                  <TokenRow key={name} host={host} name={name} tokens={tokens} />
                ))}
              </div>
            );
          })}
        </div>
        {host.writable ? <NewToken host={host} /> : null}
        <Message message={message} />
      </Writing>
    </Section>
  );
}

/** The head of the columns: each mode renamed in place (`renameMode`) or deleted, not the first. */
function ModeNames({ host, modes }: { host: PanelHost; modes: readonly string[] }) {
  const [message, report] = useMessage();
  return (
    <>
      <div class="od-token-row od-token-head">
        <span class="od-label">Name</span>
        {modes.map((mode, index) => (
          <span key={mode} class="od-box" data-mode={mode}>
            <TextField
              label={`Mode ${mode} name`}
              value={mode}
              onCommit={(text) => report(host.run("renameMode", { name: mode, newName: text }))}
            />
            {index === 0 ? null : (
              <button
                type="button"
                class="od-panel-action"
                aria-label={`Delete mode ${mode}`}
                title="Delete the mode"
                onClick={() => report(host.run("deleteMode", { name: mode }))}
              >
                <Icon of={X} size={12} />
              </button>
            )}
          </span>
        ))}
      </div>
      <Message message={message} />
    </>
  );
}

function TokenRow(props: { host: PanelHost; name: string; tokens: Readonly<Tokens> }) {
  const { host, name, tokens } = props;
  const token = tokens.items[name];
  const [message, report] = useMessage();
  /** The mode whose color is picked. */
  const picking = useSignal<string | null>(null);
  if (token === undefined) return null;
  const { modes } = tokens;
  const value = (mode: string, text: string) => ({ name, type: token.type, value: text, mode });
  const label = (mode: string) =>
    modes.length > 1 ? `Token ${name} value in ${mode}` : `Token ${name} value`;
  const picked = picking.value !== null && modes.includes(picking.value) ? picking.value : null;
  return (
    <div class="od-token" data-token={name}>
      <div class="od-token-row">
        <TextField
          label={`Token ${name} name`}
          value={name}
          onCommit={(text) => report(host.run("renameToken", { name, newName: text }))}
        />
        {modes.map((mode) => (
          <span class="od-cell" key={mode} data-mode={mode}>
            {token.type === "color" ? (
              <button
                // A value may point to another token: it shows the color that one resolves to.
                {...swatchProps(resolvedValue(tokens, name, mode))}
                type="button"
                class="od-swatch"
                aria-label={`${label(mode)}: pick a color`}
                aria-expanded={picked === mode}
                onClick={() => (picking.value = picked === mode ? null : mode)}
              />
            ) : null}
            <TextField
              label={label(mode)}
              value={token.values[mode] ?? ""}
              onCommit={(text) => report(host.run("setToken", value(mode, text)))}
            />
          </span>
        ))}
        <button
          type="button"
          class="od-panel-action od-token-delete"
          aria-label={`Delete ${name}`}
          title="Delete"
          onClick={() => report(host.run("deleteToken", { name }))}
        >
          <Icon of={X} size={12} />
        </button>
      </div>
      {picked === null ? null : (
        <div class="od-token-picking">
          <ColorPicker
            key={picked}
            value={resolvedValue(tokens, name, picked)}
            // As the mode edited gives them.
            tokens={tokensInMode(without(tokens, name), picked)}
            doc={host.doc}
            interrupted={host.gesture.interrupted}
            onStart={() => host.gesture.end(true)}
            onLive={(text) => report(host.gesture.run("setToken", value(picked, text)))}
            onEnd={(keep) => host.gesture.end(keep)}
            onSet={(text) => report(host.run("setToken", value(picked, text)))}
            onClose={() => (picking.value = null)}
          />
        </div>
      )}
      <Message message={message} />
    </div>
  );
}

/** `tokens` but for `name`: a token cannot point to itself. */
function without(tokens: Readonly<Tokens>, name: string): Tokens {
  const { [name]: _, ...items } = tokens.items;
  return { ...tokens, items };
}

function NewToken({ host }: { host: PanelHost }) {
  const [message, report] = useMessage();
  const draft = useMemo(
    () => ({ name: signal(""), type: signal<TokenType>("color"), value: signal("") }),
    [host],
  );
  const create = () => {
    const ok = report(
      host.run("setToken", {
        name: draft.name.peek(),
        type: draft.type.peek(),
        value: draft.value.peek(),
      }),
    );
    if (ok) {
      draft.name.value = "";
      draft.value.value = "";
    }
  };
  const field = (key: "name" | "value", placeholder: string) => (
    <input
      class="od-field"
      aria-label={`New token ${key}`}
      placeholder={placeholder}
      spellcheck={false}
      value={draft[key].value}
      onInput={(event) => (draft[key].value = (event.currentTarget as HTMLInputElement).value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") create();
      }}
    />
  );
  return (
    <div class="od-control">
      <div class="od-token-new">
        {field("name", "--name")}
        <Dropdown
          label="New token type"
          value={draft.type.value}
          options={TOKEN_TYPES.map((type) => ({ value: type, label: type }))}
          onPick={(type) => {
            if (type !== null) draft.type.value = type as TokenType;
          }}
        />
        {field("value", "value")}
        <button
          type="button"
          class="od-panel-action"
          aria-label="Add the token"
          title="Add the token"
          onClick={create}
        >
          <Icon of={Plus} size={14} />
        </button>
      </div>
      <Message message={message} />
    </div>
  );
}
