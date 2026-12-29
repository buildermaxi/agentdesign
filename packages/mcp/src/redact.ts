// The secrets of the server's address, out of what the bridge says and logs.

/** `url` as the agent is told it: what it may hold of a secret is for the server alone. */
export const shown = ({ origin, pathname }: URL) => `${origin}${pathname}`;

/** What stands in a message for a secret it quoted. */
const HIDDEN = "[hidden]";
/** From this length on, a secret is looked for within longer words too. */
const LONG = 8;
/**
 * What may be a word or a number of the message itself: `main`, `True`, `503`. A token of that shape is
 * hardly one, and to hide it wherever it stands would spoil what the agent has to read.
 */
const PLAIN_WORD = /^(?:\p{L}?\p{Ll}{0,6}|\p{Lu}{1,7}|\d{1,5})$/u;
/** Too short to be a secret, or to be hidden without harm. */
const TINY = 4;

/**
 * Takes the secrets of `url` out of a text that may quote the address, or a part of it: a proxy tells
 * which key it does not know. The address itself is left as `shown`; the login, the query and the
 * fragment go when they are quoted whole. Each value of the query and each part of the login goes on its
 * own, however it is written. One that is a plain short word goes only next to its name (`branch=main`), except a
 * password, which is one whatever it looks like. What `shown` tells anyway stays.
 */
export function redactor(url: URL): (text: string) => string {
  const { href, username, password, search, hash } = url;
  const login = `${username}${password === "" ? "" : `:${password}`}`;
  const whole = new Map([
    [href, shown(url)],
    [login === "" ? "" : `${login}@`, ""],
    [search, ""],
    [hash, ""],
  ]);
  whole.delete("");
  const patterns = [...whole.keys()].map((text) => ({ text, pattern: escaped(text) }));

  const add = (value: string, { name = "", password: secret = false } = {}) => {
    for (const text of readings(value)) {
      if (text === "" || shown(url).includes(text)) continue;
      if (text.length >= TINY && (secret || !PLAIN_WORD.test(text))) {
        patterns.push({ text, pattern: text.length < LONG ? asWord(text) : spelled(text) });
      } else if (name !== "") {
        patterns.push({ text, pattern: `${after(name)}${asWord(text)}` });
      }
    }
  };
  for (const pair of search.slice(1).split("&")) {
    const [, name = "", value = ""] = /^([^=]*)=?(.*)$/s.exec(pair) ?? [];
    // With no value, what is there is the secret.
    if (value === "") add(name);
    else add(value, { name });
  }
  add(username);
  add(password, { password: true });
  if (login !== "") {
    add(login);
    // As it is sent: `Authorization: Basic …`.
    add(Buffer.from(`${decoded(username)}:${decoded(password)}`).toString("base64"));
  }

  if (patterns.length === 0) return (text) => text;
  // The longest first: one secret may start another.
  patterns.sort((a, b) => b.text.length - a.text.length);
  const all = [...new Set(patterns.map(({ pattern }) => pattern))].join("|");
  return (text) => {
    try {
      return text.replace(new RegExp(all, "gu"), (secret) => whole.get(secret) ?? HIDDEN);
    } catch {
      // An address over some 16,000 characters makes a pattern the engine refuses.
      return HIDDEN;
    }
  };
}

const escaped = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);

/** Where a word starts: after no letter or digit, but for those of an escape (`%3D`, `\n`, `\u0026`). */
const WORD_STARTS = String.raw`(?:(?<![\p{L}\p{N}])|(?<=%(?:25)*[\dA-Fa-f]{2}|\\[bfnrt]|\\u[\dA-Fa-f]{4}))`;
const asWord = (text: string) => String.raw`${WORD_STARTS}${spelled(text)}(?![\p{L}\p{N}])`;

/** After the name of a value, as in a query, in JSON or in a sentence: `key=`, `"key": "`, `key: `. */
function after(name: string): string {
  const names = [...readings(name)].map(spelled).join("|");
  return String.raw`(?<=${WORD_STARTS}(?:${names})\\?["']?\s{0,3}(?:[:=]|%(?:25)*3[AaDd])\s{0,3}\\?["']?)`;
}

/** `value` decoded as a query is, even when it is badly encoded. */
const decoded = (value: string, plus = "%2B") =>
  new URLSearchParams(`v=${value.replaceAll("&", "%26").replaceAll("+", plus)}`).get("v") ?? "";

/** What `value`, as it is in the address, may stand for: a plus is one, or a space. */
const readings = (value: string) => new Set([value, decoded(value), decoded(value, "+")]);

/** `text` in each way a server may write it: as it is, or in an address, in JSON or in HTML. */
const spelled = (text: string) => Array.from(text, spellings).join("");

const HTML_NAMES: Readonly<Record<string, string>> = {
  "&": "amp",
  "<": "lt",
  ">": "gt",
  '"': "quot",
  "'": "apos",
};
const JSON_LETTERS: Readonly<Record<string, string>> = {
  "\b": "b",
  "\f": "f",
  "\n": "n",
  "\r": "r",
  "\t": "t",
};

function spellings(char: string): string {
  // No server encodes these, and a token is made of them: a pattern has a largest size.
  if (/[A-Za-z\d]/.test(char)) return char;
  // Encoded once, or again as a part of another address: `%2F`, `%252F`.
  const inAddress = Array.from(Buffer.from(char), (byte) => `%(?:25)*${anyCase(byte, 2)}`).join("");
  const inJson = Array.from(
    { length: char.length },
    (_, at) => String.raw`\\u${anyCase(char.charCodeAt(at), 4)}`,
  ).join("");
  const ways = [escaped(char), inAddress, inJson];
  if (/[^\p{L}\p{N}]/u.test(char)) {
    const code = char.codePointAt(0) ?? 0;
    ways.push(`&#0*${code};`, `&#[xX]0*${anyCase(code, 1)};`);
    if (char in HTML_NAMES) ways.push(`&${HTML_NAMES[char]};`);
    if (char in JSON_LETTERS) ways.push(String.raw`\\${JSON_LETTERS[char]}`);
    if (/["\\/']/.test(char)) ways.push(String.raw`\\${escaped(char)}`);
    if (char === " ") ways.push(String.raw`\+`);
  }
  // The longer first: `\\` is one backslash of JSON, not two.
  return `(?:${ways.toSorted((a, b) => b.length - a.length).join("|")})`;
}

/** The digits of `code` in hexadecimal, small or capital. */
const anyCase = (code: number, digits: number) =>
  code
    .toString(16)
    .padStart(digits, "0")
    .replaceAll(/[a-f]/g, (letter) => `[${letter}${letter.toUpperCase()}]`);

/** `value` with `redact` done on each text in it, names included. */
export function redactedIn(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((each) => redactedIn(each, redact));
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, each]) => [redact(name), redactedIn(each, redact)]),
  );
}
