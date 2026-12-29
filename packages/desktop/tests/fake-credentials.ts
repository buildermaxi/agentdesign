import type { Credentials } from "../src/credentials.ts";

/** The secrets of servers, in memory: `tokens` and `headers` are what is kept, for good if `stuck`. */
export function fakeCredentials(tokens: Record<string, string> = {}) {
  const headers: Record<string, Readonly<Record<string, string>>> = {};
  const disk = { stuck: false };
  const credentials: Credentials = {
    kept: true,
    of: (origin) => ({
      token: () => tokens[origin] ?? null,
      headers: () => headers[origin] ?? {},
      tokens: {
        read: () => tokens[origin] ?? null,
        keep: (token) => void (tokens[origin] = token),
        forget: () => !disk.stuck && delete tokens[origin],
      },
      get passes() {
        return headers[origin] !== undefined;
      },
      lendHeaders: (given) => void (headers[origin] = given),
      keepHeaders(given) {
        if (given === null) return !disk.stuck && delete headers[origin];
        headers[origin] = given;
        return true;
      },
      forget: () => !disk.stuck && delete tokens[origin] && delete headers[origin],
    }),
  };
  return Object.assign(disk, { credentials, tokens, headers });
}
