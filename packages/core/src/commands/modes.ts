import type { Patch } from "../patch.ts";
import { isModeName, MODE_NAME_RULE, type Tokens } from "../tokens.ts";
import {
  clampIndex,
  type Command,
  type IndexDiagnostic,
  invalid,
  type InputResult,
  readIndex,
  readObject,
  withDiagnostics,
} from "./contract.ts";
import { listModes } from "./tokens.ts";

/**
 * Token modes (#63): light and dark, or brands. Every token has a value in every
 * mode; the first mode is the default one, and cannot be deleted. Each command is one history
 * entry, so its undo restores every value it removed.
 */

export type AddModeInput = { name: string };
export type AddModeOutput = Record<string, never>;

/** Adds mode `name` after the others: each token gets its value in the first mode there. */
export const addMode: Command<AddModeInput, AddModeOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name"], []);
    if (!fields.ok) return fields;
    const name = readModeName(fields.value.name, "name");
    if (!name.ok) return name;
    return { ok: true, value: { name: name.value } };
  },
  compute(doc, { name }) {
    const { modes, items } = doc.tokens;
    if (modes.includes(name)) return invalid(`A mode \`${name}\` already exists.`);
    const first = modes[0] as string;
    const patches: Patch[] = [modesPatch([...modes, name])];
    for (const [token, { values }] of Object.entries(items)) {
      patches.push({
        op: "add",
        path: ["tokens", "items", token, "values", name],
        value: values[first] as string,
      });
    }
    return { ok: true, patches, output: {} };
  },
};

export type RenameModeInput = { name: string; newName: string };
export type RenameModeOutput = Record<string, never>;

/** Renames mode `name` in place, with every token's value in it. The same name changes nothing. */
export const renameMode: Command<RenameModeInput, RenameModeOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name", "newName"], []);
    if (!fields.ok) return fields;
    const name = readModeName(fields.value.name, "name");
    if (!name.ok) return name;
    const newName = readModeName(fields.value.newName, "newName");
    if (!newName.ok) return newName;
    return { ok: true, value: { name: name.value, newName: newName.value } };
  },
  compute(doc, { name, newName }) {
    const { modes, items } = doc.tokens;
    const unknown = unknownMode(doc.tokens, name);
    if (unknown !== undefined) return unknown;
    if (newName === name) return { ok: true, patches: [], output: {} };
    if (modes.includes(newName)) return invalid(`A mode \`${newName}\` already exists.`);
    const patches: Patch[] = [modesPatch(modes.map((mode) => (mode === name ? newName : mode)))];
    for (const [token, { values }] of Object.entries(items)) {
      const path = ["tokens", "items", token, "values"];
      patches.push(
        { op: "add", path: [...path, newName], value: values[name] as string },
        { op: "remove", path: [...path, name] },
      );
    }
    return { ok: true, patches, output: {} };
  },
};

export type DeleteModeInput = { name: string };
export type DeleteModeOutput = Record<string, never>;

/** Deletes mode `name` with every token's value in it. The first mode cannot be deleted. */
export const deleteMode: Command<DeleteModeInput, DeleteModeOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name"], []);
    if (!fields.ok) return fields;
    const name = readModeName(fields.value.name, "name");
    if (!name.ok) return name;
    return { ok: true, value: { name: name.value } };
  },
  compute(doc, { name }) {
    const { modes, items } = doc.tokens;
    const unknown = unknownMode(doc.tokens, name);
    if (unknown !== undefined) return unknown;
    if (modes[0] === name) {
      return invalid(
        `\`${name}\` is the first mode, which cannot be deleted: move another mode first.`,
      );
    }
    const patches: Patch[] = Object.keys(items).map((token) => ({
      op: "remove",
      path: ["tokens", "items", token, "values", name],
    }));
    patches.push(modesPatch(modes.filter((mode) => mode !== name)));
    return { ok: true, patches, output: {} };
  },
};

export type MoveModeInput = { name: string; index: number };
/** `diagnostics` only when `index` was past the end. */
export type MoveModeOutput = { diagnostics?: IndexDiagnostic[] };

/**
 * Moves mode `name` to `index`, counted among the other modes (0 makes it the first mode, the
 * default one). Its place unchanged changes nothing.
 */
export const moveMode: Command<MoveModeInput, MoveModeOutput> = {
  parseInput(input) {
    const fields = readObject(input, ["name", "index"], []);
    if (!fields.ok) return fields;
    const name = readModeName(fields.value.name, "name");
    if (!name.ok) return name;
    const index = readIndex(fields.value.index);
    if (!index.ok) return index;
    if (index.value === undefined) return invalid("`index` must be a non-negative integer.");
    return { ok: true, value: { name: name.value, index: index.value } };
  },
  compute(doc, { name, index: requested }) {
    const { modes } = doc.tokens;
    const unknown = unknownMode(doc.tokens, name);
    if (unknown !== undefined) return unknown;
    const others = modes.filter((mode) => mode !== name);
    const count = others.length;
    // Past the end is the end, as for pages (#129).
    const { index, diagnostics } = clampIndex(
      requested,
      count,
      `there ${count === 1 ? "is 1 other mode" : `are ${count} other modes`}`,
    );
    const output = withDiagnostics({}, diagnostics);
    if (modes.indexOf(name) === index) return { ok: true, patches: [], output };
    others.splice(index, 0, name);
    return { ok: true, patches: [modesPatch(others)], output };
  },
};

/** The list of modes replaced as a whole: the model has no array insert. */
function modesPatch(modes: string[]): Patch {
  return { op: "update", path: ["tokens", "modes"], value: modes };
}

function readModeName(value: unknown, field: string): InputResult<string> {
  return isModeName(value)
    ? { ok: true, value }
    : invalid(`\`${field}\` must be a mode name: ${MODE_NAME_RULE}.`);
}

function unknownMode(
  tokens: Readonly<Tokens>,
  name: string,
): { ok: false; message: string } | undefined {
  return tokens.modes.includes(name)
    ? undefined
    : invalid(`There is no mode \`${name}\`: the modes are ${listModes(tokens)}.`);
}
