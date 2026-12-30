/**
 * `text` without the characters of `blank` at either end. By hand: the engine tries an expression
 * such as `/[ \t]+$/` again from each character of a run inside the text, which is quadratic.
 */
export function trimOf(text: string, blank: ReadonlySet<string>): string {
  let start = 0;
  let end = text.length;
  while (start < end && blank.has(text[start] as string)) start++;
  while (end > start && blank.has(text[end - 1] as string)) end--;
  return text.slice(start, end);
}
