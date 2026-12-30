import { CODE_LENGTH, CODE_LETTERS, type InvitationRefusal } from "@opendesign/core";
import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";

/**
 * Who may reach which project of a remote server (#269), in `<data folder>/access.sqlite`. The
 * designs stay the files of each project's folder: here are only the projects, a public ID for each
 * design, and the access. A rebuilt catalogue gives the IDs again and never an access, which only
 * the owner of the machine gives, with `agentdesign access`.
 *
 * Every question is asked of the database, never of a copy: an access ends in a server that runs as
 * soon as another process says so.
 */
export type AccessStore = {
  projects(): Project[];
  project(id: string): Project | undefined;
  /** Its folder is the caller's to check (`checkProjectFolder`). */
  addProject(name: string, folder: string): Project;
  /** Its designs' IDs and its grants go too; its files stay. */
  removeProject(id: string): boolean;

  principals(): Principal[];
  addPrincipal(kind: PrincipalKind, name: string): Principal;
  /** Its grants and its credentials go too. */
  removePrincipal(id: string): boolean;

  grants(): Grant[];
  /** `null`: none any more. */
  grant(principalId: string, projectId: string, role: Role | null): void;

  credentials(): Credential[];
  /** A new credential. Its token is given here once: only its hash is kept. */
  issue(principalId: string, days: number): { id: string; token: string; expiresAt: number };
  /**
   * Ends a credential, or an invitation: with the device it gave, when it was used. `false` when
   * nothing of that ID could be used.
   */
  revoke(id: string): boolean;

  invitations(): Invitation[];
  /**
   * A code for one more device of a person, who has an access to that project. It works once, for
   * `lifeMs`, and the device then has `days`. The code is given here once: only its hash is kept.
   */
  invite(
    principalId: string,
    projectId: string,
    lasts: { lifeMs: number; days: number },
  ): { id: string; code: string; expiresAt: number };
  /** What `code` is for, as it is now. It is as good after as before. */
  invitation(code: string): Refused | { ok: true; invited: Invited };
  /**
   * Uses `code`: one credential, whose token only `attempt` makes again. The same `attempt`
   * gives the same `device` the same one for a while (`RETRY_MS`), for a client that had no answer.
   * Without, there is no retry.
   */
  accept(
    code: string,
    attempt: string | null,
    device: Device,
  ): Refused | { ok: true; identity: Identity; token: string };

  /** Who has `token`, or `null`: unknown, revoked and expired are not told apart. */
  authenticate(token: string): Identity | null;
  /**
   * A session of a browser, for the person who gave `identity`'s credential. It ends with it, and
   * sooner for a token someone typed: the browser is not all that has it.
   */
  openSession(identity: Identity): { secret: string; expiresAt: number };
  resumeSession(secret: string): Identity | null;
  /** The credential of a browser that was invited ends too: nothing else has it. */
  endSession(identity: Identity): void;
  /**
   * What `identity` may do in the project now, or `null`: its credential, its session and its grant
   * are all looked at again.
   */
  roleOf(identity: Identity, projectId: string): Role | null;
  /**
   * Every project `identity` may reach now, by name, and what it may do there. `null`: its credential or
   * its session ended, which one with no project is told apart from.
   */
  reachOf(identity: Identity): { id: string; name: string; role: Role }[] | null;

  /** The path in its project's folder of the design of that ID. */
  documentPath(projectId: string, documentId: string): string | undefined;
  /** The ID of the design at `path`, relative to the folder: a new one, never seen before, if none. */
  documentId(projectId: string, path: string): string;
  /** The same, or `undefined` when it has none. */
  knownDocument(projectId: string, path: string): string | undefined;
  /** The paths of the project that have an ID. */
  documents(projectId: string): string[];
  /** Gives an ID to those of `paths` with none, and forgets those not `kept`. Nothing else changes. */
  catalogue(
    projectId: string,
    paths: readonly string[],
    kept: (path: string) => boolean,
  ): { added: number; removed: number };
  close(): void;
};

/** `write` can do all that `read` can. */
export type Role = "read" | "write";
/** `agent`: calls the MCP. `person`: opens views in a browser. Neither credential does the other's. */
export type PrincipalKind = "agent" | "person";
export type Project = { id: string; name: string; folder: string };
/** Someone with an access. Two may have the same name: `id` is who they are. */
export type Principal = { id: string; kind: PrincipalKind; name: string };
export type Grant = { principalId: string; projectId: string; role: Role };
export type Credential = {
  id: string;
  principalId: string;
  createdAt: number;
  expiresAt: number;
  revokedAt: number | null;
  /** What used an invitation to get it; `null` for a token the owner gave. */
  device: Device | null;
  /** The ID of that invitation. */
  invitationId: string | null;
};
export type Device = "browser" | "app";
/** One that may still be used. */
export type Invitation = {
  id: string;
  principalId: string;
  /** `null`: the project is gone. */
  projectId: string | null;
  expiresAt: number;
};
export type Invited = {
  principal: Principal;
  project: Project;
  role: Role;
  /** When the code ends. */
  expiresAt: number;
};
export type Refused = { ok: false; reason: InvitationRefusal };
/** Who a request is from, by what it proved. */
export type Identity = {
  principal: Principal;
  credentialId: string;
  /** The hash of the session's secret, for one that came with a session. */
  session: string | null;
  /** When the session ends, or the credential. */
  expiresAt: number;
};

const DAY_MS = 24 * 60 * 60_000;
export const DEFAULT_CREDENTIAL_DAYS = 90;
export const MAX_CREDENTIAL_DAYS = 366;
/** The longest a browser stays signed in: under what is left of its credential. */
export const SESSION_MS = 7 * DAY_MS;
/** How long a code works, unless its owner says otherwise. */
export const INVITATION_MS = 5 * 60_000;
export const MAX_INVITATION_MS = 7 * DAY_MS;
/** How long the client that used a code may ask again for what it got. */
export const RETRY_MS = 10 * 60_000;
/** How long a code no one used is still said to have expired, or to be revoked. */
const FORGET_MS = 30 * DAY_MS;

export const ACCESS_FILE = "access.sqlite";
/** The version of the tables below, as the file says it. */
const TABLES_VERSION = 1;
const TABLES = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    folder TEXT NOT NULL UNIQUE
  ) STRICT;
  CREATE TABLE documents (
    id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    path TEXT NOT NULL,
    UNIQUE (project_id, path)
  ) STRICT;
  CREATE TABLE principals (
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('agent', 'person')),
    name TEXT NOT NULL
  ) STRICT;
  CREATE TABLE grants (
    principal_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
    project_id TEXT NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('read', 'write')),
    PRIMARY KEY (principal_id, project_id)
  ) STRICT;
  CREATE TABLE credentials (
    id TEXT PRIMARY KEY,
    principal_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
    hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER
  ) STRICT;
  CREATE TABLE sessions (
    hash TEXT PRIMARY KEY,
    credential_id TEXT NOT NULL REFERENCES credentials (id) ON DELETE CASCADE,
    expires_at INTEGER NOT NULL
  ) STRICT;
  PRAGMA user_version = ${TABLES_VERSION};
`;
/**
 * Added to a file of any age, whose version stays: an older agentdesign opens it as before, as when an
 * update that does not start goes back, and what a device was given is a credential like another there.
 */
const INVITATIONS = `
  CREATE TABLE IF NOT EXISTS invitations (
    id TEXT PRIMARY KEY,
    hash TEXT NOT NULL UNIQUE,
    principal_id TEXT NOT NULL REFERENCES principals (id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects (id) ON DELETE SET NULL,
    days INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    used_at INTEGER,
    attempt_hash TEXT,
    device TEXT CHECK (device IN ('browser', 'app')),
    credential_id TEXT UNIQUE REFERENCES credentials (id) ON DELETE CASCADE
  ) STRICT;
`;

/** The hash is of the whole token, prefix included: an agent's never passes for a person's. */
const TOKEN = /^od_(agent|person)_[\w-]{43}$/;
const SECRET = /^[\w-]{43}$/;

/** A random public name, as good as never given twice. */
const newId = () => randomBytes(8).toString("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");
/** 60 bits, guessed one request at a time while it lasts. Each letter is 5 bits of its byte. */
const newCode = () =>
  Array.from(randomBytes(CODE_LENGTH), (byte) => CODE_LETTERS[byte % CODE_LETTERS.length]).join("");
/** The same for the same attempt, so that it need not be kept to be given again. */
const deviceToken = (invitationId: string, attempt: string) =>
  `od_person_${createHash("sha256").update(`${invitationId}:${attempt}`).digest("base64url")}`;

export type OpenAccessStoreOptions = {
  /** Makes the file when there is none. A server never does: it would let no one in, silently. */
  create?: boolean;
  /** Tests only. Defaults to `Date.now`. */
  clock?: () => number;
};

/** Opens the store of the data folder `folder`. Throws an error whose message says what to do. */
export function openAccessStore(folder: string, options: OpenAccessStoreOptions = {}): AccessStore {
  const { create = false, clock = Date.now } = options;
  const file = join(folder, ACCESS_FILE);
  if (create) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    // Before SQLite makes it: what it adds beside takes the mode of this one.
    fs.closeSync(fs.openSync(file, "a", 0o600));
  } else if (!fs.existsSync(file)) {
    throw new Error(
      `${folder} has no ${ACCESS_FILE}: add a project first (\`agentdesign access\`).`,
    );
  }
  const db = new DatabaseSync(file);
  try {
    // The command and the server are two processes on the same file.
    db.exec(
      "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; " +
        "PRAGMA secure_delete = ON;",
    );
    prepareTables(db, file);
  } catch (error) {
    db.close();
    throw error;
  }

  const all = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).all(...values);
  const one = (sql: string, ...values: SQLInputValue[]) => db.prepare(sql).get(...values);
  const run = (sql: string, ...values: SQLInputValue[]) =>
    Number(db.prepare(sql).run(...values).changes);
  /** Runs `body` as one change, which no other process sees half made. */
  function atomically<T>(body: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  /** Asked at each message: prepared once. */
  const roleQuery = db.prepare(`
    SELECT grants.role AS role
    FROM credentials
    JOIN grants ON grants.principal_id = credentials.principal_id AND grants.project_id = :project
    LEFT JOIN sessions ON sessions.hash = :session AND sessions.credential_id = credentials.id
    WHERE credentials.id = :credential AND credentials.revoked_at IS NULL
      AND credentials.expires_at > :now
      AND (:session IS NULL OR sessions.expires_at > :now)
  `);

  /** One row with no project for a credential that holds and was given none. */
  const reachQuery = db.prepare(`
    SELECT projects.id AS id, projects.name AS name, grants.role AS role
    FROM credentials
    LEFT JOIN sessions ON sessions.hash = :session AND sessions.credential_id = credentials.id
    LEFT JOIN grants ON grants.principal_id = credentials.principal_id
    LEFT JOIN projects ON projects.id = grants.project_id
    WHERE credentials.id = :credential AND credentials.revoked_at IS NULL
      AND credentials.expires_at > :now
      AND (:session IS NULL OR sessions.expires_at > :now)
    ORDER BY projects.name, projects.id
  `);

  const VALID = "credentials.revoked_at IS NULL AND credentials.expires_at > ?";
  const WHO =
    "principals.id AS id, principals.kind AS kind, principals.name AS name, " +
    "credentials.id AS credential";

  const documentIdAt = (projectId: string, path: string) =>
    one("SELECT id FROM documents WHERE project_id = ? AND path = ?", projectId, path)?.id as
      | string
      | undefined;
  function documentId(projectId: string, path: string): string {
    const known = documentIdAt(projectId, path);
    if (known !== undefined) return known;
    // Another process may give it one meanwhile: that one stands.
    run(
      "INSERT OR IGNORE INTO documents (id, project_id, path) VALUES (?, ?, ?)",
      newId(),
      projectId,
      path,
    );
    return documentIdAt(projectId, path) as string;
  }

  function addCredential(principalId: string, token: string, days: number) {
    const now = clock();
    const added = { id: newId(), expiresAt: now + days * DAY_MS };
    run(
      "INSERT INTO credentials (id, principal_id, hash, created_at, expires_at) " +
        "VALUES (?, ?, ?, ?, ?)",
      added.id,
      principalId,
      hashOf(token),
      now,
      added.expiresAt,
    );
    return added;
  }

  /** What an invitation is for now, or that it is for nothing any more. */
  function invitedBy(row: Row): Refused | { ok: true; invited: Invited } {
    const given = one(
      "SELECT principals.kind AS kind, principals.name AS name, projects.name AS project, " +
        "projects.folder AS folder, grants.role AS role " +
        "FROM grants JOIN principals ON principals.id = principal_id " +
        "JOIN projects ON projects.id = project_id WHERE principal_id = ? AND project_id = ?",
      row.principal_id as string,
      row.project_id as string | null,
    );
    if (given === undefined) return refuse("no-access");
    return {
      ok: true,
      invited: {
        principal: toPrincipal({ ...given, id: row.principal_id }),
        project: toProject({ id: row.project_id, name: given.project, folder: given.folder }),
        role: given.role as Role,
        expiresAt: row.expires_at as number,
      },
    };
  }

  /** The invitation of `code`, or why it can no longer be used. */
  function open(code: string): Refused | { ok: true; row: Row } {
    const row = one("SELECT * FROM invitations WHERE hash = ?", hashOf(code));
    if (row === undefined) return refuse("unknown");
    if (row.used_at !== null) return refuse("used");
    if (row.revoked_at !== null) return refuse("revoked");
    return (row.expires_at as number) <= clock() ? refuse("expired") : { ok: true, row };
  }

  /** What `code` gave to this same `attempt`, a moment ago. A page's is given to no program. */
  function givenBefore(code: string, attempt: string, device: Device) {
    const row = one(
      "SELECT * FROM invitations WHERE hash = ? AND attempt_hash = ? AND device = ? AND used_at > ?",
      hashOf(code),
      hashOf(attempt),
      device,
      clock() - RETRY_MS,
    );
    if (row === undefined) return undefined;
    const token = deviceToken(row.id as string, attempt);
    const identity = authenticate(token);
    if (identity === null) return refuse("revoked");
    const now = invitedBy(row);
    return now.ok ? { ok: true as const, identity, token } : now;
  }

  function authenticate(token: string): Identity | null {
    if (!TOKEN.test(token)) return null;
    const row = one(
      `SELECT ${WHO}, credentials.expires_at AS expires ` +
        "FROM credentials JOIN principals ON principals.id = principal_id " +
        `WHERE hash = ? AND ${VALID}`,
      hashOf(token),
      clock(),
    );
    return row === undefined ? null : toIdentity(row, null);
  }

  const isBrowser = (credentialId: string) =>
    one("SELECT device FROM invitations WHERE credential_id = ?", credentialId)?.device ===
    "browser";
  const revokeCredential = (id: string | null) =>
    run("UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", clock(), id) >
    0;

  return {
    projects: () => all("SELECT id, name, folder FROM projects ORDER BY name, id").map(toProject),
    project(id) {
      const row = one("SELECT id, name, folder FROM projects WHERE id = ?", id);
      return row === undefined ? undefined : toProject(row);
    },
    addProject(name, given) {
      const project = { id: newId(), name, folder: given };
      run("INSERT INTO projects (id, name, folder) VALUES (?, ?, ?)", project.id, name, given);
      return project;
    },
    removeProject: (id) => run("DELETE FROM projects WHERE id = ?", id) > 0,

    principals: () =>
      all("SELECT id, kind, name FROM principals ORDER BY name, id").map(toPrincipal),
    addPrincipal(kind, name) {
      const principal = { id: newId(), kind, name };
      run("INSERT INTO principals (id, kind, name) VALUES (?, ?, ?)", principal.id, kind, name);
      return principal;
    },
    removePrincipal: (id) => run("DELETE FROM principals WHERE id = ?", id) > 0,

    grants: () =>
      all("SELECT principal_id, project_id, role FROM grants").map((row) => ({
        principalId: row.principal_id as string,
        projectId: row.project_id as string,
        role: row.role as Role,
      })),
    grant(principalId, projectId, role) {
      run("DELETE FROM grants WHERE principal_id = ? AND project_id = ?", principalId, projectId);
      if (role === null) return;
      run(
        "INSERT INTO grants (principal_id, project_id, role) VALUES (?, ?, ?)",
        principalId,
        projectId,
        role,
      );
    },

    credentials: () =>
      all(
        "SELECT credentials.id AS id, credentials.principal_id AS principal_id, created_at, " +
          "credentials.expires_at AS expires_at, credentials.revoked_at AS revoked_at, " +
          "device, invitations.id AS invitation_id " +
          "FROM credentials LEFT JOIN invitations ON credential_id = credentials.id " +
          "ORDER BY created_at, credentials.id",
      ).map((row) => ({
        id: row.id as string,
        principalId: row.principal_id as string,
        createdAt: row.created_at as number,
        expiresAt: row.expires_at as number,
        revokedAt: row.revoked_at as number | null,
        device: row.device as Device | null,
        invitationId: row.invitation_id as string | null,
      })),
    issue(principalId, days) {
      const kind = one("SELECT kind FROM principals WHERE id = ?", principalId)?.kind;
      if (kind === undefined) throw new Error("No such agent or person.");
      const token = `od_${kind as PrincipalKind}_${newSecret()}`;
      return { token, ...addCredential(principalId, token, days) };
    },
    revoke: (id) =>
      revokeCredential(id) ||
      run(
        "UPDATE invitations SET revoked_at = ? " +
          "WHERE id = ? AND revoked_at IS NULL AND used_at IS NULL AND expires_at > ?",
        clock(),
        id,
        clock(),
      ) > 0 ||
      // Last: it may be used while this runs.
      revokeCredential(
        (one("SELECT credential_id FROM invitations WHERE id = ?", id)?.credential_id ?? null) as
          | string
          | null,
      ),

    invitations: () =>
      all(
        "SELECT id, principal_id, project_id, expires_at FROM invitations " +
          "WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY expires_at, id",
        clock(),
      ).map((row) => ({
        id: row.id as string,
        principalId: row.principal_id as string,
        projectId: row.project_id as string | null,
        expiresAt: row.expires_at as number,
      })),
    invite(principalId, projectId, { lifeMs, days }) {
      const now = clock();
      const row = { principal_id: principalId, project_id: projectId, expires_at: now + lifeMs };
      const given = invitedBy(row);
      if (!given.ok) throw new Error("They have no access to that project.");
      if (given.invited.principal.kind !== "person") {
        throw new Error("An agent is given a token: only a person signs in with a code.");
      }
      run("DELETE FROM invitations WHERE used_at IS NULL AND expires_at <= ?", now - FORGET_MS);
      const invitation = { id: newId(), code: newCode(), expiresAt: now + lifeMs };
      run(
        "INSERT INTO invitations (id, hash, principal_id, project_id, days, expires_at) " +
          "VALUES (?, ?, ?, ?, ?, ?)",
        invitation.id,
        hashOf(invitation.code),
        principalId,
        projectId,
        days,
        invitation.expiresAt,
      );
      return invitation;
    },
    invitation(code) {
      const found = open(code);
      return found.ok ? invitedBy(found.row) : found;
    },
    accept: (code, attempt, device) =>
      atomically(() => {
        const before = attempt === null ? undefined : givenBefore(code, attempt, device);
        if (before !== undefined) return before;
        const found = open(code);
        if (!found.ok) return found;
        const { row } = found;
        const now = invitedBy(row);
        if (!now.ok) return now;
        const { principal } = now.invited;
        const token = deviceToken(row.id as string, attempt ?? newSecret());
        const { id, expiresAt } = addCredential(principal.id, token, row.days as number);
        run(
          "UPDATE invitations SET used_at = ?, attempt_hash = ?, device = ?, credential_id = ? " +
            "WHERE id = ?",
          clock(),
          attempt === null ? null : hashOf(attempt),
          device,
          id,
          row.id as string,
        );
        const identity: Identity = { principal, credentialId: id, session: null, expiresAt };
        return { ok: true, identity, token };
      }),

    authenticate,
    openSession(identity) {
      const now = clock();
      run("DELETE FROM sessions WHERE expires_at <= ?", now);
      const secret = newSecret();
      const until = one("SELECT expires_at FROM credentials WHERE id = ?", identity.credentialId);
      const most = isBrowser(identity.credentialId) ? Infinity : now + SESSION_MS;
      const expiresAt = Math.min(most, Number(until?.expires_at ?? 0));
      run(
        "INSERT INTO sessions (hash, credential_id, expires_at) VALUES (?, ?, ?)",
        hashOf(secret),
        identity.credentialId,
        expiresAt,
      );
      return { secret, expiresAt };
    },
    resumeSession(secret) {
      if (!SECRET.test(secret)) return null;
      const hash = hashOf(secret);
      const now = clock();
      const row = one(
        `SELECT ${WHO}, sessions.expires_at AS expires ` +
          "FROM sessions JOIN credentials ON credentials.id = credential_id " +
          "JOIN principals ON principals.id = principal_id " +
          `WHERE sessions.hash = ? AND sessions.expires_at > ? AND ${VALID}`,
        hash,
        now,
        now,
      );
      return row === undefined ? null : toIdentity(row, hash);
    },
    endSession(identity) {
      if (identity.session === null) return;
      run("DELETE FROM sessions WHERE hash = ?", identity.session);
      if (isBrowser(identity.credentialId)) revokeCredential(identity.credentialId);
    },
    roleOf({ credentialId, session }, projectId) {
      const row = roleQuery.get({
        project: projectId,
        credential: credentialId,
        session,
        now: clock(),
      });
      return row === undefined ? null : (row.role as Role);
    },
    reachOf({ credentialId, session }) {
      const rows = reachQuery.all({ credential: credentialId, session, now: clock() });
      if (rows.length === 0) return null;
      return rows
        .filter(({ id }) => id !== null)
        .map(({ id, name, role }) => ({
          id: id as string,
          name: name as string,
          role: role as Role,
        }));
    },

    documentPath: (projectId, id) =>
      one("SELECT path FROM documents WHERE project_id = ? AND id = ?", projectId, id)?.path as
        | string
        | undefined,
    documentId,
    knownDocument: documentIdAt,
    documents: (projectId) =>
      all("SELECT path FROM documents WHERE project_id = ?", projectId).map(
        ({ path }) => path as string,
      ),
    catalogue(projectId, paths, kept) {
      const before = all("SELECT id, path FROM documents WHERE project_id = ?", projectId);
      const known = new Set(before.map(({ path }) => path as string));
      const added = paths.filter((path) => !known.has(path));
      for (const path of added) documentId(projectId, path);
      const gone = before.filter(({ path }) => !kept(path as string));
      for (const { id } of gone) run("DELETE FROM documents WHERE id = ?", id as string);
      return { added: added.length, removed: gone.length };
    },
    close: () => db.close(),
  };
}

/**
 * What the store of the data folder `folder` says to one that may not be of its version: whether a newer
 * agentdesign made its tables, or else where the projects are. `undefined` when there is none. It asks and
 * changes nothing, where `openAccessStore` adds the tables that lack. The connection is not `readOnly`: SQLite
 * may then refuse a file in WAL mode that no one has open. Throws when it cannot be looked at.
 */
export function lookAtAccess(
  folder: string,
): { file: string; newer: boolean; folders: string[] } | undefined {
  const file = join(folder, ACCESS_FILE);
  // Not `existsSync`, for which a file in a folder that cannot be read is not there.
  if (fs.statSync(file, { throwIfNoEntry: false }) === undefined) return undefined;
  // SQLite says less of why, and may go through what this process has open already.
  fs.accessSync(file, fs.constants.R_OK);
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
    // At 0 its tables are not made yet. Those of a newer one may be others.
    const known = version > 0 && version <= TABLES_VERSION;
    const rows = known ? db.prepare("SELECT folder FROM projects").all() : [];
    return {
      file,
      newer: version > TABLES_VERSION,
      folders: rows.map((row) => row.folder as string),
    };
  } finally {
    db.close();
  }
}

/** Makes the tables of a new file, all or none, and refuses the file of a newer version. */
function prepareTables(db: DatabaseSync, file: string): void {
  const version = () => db.prepare("PRAGMA user_version").get()?.user_version;
  if (version() === 0) {
    // Held from here: two commands may make it at once.
    db.exec("BEGIN IMMEDIATE");
    try {
      if (version() === 0) db.exec(TABLES);
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  if (version() !== TABLES_VERSION) {
    throw new Error(`${file} is of another version of agentdesign: update it.`);
  }
  // Looked for first: what only reads does not wait for one that writes.
  const has = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'invitations'").get();
  if (has === undefined) db.exec(INVITATIONS);
}

const refuse = (reason: InvitationRefusal): Refused => ({ ok: false, reason });

type Row = Record<string, unknown>;

const toProject = ({ id, name, folder }: Row): Project => ({
  id: id as string,
  name: name as string,
  folder: folder as string,
});
const toPrincipal = ({ id, kind, name }: Row): Principal => ({
  id: id as string,
  kind: kind as PrincipalKind,
  name: name as string,
});
const toIdentity = (row: Row, session: string | null): Identity => ({
  principal: toPrincipal(row),
  credentialId: row.credential as string,
  session,
  expiresAt: row.expires as number,
});

/**
 * The author an agent's writes, claims, checkpoints and transactions are under. Never what its
 * client calls itself, and never another's: a name cannot hold `#` (`checkPrincipalName`).
 */
export const authorOf = ({ id, name }: Principal) => `${name}#${id.slice(0, 12)}`;

const NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,59}$/u;

/** Why no one can have that name, or `undefined`. */
export function checkPrincipalName(name: string): string | undefined {
  if (NAME.test(name) && name === name.trim()) return undefined;
  return "A name is 1 to 60 letters, digits, spaces, dots, dashes or underscores, the first a letter or a digit.";
}
