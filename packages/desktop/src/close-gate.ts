/** What `close` and `before-quit` hand their listener: the event can be cancelled. */
export type CancellableEvent = { preventDefault(): void };

/**
 * The listener for the window's `close` and the app's `before-quit`. The first close is cancelled
 * while `prepare` runs (pending writes flushed, MCP server stopped); once it resolves `true`, the
 * close goes on through `then` and later closes pass. Closes asked for while it runs are cancelled
 * too, and only one of them goes on. When it resolves `false`, the close stays cancelled and the
 * next one prepares again.
 */
export function createCloseGate(
  prepare: () => Promise<boolean>,
): (event: CancellableEvent, then: () => void) => void {
  let prepared = false;
  return (event, then) => {
    if (prepared) return;
    event.preventDefault();
    void prepare().then((ok) => {
      // Closes asked for while preparing share its outcome: only the first goes on.
      if (!ok || prepared) return;
      prepared = true;
      then();
    });
  };
}
