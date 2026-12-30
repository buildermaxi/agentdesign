import type { Credentials } from "../src/credentials.ts";

/** The tokens of servers, in memory: what is kept, for good if `stuck`. */
export function fakeCredentials(tokens: Record<string, string> = {}) {
  const disk = { stuck: false };
  const credentials: Credentials = {
    kept: true,
    of: (origin) => ({
      read: () => tokens[origin] ?? null,
      keep: (token) => void (tokens[origin] = token),
      forget: () => !disk.stuck && delete tokens[origin],
    }),
  };
  return Object.assign(disk, { credentials, tokens });
}
