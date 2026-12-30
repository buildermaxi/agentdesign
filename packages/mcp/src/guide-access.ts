import type { Connection, Place, ReachableProject } from "./connection.ts";
import { serverInstructions } from "./instructions.ts";

/**
 * The `access` topic of the guide (#20): what a connection may do now, whatever its client was told
 * when it opened. It needs no document and reads none, so it is cheap to ask again. It is the one
 * place that says how to go on after a change.
 */

function where(place: Place | undefined): string {
  switch (place?.kind) {
    case "app":
      return "The agentdesign app of this machine.";
    case "folder":
      return `The designs of the folder \`${place.path}\`, on this machine, and nothing outside it.`;
    case "server":
      return place.projects.length === 0
        ? "A server where you may reach no project now."
        : `These projects of a server, and no other: ${place.projects.map(said).join(", ")}.`;
    case undefined:
      return "A server of agentdesign.";
  }
}

const said = ({ id, name, writes }: ReachableProject) =>
  `${JSON.stringify(name)} (\`${id}\`, ${writes ? "read and write" : "read only"})`;

/** Whether what may be done is not the same in every project. */
const isMixed = (place: Place | undefined) =>
  place?.kind === "server" && new Set(place.projects.map(({ writes }) => writes)).size > 1;

export function accessTopic(connection: Connection): string[] {
  const { writes, caller, place } = connection;
  return [
    "# Your access now",
    `- **Where**: ${where(place)}`,
    `- **What**: ${writes ? "read and write" : "read only: no tool that writes is served to you"}${isMixed(place) ? ", but where the project is read only" : ""}.`,
    ...(caller === undefined ? [] : [`- **As**: \`${caller}\`.`]),
    "",
    "## When it is not what you were told",
    "Your client may still hold the tools and the instructions of when it connected. What is below " +
      "takes their place.",
    "1. **List the tools again** (`tools/list`), or ask the user to reconnect this server in your " +
      "client. A client that keeps the former list needs a new session.",
    "2. **A refused call was not made**, and is not made later by itself. With `access-ended`, " +
      "`save-unknown`, `outcome-unknown`, an HTTP error of 500 or more, or no answer at all, part of it may have been: read the design " +
      "before you do it again.",
    "3. **Given the right to write again**, read the design first: others may have changed it. " +
      "get_guide with no topic has how to work with the access you have now.",
    "4. **Refused with HTTP 401** (the token ended), nothing here answers, this topic included: tell " +
      "the user, who asks the server's owner. A new token takes a new connection.",
    "",
    "## Your instructions now",
    serverInstructions(connection),
  ];
}
