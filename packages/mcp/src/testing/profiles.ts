import { type Connection, FULL_CONNECTION } from "../connection.ts";
import { remoteNotes } from "../instructions.ts";
import { type ToolNeed, TOOLS } from "../tools.ts";

/**
 * The connections the real hosts give (#20): what the guidance is checked on, and what the public
 * reference shows. Each host's own test compares what it serves with its profile here.
 */
export type ProfileName = "app" | "folder" | "remoteWriter" | "remoteReader";

export type Profile = {
  /** As the public reference names it. */
  title: string;
  /** Who gets it. */
  what: string;
  connection: Connection;
};

const without = (...needs: ToolNeed[]) =>
  new Set([...FULL_CONNECTION.services].filter((need) => !needs.includes(need)));

const REMOTE = {
  references: true,
  services: without("fonts", "files"),
  place: { kind: "project", id: "0123456789abcdef", name: "Shop" },
  caller: "claude#0123456789ab",
} as const;
/** With what its host adds (`serve-remote.ts`), at an address that never changes. */
const remote = (writes: boolean): Connection => ({
  ...REMOTE,
  writes,
  notes: remoteNotes(
    { id: REMOTE.caller, writes },
    `https://design.example.com/projects/${REMOTE.place.id}/images`,
  ),
});

export const PROFILES: Readonly<Record<ProfileName, Profile>> = {
  app: {
    title: "App",
    what: "the desktop app, on its own machine",
    connection: { ...FULL_CONNECTION, place: { kind: "app" } },
  },
  folder: {
    title: "Folder",
    what: "`agentdesign serve <folder>`, on its own machine",
    connection: {
      writes: true,
      references: false,
      services: without("assets", "fonts"),
      place: { kind: "folder", path: "/work/designs" },
    },
  },
  remoteWriter: {
    title: "Remote, write",
    what: "`agentdesign serve --remote`, with the `write` role in the project",
    connection: remote(true),
  },
  remoteReader: {
    title: "Remote, read",
    what: "`agentdesign serve --remote`, with the `read` role in the project",
    connection: remote(false),
  },
};

/** The tools `connection` is served, in the order `tools/list` gives them. */
export const servedTools = (connection: Connection): string[] =>
  TOOLS.filter((tool) => tool.servedTo(connection)).map(({ name }) => name);
