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
  revoke(credentialId: string): boolean;

  /** Who has `token`, or `null`: unknown, revoked and expired are not told apart. */
  authenticate(token: string): Identity | null;
  /** A session of a browser, for the person who gave `identity`'s credential. It ends with it. */
  openSession(identity: Identity): { secret: string; expiresAt: number };
  resumeSession(secret: string): Identity | null;
  endSession(identity: Identity): void;
  /**
   * What `identity` may do in the project now, or `null`: its credential, its session and its grant
   * are all looked at again.
   */
  roleOf(identity: Identity, projectId: string): Role | null;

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
};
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

const ACCESS_FILE = "access.sqlite";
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

/** The hash is of the whole token, prefix included: an agent's never passes for a person's. */
const TOKEN = /^od_(agent|person)_[\w-]{43}$/;
const SECRET = /^[\w-]{43}$/;

/** A random public name, as good as never given twice. */
const newId = () => randomBytes(8).toString("hex");
const newSecret = () => randomBytes(32).toString("base64url");
const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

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
        "SELECT id, principal_id, created_at, expires_at, revoked_at FROM credentials " +
          "ORDER BY created_at, id",
      ).map((row) => ({
        id: row.id as string,
        principalId: row.principal_id as string,
        createdAt: row.created_at as number,
        expiresAt: row.expires_at as number,
        revokedAt: row.revoked_at as number | null,
      })),
    issue(principalId, days) {
      const kind = one("SELECT kind FROM principals WHERE id = ?", principalId)?.kind;
      if (kind === undefined) throw new Error("No such agent or person.");
      const token = `od_${kind as PrincipalKind}_${newSecret()}`;
      const now = clock();
      const issued = { id: newId(), token, expiresAt: now + days * DAY_MS };
      run(
        "INSERT INTO credentials (id, principal_id, hash, created_at, expires_at) " +
          "VALUES (?, ?, ?, ?, ?)",
        issued.id,
        principalId,
        hashOf(token),
        now,
        issued.expiresAt,
      );
      return issued;
    },
    revoke: (id) =>
      run(
        "UPDATE credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
        clock(),
        id,
      ) > 0,

    authenticate(token) {
      if (!TOKEN.test(token)) return null;
      const row = one(
        `SELECT ${WHO}, credentials.expires_at AS expires ` +
          "FROM credentials JOIN principals ON principals.id = principal_id " +
          `WHERE hash = ? AND ${VALID}`,
        hashOf(token),
        clock(),
      );
      return row === undefined ? null : toIdentity(row, null);
    },
    openSession(identity) {
      const now = clock();
      run("DELETE FROM sessions WHERE expires_at <= ?", now);
      const secret = newSecret();
      const until = one("SELECT expires_at FROM credentials WHERE id = ?", identity.credentialId);
      const expiresAt = Math.min(now + SESSION_MS, Number(until?.expires_at ?? 0));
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
      if (identity.session !== null) run("DELETE FROM sessions WHERE hash = ?", identity.session);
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
}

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
