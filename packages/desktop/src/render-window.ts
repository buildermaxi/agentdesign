import type { CaptureFailure, Renderer } from "@opendesign/mcp";
import { BrowserWindow, type Session } from "electron";
import { ASSET_SCHEME, assetHandler, notFound } from "./asset-protocol.ts";
import {
  accessibilityOf,
  CAPTURE_START_MARGIN_MS,
  CAPTURE_TIMEOUT_MS,
  captureDensity,
  captureFailure,
  captureNode,
  fontStylesheet,
  measureNodes,
  pageReady,
  type PageSession,
  printNodes,
  RENDER_CONTENT_SECURITY_POLICY,
  RENDER_FONT_PATH,
  RenderError,
  type RenderResources,
  setDensity,
} from "@opendesign/server";
import { FONT_STYLESHEET_PATH } from "@opendesign/core";

/**
 * The hidden render window (#53): a second `BrowserWindow`, never shown, that
 * loads a node's render page (`exportRenderPage`) and captures it through CDP. Its page is served
 * on its own scheme with its own CSP, in a session of its own; it has no preload and no IPC, and
 * JavaScript is off. The main process drives it with constant CDP commands only: it captures nodes
 * (`screenshot`, `export_file`), prints them as a PDF, reads what Chrome computed for them (`get_computed_styles`, `lint`) and reads
 * the page's accessibility tree (`get_accessibility_tree`).
 */

/** The render page is served on this scheme, registered as standard and secure before ready. */
export const RENDER_SCHEME = "render";
export const RENDER_ORIGIN = `${RENDER_SCHEME}://page`;
/** The in-memory session of the render window: no cache or storage shared with the editor. */
export const RENDER_PARTITION = "opendesign-render";

export type RenderWindow = Renderer & {
  /** The window, once a capture created it and until it closes: for the smoke test. */
  readonly window: BrowserWindow | null;
  /** Destroys the window; every later capture fails with `render-failed`. */
  close(): void;
};

export type RenderWindowOptions = {
  /** The render window's session, from `RENDER_PARTITION`. Its handlers are set here. */
  session: Session;
  /** The images and the downloaded fonts its pages may show. */
  resources: RenderResources;
  /** See `CAPTURE_TIMEOUT_MS`. */
  timeoutMs?: number;
};

/**
 * The render window's settings, but its session. Offscreen: a hidden window stops producing frames
 * once its viewport changes, and `Page.captureScreenshot` then never returns; painting runs only
 * during a capture. No preload, so no IPC; no JavaScript, behind a CSP that allows none either.
 */
export const RENDER_WEB_PREFERENCES = {
  offscreen: true,
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  webviewTag: false,
  javascript: false,
  spellcheck: false,
  backgroundThrottling: false,
  webgl: false,
  plugins: false,
  navigateOnDragDrop: false,
} as const satisfies Electron.WebPreferences;

/**
 * Sets up the render window's session and returns the renderer that drives the window. The window
 * is created on the first capture and reused; one that crashed or timed out is replaced on the next.
 */
export function createRenderWindow(options: RenderWindowOptions): RenderWindow {
  const { session, resources, timeoutMs = CAPTURE_TIMEOUT_MS } = options;
  /** The page being captured, the only one served. */
  let page: { path: string; html: string } | null = null;
  let sequence = 0;
  let window: BrowserWindow | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();

  session.setPermissionCheckHandler(() => false);
  session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  session.protocol.handle(ASSET_SCHEME, assetHandler(resources));
  session.protocol.handle(RENDER_SCHEME, async (request) => {
    const url = new URL(request.url);
    if (request.method !== "GET" || `${url.protocol}//${url.host}` !== RENDER_ORIGIN) {
      return notFound();
    }
    if (url.pathname === FONT_STYLESHEET_PATH) {
      return new Response(fontStylesheet(await resources.families()), {
        headers: {
          "content-type": "text/css; charset=utf-8",
          "x-content-type-options": "nosniff",
          "cache-control": "no-store",
        },
      });
    }
    if (url.pathname.startsWith(RENDER_FONT_PATH)) {
      const hash = url.pathname.slice(RENDER_FONT_PATH.length);
      const face = (await resources.families())
        .flatMap(({ faces }) => faces)
        .find((each) => each.hash === hash);
      const body = face === undefined ? null : await resources.font(hash);
      if (face === undefined || body === null) return notFound();
      return new Response(new Uint8Array(body), {
        headers: { "content-type": face.type, "x-content-type-options": "nosniff" },
      });
    }
    if (page === null || url.pathname !== page.path) return notFound();
    return new Response(page.html, {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "content-security-policy": RENDER_CONTENT_SECURITY_POLICY,
        "x-content-type-options": "nosniff",
      },
    });
  });

  /** Destroys the window, if any: forgotten first, so the events of its end find nothing to do. */
  function discard(): void {
    const doomed = window;
    window = null;
    if (doomed !== null && !doomed.isDestroyed()) doomed.destroy();
  }

  function open(): BrowserWindow {
    if (window !== null && !window.isDestroyed() && !window.webContents.isCrashed()) return window;
    discard();
    const created = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: 1280,
      height: 800,
      webPreferences: { ...RENDER_WEB_PREFERENCES, session },
    });
    try {
      const contents = created.webContents;
      contents.stopPainting();
      contents.on("will-navigate", (event) => event.preventDefault());
      contents.on("will-frame-navigate", (event) => event.preventDefault());
      contents.on("will-attach-webview", (event) => event.preventDefault());
      contents.setWindowOpenHandler(() => ({ action: "deny" }));
      contents.on("render-process-gone", () => {
        if (window === created) discard();
      });
      contents.debugger.attach("1.3");
      contents.debugger.on("detach", () => {
        if (window === created) discard();
      });
    } catch (error) {
      // Never left behind: a hidden window nobody holds would keep the app running.
      created.destroy();
      throw error;
    }
    window = created;
    return created;
  }

  /**
   * Loads `html` as the window's page at `density`, waits until it is ready (fonts, images), runs
   * `use` on it, then lets the page go.
   */
  async function onPage<T>(
    html: string,
    density: number,
    use: (target: PageSession) => Promise<T>,
  ): Promise<T> {
    const current = open();
    const contents = current.webContents;
    const cdp = contents.debugger;
    const path = `/${++sequence}.html`;
    page = { path, html };
    contents.startPainting();
    const target: PageSession = {
      send: async (method, params) => (await cdp.sendCommand(method, params)) as unknown,
      alive: () => !contents.isDestroyed() && !contents.isCrashed() && cdp.isAttached(),
      pdf: async () =>
        new Uint8Array(
          await contents.printToPDF({
            printBackground: true,
            preferCSSPageSize: true,
            generateTaggedPDF: true,
            margins: { top: 0, bottom: 0, left: 0, right: 0 },
          }),
        ),
    };
    try {
      // A new window never answers the command until it has loaded something.
      if (contents.getURL() === "") await current.loadURL("about:blank");
      // Never the density the capture before left: it moves a text by a pixel, and what is measured with it.
      await setDensity(target, density);
      try {
        await current.loadURL(`${RENDER_ORIGIN}${path}`);
      } catch (error) {
        throw new RenderError(
          captureFailure("render-failed", `The render page did not load: ${describe(error)}`),
        );
      }
      await pageReady(target);
      return await use(target);
    } finally {
      // A capture that timed out may end after the next one started: it leaves that one's page.
      if (page?.path === path) page = null;
      if (!contents.isDestroyed()) contents.stopPainting();
    }
  }

  /** The job that runs now, so that its timeout replaces the window it uses. */
  let running: object | null = null;

  /**
   * Queues a job: a capture or a measurement. Its time counts from this call: one that waits too
   * long behind others ends with `timeout` without running, and the queue moves on when a job times
   * out, even if its window has not let go yet.
   */
  function schedule<T extends { ok: boolean }>(
    work: () => Promise<T | CaptureFailure>,
  ): Promise<T | CaptureFailure> {
    if (closed)
      return Promise.resolve(captureFailure("render-failed", "The render window is closed."));
    const job = {};
    // Counted from the call: the wait in the queue is part of the capture's time. A flag set by
    // the timer would not do: the capture ahead ending with its own timeout lets this one start
    // before this one's timer runs.
    const deadline = performance.now() + timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<CaptureFailure>((resolve) => {
      timer = setTimeout(() => {
        // The window may be stuck: the next job gets a new one.
        if (running === job) discard();
        resolve(captureFailure("timeout", `The render did not end within ${timeoutMs / 1000} s.`));
      }, timeoutMs);
    });
    const attempt = queue.then(async (): Promise<T | CaptureFailure> => {
      if (deadline - performance.now() < CAPTURE_START_MARGIN_MS)
        return captureFailure("timeout", "The render timed out while waiting its turn.");
      if (closed) return captureFailure("render-failed", "The render window is closed.");
      running = job;
      try {
        return await work();
      } catch (error) {
        return error instanceof RenderError
          ? error.result
          : captureFailure("render-failed", `The render window failed: ${describe(error)}`);
      } finally {
        if (running === job) running = null;
      }
    });
    const result = Promise.race([attempt, timedOut]).finally(() => clearTimeout(timer));
    queue = result;
    return result;
  }

  return {
    get window() {
      return window !== null && !window.isDestroyed() ? window : null;
    },
    capture: (request) =>
      schedule(() =>
        onPage(request.html, captureDensity(request), (target) => captureNode(target, request)),
      ),
    measure: (request) =>
      schedule(() => onPage(request.html, 1, (target) => measureNodes(target, request))),
    accessibility: (request) =>
      schedule(() => onPage(request.html, 1, (target) => accessibilityOf(target, request))),
    print: (request) =>
      schedule(() => onPage(request.html, 1, (target) => printNodes(target, request))),
    close() {
      closed = true;
      page = null;
      discard();
    },
  };
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
