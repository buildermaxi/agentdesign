// TypeScript's own parser and checker on sources given as text, for the checks of `lint`. Its API is
// marked unstable: the lockfile pins the version, and the tests of those checks say if an update breaks it.

import type { SourceFile } from "typescript/unstable/ast";
import { API, type Project } from "typescript/unstable/async";
import { createVirtualFileSystem } from "typescript/unstable/fs";

/** What `use` gives on the project made of `sources` (by file name), each parsed when asked for. */
export async function withSources<T>(
  sources: Readonly<Record<string, string>>,
  compilerOptions: Readonly<Record<string, unknown>>,
  use: (parse: (name: string) => Promise<SourceFile>, project: Project) => Promise<T>,
): Promise<T> {
  const names = Object.keys(sources);
  const config = {
    files: names.map((name) => `/${name}`),
    compilerOptions: { noLib: true, types: [], ...compilerOptions },
  };
  const files = Object.fromEntries(names.map((name) => [`/${name}`, sources[name]!]));
  const fs = createVirtualFileSystem({ ...files, "/tsconfig.json": JSON.stringify(config) });
  const api = new API({ cwd: "/", fs });
  try {
    const snapshot = await api.updateSnapshot({ openProjects: ["/tsconfig.json"] });
    const project = snapshot.getProject("/tsconfig.json");
    if (project === undefined) throw new Error("TypeScript opened no project.");
    const parse = async (name: string) => {
      const source = await project.program.getSourceFile(`/${name}`);
      if (source === undefined) throw new Error(`${name} could not be parsed.`);
      return source;
    };
    return await use(parse, project);
  } finally {
    await api.close();
  }
}
