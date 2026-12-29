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
 * own, encoded or not. One that is a plain short word goes only next to its name (`branch=main`), except a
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
    for (const text of formsOf(value)) {
      if (text === "" || shown(url).includes(text)) continue;
      if (text.length >= TINY && (secret || !PLAIN_WORD.test(text))) {
        patterns.push({ text, pattern: text.length < LONG ? asWord(text) : escaped(text) });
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
  const secrets = new RegExp(patterns.map(({ pattern }) => pattern).join("|"), "gu");
  return (text) => text.replace(secrets, (secret) => whole.get(secret) ?? HIDDEN);
}

const escaped = (text: string) => text.replaceAll(/[\\^$.*+?()[\]{}|/]/g, String.raw`\$&`);

/** Where a word starts: after no letter or digit, but for those of an escape (`%3D`, `\n`, `\u0026`). */
const WORD_STARTS = String.raw`(?:(?<![\p{L}\p{N}])|(?<=%[\dA-Fa-f]{2}|\\[bfnrt]|\\u[\dA-Fa-f]{4}))`;
const asWord = (text: string) => String.raw`${WORD_STARTS}${escaped(text)}(?![\p{L}\p{N}])`;

/** After the name of a value, as in a query, in JSON or in a sentence: `key=`, `"key": "`, `key: `. */
function after(name: string): string {
  const names = [...formsOf(name)].map(escaped).join("|");
  return String.raw`(?<=${WORD_STARTS}(?:${names})\\?["']?\s{0,3}(?:[:=]|%3[AaDd])\s{0,3}\\?["']?)`;
}

/** `value` decoded as a query is, even when it is badly encoded. */
const decoded = (value: string, plus = "%2B") =>
  new URLSearchParams(`v=${value.replaceAll("&", "%26").replaceAll("+", plus)}`).get("v") ?? "";

/** What `value`, as it is in the address, may be written as: decoded, encoded, or in JSON. */
function formsOf(value: string): Set<string> {
  const plain = [decoded(value), decoded(value, "+")];
  const encoded = [
    value,
    ...plain.flatMap((text) => [
      encodeURIComponent(text),
      new URLSearchParams({ v: text }).toString().slice(2),
    ]),
  ];
  return new Set([
    ...plain,
    ...plain.map((text) => JSON.stringify(text).slice(1, -1)),
    ...encoded,
    ...encoded.map((text) => text.replaceAll(/%[\dA-F]{2}/gi, (code) => code.toLowerCase())),
    ...encoded.map((text) => text.replaceAll(/%[\dA-F]{2}/gi, (code) => code.toUpperCase())),
  ]);
}
