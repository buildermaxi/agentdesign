import type { McpServer } from "@modelcontextprotocol/server";
import type { KnownFile } from "./app.ts";
import { type CallObserver, watchCall } from "./calls.ts";
import { type Connection, connectionOf, type ReachableProject } from "./connection.ts";
import { type FileReferences, NO_SUCH_DESIGN, type OpenDocuments } from "./documents.ts";
import {
  fileError,
  formerCall,
  hostError,
  notServed,
  type Outcome,
  registerEach,
  type ToolCall,
  type ToolDefinition,
  type ToolNeed,
  TOOLS,
  toResult,
  type ToolServices,
  type VerifiedCaller,
} from "./tools.ts";

/**
 * The projects of a server, as one verified caller reaches them (#123). A call is for one project, the one
 * its arguments name (`ToolDefinition.namedBy`): it is found, and the access to it asked, before the tool
 * runs, and the tool is then given the services of that project alone. So what it names besides (a
 * node, a transaction, an image) is never looked for in another, and there is no project of the session.
 *
 * One the caller may not reach is said nowhere, and refused as one that does not exist.
 */
export type Projects = {
  /** What each project is served with. */
  serves: ReadonlySet<ToolNeed>;
  /** Those the caller may reach now, by name: asked again at each call. */
  list(): readonly ReachableProject[];
  /** The project `reference` is written with, whether there is one or not; `undefined`: it is no reference. */
  idOf(reference: string): string | undefined;
  /** Opens project `id`. Told of one with no access before anything is looked at. */
  reach(id: string): Promise<ReachedProject | "no-access" | "unavailable">;
  /** The designs of project `id`, which is not opened for it. `null`: they cannot be listed now. */
  designs(id: string): Promise<readonly ListedDesign[] | null>;
  /** Tells the people of the projects that a call about no single one, or about `id` alone, was made. */
  heard: (id: string | undefined) => CallObserver;
};

export type ReachedProject = {
  services: ToolServices;
  /** With what it may do in this project, as it was when the project was reached. */
  caller: VerifiedCaller;
  onCall: CallObserver;
};

/** A design of a project, as list_files gives it. */
export type ListedDesign = Omit<KnownFile, "pages"> & {
  /** Read only for the designs listed: it takes the whole file. `null`: unreadable, or not read in time. */
  pages(): Promise<number | null>;
  open: boolean;
  /** A person looks at it. */
  active: boolean;
};

const NO_DOCUMENTS: OpenDocuments = {
  list: () => [],
  active: () => null,
  resolvePath: async (path) => path,
};
const NO_REFERENCES: FileReferences = { check: () => NO_SUCH_DESIGN };
/** What a call about no single project reaches: no document, no library, nothing to write. */
const NO_SERVICES: ToolServices = { documents: NO_DOCUMENTS, references: NO_REFERENCES };

/** Registers the tools that `connection`, what the caller may do in at least one project, is served. */
export function registerProjectTools(
  server: McpServer,
  projects: Projects,
  connection: Connection,
  caller: VerifiedCaller,
): void {
  /** What each call running reaches, by request ID. */
  const running = new Map<string | number, ToolCall>();
  registerEach(server, connection, (id) => {
    const call = running.get(id);
    if (call === undefined) throw new Error("The call was given no project.");
    return call;
  });

  server.server.use("tools/call", async (request, ctx, next) => {
    const { name, arguments: args } = request.params ?? {};
    const tool = TOOLS.find((each) => each.name === name);
    if (tool === undefined) return await next(request, ctx);
    const never = notServed(name, connection) ?? formerCall(name, args, connection);
    if (never !== undefined) return toResult(never);
    const found = await reachedBy(tool, args);
    if ("ok" in found) return toResult(found);
    const { call, observer } = found;
    return await watchCall(observer, caller.id, request.params, async (watcher) => {
      const refused = notServed(name, call.connection) ?? formerCall(name, args, call.connection);
      if (refused !== undefined) return toResult(refused);
      const { id } = ctx.mcpReq;
      running.set(id, { ...call, watcher });
      try {
        return await next(request, ctx);
      } finally {
        running.delete(id);
      }
    });
  });

  /** What a call of `tool` with `args` reaches, or why it reaches nothing. */
  async function reachedBy(
    tool: ToolDefinition,
    args: unknown,
  ): Promise<{ call: ToolCall; observer: CallObserver } | (Outcome & { ok: false })> {
    const { namedBy } = tool;
    const given = (args ?? {}) as Record<string, unknown>;
    if (namedBy === "none" || namedBy === "projects") {
      const { project } = given;
      const asked = namedBy === "projects" && project !== undefined;
      if (asked && !projects.list().some(({ id }) => id === project)) {
        return noProject(tool, "unknown-project", projects.list());
      }
      const call = { services: NO_SERVICES, connection, caller, projects };
      return { call, observer: projects.heard(asked ? (project as string) : undefined) };
    }
    const named = given[namedBy];
    const writable = () => projects.list().filter(({ writes }) => writes);
    if (typeof named !== "string") {
      return namedBy === "project"
        ? noProject(tool, "project-required", writable())
        : noDesign(tool, namedBy);
    }
    const id = namedBy === "project" ? named : projects.idOf(named);
    const reached = id === undefined ? "no-access" : await projects.reach(id);
    if (reached === "no-access") {
      return namedBy === "project"
        ? noProject(tool, "unknown-project", writable())
        : fileError(NO_SUCH_DESIGN);
    }
    if (reached === "unavailable") {
      return hostError({
        reason: "project-unavailable",
        message:
          `${tool.name} was not run: the project cannot be opened now. The server's owner finds why ` +
          "in its log.",
      });
    }
    const { services, caller: here, onCall } = reached;
    const call = { services, connection: connectionOf(services, here, connection), caller: here };
    return { call, observer: onCall };
  }
}

/** The refusal of a call that says no design. */
function noDesign({ name }: ToolDefinition, argument: "file" | "path") {
  return fileError({
    reason: "file-required",
    message:
      `${name} was not run: it does not say which design it is for. Give \`${argument}\`, the \`path\` ` +
      "list_files gives (`opendesign://…`).",
  });
}

/** The refusal of a call whose `project` is missing, or is none of the caller's. */
function noProject(
  { name }: ToolDefinition,
  reason: "project-required" | "unknown-project",
  among: readonly ReachableProject[],
): Outcome & { ok: false } {
  const why =
    reason === "project-required"
      ? "it does not say which project it is for"
      : "`project` is the ID of none you may use it in";
  const those = among.map((each) => `${JSON.stringify(each.name)} (\`${each.id}\`)`).join(", ");
  return {
    ok: false,
    error: {
      kind: "file",
      reason,
      message:
        `${name} was not run: ${why}. ` +
        (those === "" ? "There is none now." : `Give \`project\`, the ID of one of: ${those}.`),
      projects: among.map((each) => ({ id: each.id, name: each.name })),
    },
  };
}
