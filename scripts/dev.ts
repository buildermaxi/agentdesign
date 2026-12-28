// `bun run dev [-- path/to/file.opendesign]`: builds the app, then launches it.

import { resolve } from "node:path";
import { build } from "./build.ts";
import { runElectron } from "./electron.ts";

const args = process.argv.slice(2).filter((arg) => arg !== "--");
// `bun run` starts scripts at the repository root: a relative path is the caller's.
const cwd = process.env.INIT_CWD ?? process.cwd();
const files = args.map((arg) => (arg.startsWith("-") ? arg : resolve(cwd, arg)));

if (!(await build({ smoke: false }))) process.exit(1);
process.exit(await runElectron("main.mjs", files));
