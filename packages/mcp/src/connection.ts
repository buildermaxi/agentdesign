import type { ToolNeed, ToolServices, VerifiedCaller } from "./tools.ts";

/**
 * What one connection can do: the grant of its caller, how its designs are named, and the services
 * of its host. The tools registered, the instructions, the prompts, the descriptions and the guide
 * are all written from this one value, so none tells an agent to call what it is not served (#20).
 */
export type Connection = {
  /** Without it, the tools that write are not served, and the guidance is to inspect. */
  writes: boolean;
  /** Designs are named by reference (`FileReferences`), never by a path. */
  references: boolean;
  services: ReadonlySet<ToolNeed>;
  /** Where it leads, when its host says so. */
  place?: Place | undefined;
  /** The verified name its writes are under (`VerifiedCaller`); without, the client's own. */
  caller?: string | undefined;
  /** What its host adds to the instructions. */
  notes?: string | undefined;
};

/** What a connection reaches: never where on a remote machine it is, nor a project it may not reach. */
export type Place =
  | { kind: "app" }
  | { kind: "folder"; path: string }
  | { kind: "server"; projects: readonly ReachableProject[] };

/** A project of a server that its caller may read, or write too. */
export type ReachableProject = { id: string; name: string; writes: boolean };

/** Whose name a caller's writes, marks and claims are under, in the words of a tool or the guide. */
export const ownName = ({ caller }: Connection) =>
  caller === undefined ? "your client's name" : "the name of your access";

const NEEDS: readonly ToolNeed[] = [
  "document",
  "assets",
  "images",
  "renderer",
  "app",
  "fonts",
  "transactions",
  "files",
];

/** A connection with every service, on this machine: what the app serves. */
export const FULL_CONNECTION: Connection = {
  writes: true,
  references: false,
  services: new Set(NEEDS),
};

/** What `services` allow `caller`, or anyone when the host verifies none. */
export function connectionOf(
  services: ToolServices,
  caller?: VerifiedCaller,
  { place, notes }: Pick<Connection, "place" | "notes"> = {},
): Connection {
  const has: Record<ToolNeed, boolean> = {
    document: true,
    assets: services.assets !== undefined,
    images: (services.assets ?? services.images) !== undefined,
    renderer: services.renderer !== undefined,
    app: services.app !== undefined,
    fonts: services.fonts !== undefined,
    transactions: services.transactions !== undefined,
    files: services.files !== undefined,
  };
  return {
    writes: caller?.writes !== false,
    references: services.references !== undefined,
    services: new Set(NEEDS.filter((need) => has[need])),
    place,
    caller: caller?.id,
    notes,
  };
}

/** What a missing service leaves an agent without, and what to do instead. */
const MISSING: Readonly<Record<ToolNeed, string | null>> = {
  document: null,
  assets:
    "**No image can be added here**: an `https` or `data:` image in a write is refused. Use an " +
    "`asset://` image a design here has already, or draw a placeholder and tell the user.",
  // Said by the two around it: `assets` without a library to write, `renderer` without one to look.
  images: null,
  renderer:
    "**Nothing is rendered here**: no screenshot, no measure and no lint. Say what you could not check.",
  app: "**Files cannot be listed, opened or created here**: work in the designs the user opens.",
  fonts:
    "**Fonts are neither listed nor downloaded here**, and a missing one is not reported: name a " +
    "family the design uses already or the user asks for, with a generic one after it.",
  transactions: "**There are no transactions here**: each write is an undo step of its own.",
  files:
    "**No image or PDF file is written here**: show the user a screenshot, and say that it is no file.",
};

/** What a server without `need` cannot do, in words. */
export const missingService = (need: ToolNeed) => MISSING[need] ?? "";

/** What a caller that only reads has a use for. */
const FOR_READERS: ReadonlySet<ToolNeed> = new Set(["renderer", "app", "files"]);

/** The same for each service `connection` lacks and has a use for. */
export function missingServices({ services, writes }: Connection): string[] {
  const used = (need: ToolNeed) => writes || FOR_READERS.has(need);
  return NEEDS.filter((need) => !services.has(need) && used(need)).flatMap(
    (need) => MISSING[need] ?? [],
  );
}
