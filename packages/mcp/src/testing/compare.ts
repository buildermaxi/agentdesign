import type { HostTrace, TraceSection, TraceStep } from "./host-trace.ts";

/** The most differences told: the first one usually explains the rest. */
const TOLD = 10;

/**
 * Where `actual` is not `expected`, one line each and in the order of the trace: the step, the
 * field, and both values. Empty when the two are the same.
 */
export function traceDifferences(expected: HostTrace, actual: HostTrace): string[] {
  const found: string[] = [];
  const sections = Math.max(expected.sections.length, actual.sections.length);
  for (let i = 0; i < sections && found.length < TOLD; i++) {
    const [wanted, got] = [expected.sections[i], actual.sections[i]];
    const name = wanted?.name ?? got?.name ?? "";
    if (wanted === undefined || got === undefined || wanted.name !== got.name) {
      found.push(`section ${i + 1}: expected ${quoted(wanted?.name)}, got ${quoted(got?.name)}`);
      break;
    }
    compareSection(name, wanted, got, found);
  }
  return found.slice(0, TOLD);
}

function compareSection(
  name: string,
  wanted: TraceSection,
  got: TraceSection,
  found: string[],
): void {
  const steps = Math.max(wanted.steps.length, got.steps.length);
  for (let i = 0; i < steps && found.length < TOLD; i++) {
    const step = got.steps[i] ?? wanted.steps[i];
    compare(`${name}, step ${i + 1} (${titleOf(step)})`, wanted.steps[i], got.steps[i], found);
  }
  compare(`${name}, documents`, wanted.documents, got.documents, found);
}

function titleOf(step: TraceStep | undefined): string {
  return step === undefined ? "" : `${step.by}: ${step.does}`;
}

function compare(at: string, wanted: unknown, got: unknown, found: string[]): void {
  if (found.length >= TOLD || JSON.stringify(wanted) === JSON.stringify(got)) return;
  if (isObject(wanted) && isObject(got) && Array.isArray(wanted) === Array.isArray(got)) {
    const keys = new Set([...Object.keys(wanted), ...Object.keys(got)]);
    const before = found.length;
    for (const key of keys) compare(`${at} › ${key}`, wanted[key], got[key], found);
    // The same fields in another order: a reply's text would differ, so it is told too.
    if (found.length === before) found.push(`${at}: the same fields in another order`);
    return;
  }
  found.push(`${at}: expected ${quoted(wanted)}, got ${quoted(got)}`);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function quoted(value: unknown): string {
  const text = JSON.stringify(value) ?? "nothing";
  return text.length > 300 ? `${text.slice(0, 300)}…` : text;
}
