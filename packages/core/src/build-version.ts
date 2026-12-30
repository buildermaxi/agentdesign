/** What `scripts/build.ts` puts in every bundle it makes at once. */
declare const AGENTDESIGN_BUILD: string | undefined;

/**
 * The last version that was released: the same as `version` in the `package.json` of `desktop` (a test
 * checks it). The release pull request alone changes both. No build is called that: one made from a clone says so.
 */
export const SOURCE_VERSION = "0.2.0";

/**
 * The build this program is of. The same in all that was built together (the command, the server, its
 * page, the bridge), so two that differ are of two builds. A release has its own (`0.2.0`), a clone
 * after it `0.2.0+source.<commit>`, and code that runs with no build `0.2.0+source`. It says nothing of what
 * two programs can do together: `SYNC_PROTOCOLS` and `SCHEMA_VERSION` do.
 */
export const BUILD_VERSION =
  typeof AGENTDESIGN_BUILD === "string" ? AGENTDESIGN_BUILD : `${SOURCE_VERSION}+source`;
