// `bun run latency`: editing from a page whose host is far (#267), in real Chromium. Builds its page and drives it
// with real input, the host 0 then 150 ms of round trip away (`packages/desktop/tests/latency`).
// Prints what was measured, writes the whole trace to `latency-report.json`, and fails when an edit
// waited for the network or when the two sides differ. By hand, as `perf`: its times are the
// machine's. The rules are tested in `check` (`packages/ui/tests/latency.test.ts`).

import { join } from "node:path";
import { build } from "./build.ts";
import { runElectron } from "./electron.ts";

if (!(await build({ smoke: false, latency: true }))) process.exit(1);
const report = join(import.meta.dir, "../latency-report.json");
process.exit(await runElectron("latency.mjs", [`--out=${report}`], "1920x1080x24"));
