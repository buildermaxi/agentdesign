// How a test entry of Electron ends (`parity`, `smoke`, `perf`, `latency`, `dev:fixture`): every one goes through
// `runEntry`, so that none can say 0 for a result nobody had (#73).

/** What an entry needs of Electron's `app`. */
type EntryApp = {
  on(event: "window-all-closed", listener: () => void): unknown;
  on(event: "quit", listener: () => void): unknown;
  exit(code: number): void;
};

/**
 * Runs `run`, then exits: with 0 only when it resolves to `true`. Electron quits by itself, with 0,
 * once the last window is closed and nothing listens to that: a run that closes its windows before it
 * answers would never be heard. An app that quits for another reason while `run` is not over is a failure.
 * `run` starts at once: what must be done before the app is ready may be.
 */
export async function runEntry(app: EntryApp, run: () => Promise<boolean>): Promise<void> {
  let ended = false;
  app.on("window-all-closed", () => {});
  app.on("quit", () => {
    if (ended) return;
    console.error("The app quit before the run ended.");
    process.exit(1);
  });
  let passed = false;
  try {
    passed = await run();
  } catch (error) {
    console.error(error);
  }
  ended = true;
  app.exit(passed ? 0 : 1);
}
