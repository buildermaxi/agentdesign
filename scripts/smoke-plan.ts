// What `bun run smoke` is made of, written apart from what runs it: `packages/desktop/tests/smoke/main.ts`
// says which groups it has and which it ran, and each run of Electron is compared with this list. A group
// that is no longer called, or that nobody wrote here, fails (#21).

/** The groups of checks of the main run, in its order. */
export const MAIN_GROUPS = [
  "start",
  "front",
  "editor",
  "gestures",
  "text",
  "panels",
  "properties",
  "palette",
  "mcp",
  "comments",
  "tabs",
  "background",
  "history",
  "agents",
  "files",
  "images",
  "tools",
  "export",
  "fonts",
  "render",
  "css",
  "lint",
  "home",
  "settings",
  "appearance",
  "browser",
  "trace",
  "server",
  "close",
] as const;

/** The last group of the main run closes the app: it is part of every one. */
const ALWAYS = "close";

/** A group that is one check that fails, to see what a failure leaves: never run unless asked for. */
export const FORCED_FAILURE = "forced-failure";

/**
 * The other runs of Electron, by the group of checks each reports. Those of a list depend on one another
 * and stay together, in this order: `remote` leaves a server, finds it again, then starts
 * with no address given, twice: the second time on the server added in Settings.
 */
export const OTHER_RUNS = {
  offline: [{ run: "offline", group: "offline" }],
  "port-taken": [{ run: "port-taken", group: "port-taken" }],
  "other-version": [{ run: "other-version", group: "port-taken" }],
  joined: [{ run: "joined", group: "joined" }],
  remote: [
    { run: "remote-first", group: "remote-first" },
    { run: "remote-again", group: "remote-again" },
    { run: "remote-last", group: "remote-last" },
    { run: "remote-added", group: "remote-added" },
  ],
} as const;
export type OtherRun = keyof typeof OTHER_RUNS;
const OTHERS = Object.keys(OTHER_RUNS) as OtherRun[];

/** The app of `offline` starts on the font cache these groups filled, a family of the panel's included. */
const OFFLINE_NEEDS = ["properties", "fonts"];

/** The runs of Electron asked for: the groups of the main one, none if it does not run, and the others. */
export type Plan = { main: string[]; others: OtherRun[] };

/** What each shard has but the last one, which has all that is left: `offline`, with the groups it needs. */
const FIRST_SHARDS: Readonly<Record<string, Plan>> = {
  editing: { main: ["start", "front", "editor", "gestures", "text", ALWAYS], others: [] },
  servers: { main: [], others: ["port-taken", "other-version", "joined", "remote"] },
};
const LAST_SHARD = "rest";
/** `--shard=<name>`: CI runs each on a machine of its own, so with its own display, home and ports. */
export const SHARDS = [...Object.keys(FIRST_SHARDS), LAST_SHARD];

function planOfShard(shard: string): Plan {
  if (shard !== LAST_SHARD) {
    const plan = FIRST_SHARDS[shard];
    if (plan === undefined) throw new Error(`No shard is named ${shard}: ${SHARDS.join(", ")}.`);
    return plan;
  }
  const first = Object.values(FIRST_SHARDS);
  const main = new Set(first.flatMap((plan) => plan.main));
  const others = new Set(first.flatMap((plan) => plan.others));
  return {
    main: MAIN_GROUPS.filter((group) => group === ALWAYS || !main.has(group)),
    others: OTHERS.filter((name) => !others.has(name)),
  };
}

/** The switches of `bun run smoke`, and those of `--only=remote` for a server that is there already. */
const SWITCH = /^--(only|shard|origin|port)=(.+)$/;

/** What `args`, the command line, asks for. Throws on what it does not know: a typo would run less. */
export function planOf(args: readonly string[]): Plan {
  const only: string[] = [];
  const shards: string[] = [];
  for (const arg of args) {
    if (arg === "--no-build") continue;
    const [, name, value] = SWITCH.exec(arg) ?? [];
    if (name === undefined) throw new Error(`\`bun run smoke\` has no switch ${arg}.`);
    if (name === "only") only.push(...value!.split(","));
    if (name === "shard") shards.push(value!);
  }
  if (shards.length > 1 || (shards.length === 1 && only.length > 0)) {
    throw new Error("Give one `--shard`, or `--only`.");
  }
  if (shards.length === 1) return planOfShard(shards[0]!);
  if (only.length === 0) return { main: [...MAIN_GROUPS], others: OTHERS };
  const main = new Set<string>();
  const others = new Set<OtherRun>();
  for (const name of only) {
    if (Object.hasOwn(OTHER_RUNS, name)) others.add(name as OtherRun);
    else if (name === FORCED_FAILURE || (MAIN_GROUPS as readonly string[]).includes(name)) {
      main.add(name);
    } else {
      const known = [...MAIN_GROUPS, ...OTHERS].join(", ");
      throw new Error(`No group of the smoke test is named ${name}: ${known}.`);
    }
  }
  if (others.has("offline")) for (const group of OFFLINE_NEEDS) main.add(group);
  if (main.size > 0) main.add(ALWAYS);
  return { main: [...main], others: OTHERS.filter((name) => others.has(name)) };
}

/** Every run of `plan`, in order, with the groups it must report. */
export function runsOf({ main, others }: Plan): { run: string; groups: readonly string[] }[] {
  return [
    ...(main.length === 0 ? [] : [{ run: "main", groups: main }]),
    ...others.flatMap((name) =>
      OTHER_RUNS[name].map(({ run, group }) => ({ run, groups: [group] })),
    ),
  ];
}

/** What to type to run `group` of `run` again. */
export function reproduce(run: string, group: string | undefined): string {
  const name =
    run === "main"
      ? group
      : OTHERS.find((other) => OTHER_RUNS[other].some((one) => one.run === run));
  return `bun run smoke${name === undefined ? "" : ` --only=${name}`}`;
}
