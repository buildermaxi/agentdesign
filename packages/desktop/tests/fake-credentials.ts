import type { Credentials } from "../src/credentials.ts";

/** The secrets of servers, in memory: `tokens` and `headers` are what is kept. */
export function fakeCredentials(tokens: Record<string, string> = {}) {
  const headers: Record<string, Readonly<Record<string, string>>> = {};
  const credentials: Credentials = {
    kept: true,
    of: (origin) => ({
      token: () => tokens[origin] ?? null,
      headers: () => headers[origin] ?? {},
      tokens: {
        read: () => tokens[origin] ?? null,
        keep: (token) => void (tokens[origin] = token),
        forget: () => void delete tokens[origin],
      },
      get passes() {
        return headers[origin] !== undefined;
      },
      lendHeaders: (given) => void (headers[origin] = given),
      keepHeaders(given) {
        if (given === null) delete headers[origin];
        else headers[origin] = given;
      },
      forget() {
        delete tokens[origin];
        delete headers[origin];
      },
    }),
  };
  return { credentials, tokens, headers };
}
