/** @jsxImportSource preact */
import { TOKEN_TYPES, type Tokens, tokensInMode, type TokenType } from "@opendesign/core";
import { type Signal, useSignal } from "@preact/signals";
import {
  Bold,
  Ellipsis,
  Hash,
  type LucideIcon,
  MoveHorizontal,
  Pencil,
  Plus,
  SquareStack,
  Trash2,
  Type,
  X,
} from "lucide-preact";
import type { ComponentChildren } from "preact";
import { useEffect, useRef } from "preact/hooks";
import { ColorPicker } from "./color-picker.tsx";
import { Button } from "./controls.tsx";
import { Dropdown } from "./dropdown.tsx";
import { Message, useMessage } from "./field-message.tsx";
import { Icon } from "./icon.tsx";
import { MenuButton } from "./menu-button.tsx";
import { swatchProps } from "./panel-fields.tsx";
import type { PanelHost } from "./panel-host.ts";
import { FoldedSections, Section, Writable, Writing } from "./panel-section.tsx";
import { resolvedValue } from "./properties-model.ts";
import { RenameField } from "./rename-field.tsx";
import { Segmented } from "./segmented.tsx";
import { TextField } from "./text-field.tsx";

const TYPE_TITLES: Readonly<Record<TokenType, string>> = {
  color: "Colors",
  dimension: "Dimensions",
  number: "Numbers",
  fontFamily: "Font families",
  fontWeight: "Font weights",
  shadow: "Shadows",
  gradient: "Gradients",
};

/** What one is called, in the list of the types. */
const TYPE_NAMES: Readonly<Record<TokenType, string>> = {
  color: "Color",
  dimension: "Dimension",
  number: "Number",
  fontFamily: "Font family",
  fontWeight: "Font weight",
  shadow: "Shadow",
  gradient: "Gradient",
};

/** What stands before a token's name; a color and a gradient show themselves. */
const TYPE_ICONS: Readonly<Record<Exclude<TokenType, "color" | "gradient">, LucideIcon>> = {
  dimension: MoveHorizontal,
  number: Hash,
  fontFamily: Type,
  fontWeight: Bold,
  shadow: SquareStack,
};

/** The first free name among `Mode 2`, `Mode 3`…, for a mode added from the panel. */
export function nextModeName(modes: readonly string[]): string {
  for (let n = modes.length + 1; ; n++) {
    const name = `Mode ${n}`;
    if (!modes.includes(name)) return name;
  }
}

/** A token's name as the panel shows it: every one starts with `--`, which says nothing. */
const shortName = (name: string) => name.replace(/^--/, "");
/** The name typed, as CSS has it. */
const cssName = (text: string) => (text === "" || text.startsWith("--") ? text : `--${text}`);

/** The new token being written, `null` for none: its type, chosen by what asked for it. */
type Drafted = Signal<TokenType | null>;

/**
 * The document's tokens, in the right panel's second tab, by type: each with its name (renamed with
 * every reference, `renameToken`) and its value in the mode shown (a literal, or `var(--other)` for
 * an alias); deleted when no style or token uses it, else the refusal lists them. The mode shown is
 * the canvas's: its choice is at the top, and a new token takes its value in every mode.
 */
export function TokensPanel(props: { host: PanelHost; folded: Signal<ReadonlySet<string>> }) {
  const { host } = props;
  const tokens = host.store.tokens.value;
  const names = Object.keys(tokens.items).toSorted();
  const drafted: Drafted = useSignal<TokenType | null>(null);
  return (
    <FoldedSections.Provider value={props.folded}>
      <Writable.Provider value={host.writable}>
        <div class="od-properties" onKeyDown={keepButtonKeys}>
          <ModeSection host={host} modes={tokens.modes} />
          {TOKEN_TYPES.map((type) => {
            const own = names.filter((name) => tokens.items[name]?.type === type);
            if (own.length === 0) return null;
            return (
              <Section
                key={type}
                id={`tokens-${type}`}
                title={TYPE_TITLES[type]}
                action={
                  <button
                    type="button"
                    class="od-panel-action"
                    aria-label={`New ${TYPE_NAMES[type].toLowerCase()} token`}
                    title={`New ${TYPE_NAMES[type].toLowerCase()} token`}
                    onClick={() => (drafted.value = type)}
                  >
                    <Icon of={Plus} />
                  </button>
                }
              >
                <div class="od-tokens" role="group" aria-label={TYPE_TITLES[type]} data-type={type}>
                  {own.map((name) => (
                    <TokenRow key={name} host={host} name={name} tokens={tokens} />
                  ))}
                </div>
              </Section>
            );
          })}
          {names.length > 0 ? null : (
            <p class="od-panel-empty">
              No token yet. A token is a value with a name: a color, a size, a font.
            </p>
          )}
          {host.writable ? (
            <div class="od-token-foot">
              {drafted.value === null ? (
                <Button icon={Plus} onClick={() => (drafted.value = "color")}>
                  New token
                </Button>
              ) : (
                <NewToken host={host} type={drafted.value} drafted={drafted} />
              )}
            </div>
          ) : null}
        </div>
      </Writable.Provider>
    </FoldedSections.Provider>
  );
}

/** Space and Enter press the button that has the focus: the canvas would pan or edit a text. */
function keepButtonKeys(event: KeyboardEvent): void {
  if (event.key !== " " && event.key !== "Enter") return;
  if ((event.target as Element).closest("button") !== null) event.stopPropagation();
}

/** The mode the canvas shows, and what adds, renames and deletes one (not the first). */
function ModeSection({ host, modes }: { host: PanelHost; modes: readonly string[] }) {
  const [message, report] = useMessage();
  const renaming = useSignal(false);
  const shown = host.shownMode.value;
  const rename = (name: string) => {
    renaming.value = false;
    report(host.run("renameMode", { name: shown, newName: name }));
  };
  const act = (action: string) => {
    if (action === "rename") {
      renaming.value = true;
    } else if (action === "delete") {
      report(host.run("deleteMode", { name: shown }));
    } else {
      const name = nextModeName(modes);
      // Shown, since the values edited are those of the mode shown.
      if (report(host.run("addMode", { name }))) host.showMode(name);
    }
  };
  return (
    <section class="od-section" data-section="mode" aria-label="Display mode">
      <div class="od-panel-heading">
        <span class="od-section-title">Display mode</span>
        {host.writable ? (
          <MenuButton
            panel
            label="Mode options"
            icon={Ellipsis}
            options={[
              { value: "add", label: "Add a mode", icon: Plus },
              { value: "rename", label: `Rename ${shown}`, icon: Pencil },
              {
                value: "delete",
                label: `Delete ${shown}`,
                icon: Trash2,
                disabled: shown === modes[0],
              },
            ]}
            onPick={act}
          />
        ) : null}
      </div>
      <div class="od-control">
        <div class="od-row">
          {renaming.value ? (
            <RenameField name={shown} onDone={rename} onCancel={() => (renaming.value = false)} />
          ) : (
            <Segmented
              label="Mode shown on the canvas"
              value={shown}
              segments={modes.map((mode) => ({ value: mode, label: mode }))}
              onPick={(mode) => {
                if (mode !== null) host.showMode(mode);
              }}
            />
          )}
        </div>
        <Message message={message} />
      </div>
    </section>
  );
}

function TokenRow(props: { host: PanelHost; name: string; tokens: Readonly<Tokens> }) {
  const { host, name, tokens } = props;
  const token = tokens.items[name];
  const mode = host.shownMode.value;
  const [message, report] = useMessage();
  /** Its color is picked, in this mode. */
  const picking = useSignal<string | null>(null);
  if (token === undefined) return null;
  const { type } = token;
  const label = tokens.modes.length > 1 ? `Token ${name} value in ${mode}` : `Token ${name} value`;
  const set = (text: string) => ({ name, type, value: text, mode });
  // A value may point to another token: it shows what that one resolves to.
  const resolved = resolvedValue(tokens, name, mode);
  const picked = picking.value === mode;
  let mark: ComponentChildren;
  if (type === "color") {
    mark = (
      <button
        {...swatchProps(resolved)}
        type="button"
        class="od-swatch"
        aria-label={`${label}: pick a color`}
        aria-expanded={picked}
        onClick={() => (picking.value = picked ? null : mode)}
      />
    );
  } else if (type === "gradient") {
    mark = (
      <span class="od-swatch od-swatch-static" style={{ backgroundImage: resolved ?? "none" }} />
    );
  } else {
    mark = (
      <span class="od-token-icon">
        <Icon of={TYPE_ICONS[type]} />
      </span>
    );
  }
  return (
    <div class="od-token" data-token={name}>
      <div class="od-token-row" data-open={picked ? "" : undefined}>
        {mark}
        <TextField
          label={`Token ${name} name`}
          value={shortName(name)}
          onCommit={(text) => report(host.run("renameToken", { name, newName: cssName(text) }))}
        />
        <TextField
          // Another mode, another value: what was typed for this one stays its own.
          key={mode}
          label={label}
          value={token.values[mode] ?? ""}
          onCommit={(text) => report(host.run("setToken", set(text)))}
        />
        <button
          type="button"
          class="od-panel-action od-token-delete"
          aria-label={`Delete ${name}`}
          title="Delete"
          onClick={() => report(host.run("deleteToken", { name }))}
        >
          <Icon of={X} size={14} />
        </button>
      </div>
      {!picked ? null : (
        <div class="od-token-picking">
          <ColorPicker
            key={mode}
            value={resolved}
            // As the mode edited gives them.
            tokens={tokensInMode(without(tokens, name), mode)}
            doc={host.doc}
            interrupted={host.gesture.interrupted}
            onStart={() => host.gesture.end(true)}
            onLive={(text) => report(host.gesture.run("setToken", set(text)))}
            onEnd={(keep) => host.gesture.end(keep)}
            onSet={(text) => report(host.run("setToken", set(text)))}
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

/** The form of a new token: it stays for the next one until it is closed. */
function NewToken(props: { host: PanelHost; type: TokenType; drafted: Drafted }) {
  const { host, type, drafted } = props;
  const [message, report] = useMessage();
  const name = useSignal("");
  const value = useSignal("");
  const form = useRef<HTMLDivElement>(null);
  const focus = () => form.current?.querySelector("input")?.focus();
  useEffect(focus, [type]);
  const create = () => {
    const made = host.run("setToken", {
      name: cssName(name.peek().trim()),
      type,
      value: value.peek(),
    });
    if (!report(made)) return;
    name.value = "";
    value.value = "";
    focus();
  };
  const field = (key: "name" | "value", text: Signal<string>, placeholder: string) => (
    <input
      class="od-field"
      aria-label={`New token ${key}`}
      placeholder={placeholder}
      spellcheck={false}
      value={text.value}
      onInput={(event) => (text.value = event.currentTarget.value)}
      onKeyDown={(event) => {
        if (event.key === "Enter") create();
        else if (event.key === "Escape") {
          event.stopPropagation();
          drafted.value = null;
        }
      }}
    />
  );
  return (
    <Writing>
      <div ref={form} class="od-token-new" role="group" aria-label="New token">
        <div class="od-row">
          {field("name", name, "Name")}
          <Dropdown
            label="New token type"
            value={type}
            options={TOKEN_TYPES.map((one) => ({ value: one, label: TYPE_NAMES[one] }))}
            onPick={(one) => {
              if (one !== null) drafted.value = one as TokenType;
            }}
          />
        </div>
        <div class="od-row">{field("value", value, "Value")}</div>
        <Message message={message} />
        <div class="od-token-new-buttons">
          <Button onClick={() => (drafted.value = null)}>Close</Button>
          <Button variant="primary" onClick={create}>
            Add token
          </Button>
        </div>
      </div>
    </Writing>
  );
}
