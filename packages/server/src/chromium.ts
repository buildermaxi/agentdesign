import { assetHash, FONT_STYLESHEET_PATH } from "@opendesign/core";
import {
  type CaptureFailure,
  type Renderer,
  type RenderPage,
  VISUAL_CHECKS,
} from "@opendesign/mcp";
import {
  type Browser,
  type BrowserContext,
  type CDPSession,
  chromium,
  type Route,
} from "playwright-core";
import { errorMessage } from "./atomic-write.ts";
import {
  CAPTURE_START_MARGIN_MS,
  CAPTURE_TIMEOUT_MS,
  captureFailure,
  RENDER_CONTENT_SECURITY_POLICY,
} from "./capture.ts";
import { type CachedFamily, fontStylesheet, RENDER_FONT_PATH } from "./font-cache.ts";
import { NO_RESOURCES, type RenderResources } from "./library.ts";
import {
  accessibilityOf,
  captureDensity,
  captureNode,
  measureNodes,
  pageReady,
  type PageSession,
  printNodes,
  RenderError,
} from "./page.ts";

/**
 * What makes the browser start, for the `why` it does not: installed, one command does all of it. In a
 * clone, one installs the browser, and `docs/self-hosting.md` has what the system must give.
 */
function repairOf(why: string): string {
  if (process.env.AGENTDESIGN_HOME !== undefined)
    return "`agentdesign setup-browser` on the server";
  return why === NOT_INSTALLED
    ? "`bun run install-browser` in agentdesign's folder"
    : "what `docs/self-hosting.md` says of the browser, in agentdesign's folder";
}
const NOT_INSTALLED = "Chromium is not installed";

/** The origin of the render page: a name that never resolves, answered here and nowhere else. */
const RENDER_ORIGIN = "https://render.invalid";
const PAGE_URL = `${RENDER_ORIGIN}/page.html`;

/** The size of the app's render window, which `vw` and `vh` count from. */
const VIEWPORT = { width: 1280, height: 800 };

/**
 * The most renders that wait their turn behind the one running: the next ones are refused, `busy`.
 * One tool call has two at most.
 */
export const MAX_WAITING_RENDERS = 32;

/** The most bytes one page may load, HTML, images and fonts together: past it, `too-large`. */
export const MAX_RENDER_BYTES = 256 * 1024 * 1024;

/**
 * What Playwright adds to the browser's command line that would lay a page out otherwise than the
 * app does: no scrollbar, which takes 15 px of an `overflow: scroll`, and no hinting, which makes a
 * downloaded font wider. The app hints slightly. `bun run parity` compares the two.
 */
const PLAYWRIGHT_ARGS_LEFT_OUT = ["--hide-scrollbars", "--font-render-hinting=none"];
const RENDER_ARGS = ["--font-render-hinting=slight"];

/** How long a browser may take to start when only that is asked. */
const CHECK_MS = 60_000;

/** How long a browser asked to end may take before it is killed. */
const CLOSE_GRACE_MS = 2_000;

export type ChromiumRenderer = Renderer & {
  /** Ends the browser; every later render fails with `render-failed`. Never rejects. */
  close(): Promise<void>;
};

export type ChromiumOptions = {
  /** The images and downloaded fonts pages may show. Default: none. */
  resources?: RenderResources;
  /** See `CAPTURE_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** See `MAX_WAITING_RENDERS`. */
  maxWaiting?: number;
  /** See `MAX_RENDER_BYTES`. */
  maxBytes?: number;
  /** Ends the browser once nothing was rendered for this long. Default: it stays. */
  idleMs?: number;
  /** Tests only: the browser's file, in place of the one `install-browser` puts there. */
  executablePath?: string;
};

/** A browser running, and its process. */
type Running = { browser: Browser; pid: number | undefined };

/**
 * Renders pages in a headless Chromium of its own, with no window and no Electron. Each render has
 * its own browser context: no cache, no storage, no JavaScript, and no network. What the page asks
 * for is answered here, under the CSP of the app's render window: itself, the font faces, and the
 * images its request names, nothing else. Chromium's sandbox stays on. The browser starts at the
 * first render and is replaced after a crash or a timeout.
 */
export function createChromiumRenderer(options: ChromiumOptions = {}): ChromiumRenderer {
  const {
    resources = NO_RESOURCES,
    timeoutMs = CAPTURE_TIMEOUT_MS,
    maxWaiting = MAX_WAITING_RENDERS,
    maxBytes = MAX_RENDER_BYTES,
    idleMs,
    executablePath,
  } = options;
  let current: Promise<Running> | null = null;
  let closed = false;
  let queue: Promise<unknown> = Promise.resolve();
  /** The render running and those that wait. */
  let pending = 0;
  let idle: ReturnType<typeof setTimeout> | undefined;
  /** The end of the last browser left idle. */
  let rested: Promise<void> = Promise.resolve();

  async function launch(): Promise<Running> {
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: timeoutMs,
      ignoreDefaultArgs: PLAYWRIGHT_ARGS_LEFT_OUT,
      args: RENDER_ARGS,
      // The server stops the browser itself, once the calls running have ended.
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      ...(executablePath === undefined ? {} : { executablePath }),
    });
    return { browser, pid: await browserProcess(browser) };
  }

  /** The browser, started unless one runs. */
  async function start(): Promise<Browser> {
    const known = await current?.catch(() => undefined);
    if (known?.browser.isConnected() === true) return known.browser;
    // Closed meanwhile: a browser started now would outlive the server.
    if (closed) throw new RenderError(captureFailure("render-failed", CLOSED));
    const starting = launch();
    current = starting;
    try {
      return (await starting).browser;
    } catch (error) {
      if (current === starting) current = null;
      throw new RenderError(launchFailure(error));
    }
  }

  /**
   * Ends the browser: the next render starts another. `now` kills it, for one that may be stuck;
   * else it is asked first, and killed if it takes too long.
   */
  async function discard(now: boolean): Promise<void> {
    const doomed = current;
    current = null;
    const running = await doomed?.catch(() => undefined);
    if (running === undefined) return;
    const timer = setTimeout(() => kill(running), now ? 0 : CLOSE_GRACE_MS);
    await running.browser.close().catch(() => undefined);
    clearTimeout(timer);
  }

  /**
   * Loads `page` in a context of its own, runs `use` on it, then lets it go. With no `density`, it
   * is loaded to be measured; with one, to be captured at it.
   */
  async function onPage<T>(
    page: RenderPage,
    density: number | undefined,
    use: (session: PageSession) => Promise<T>,
  ): Promise<T> {
    const context = await (
      await start()
    ).newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: density ?? 1,
      javaScriptEnabled: false,
      serviceWorkers: "block",
      acceptDownloads: false,
      // Nothing gets past the routes: what they do not answer has no network to go to.
      offline: true,
    });
    const over = new AbortController();
    try {
      const stopped = Promise.withResolvers<never>();
      // Waited for below, with what it stops: never left unhandled when it comes too late.
      stopped.promise.catch(() => undefined);
      await servePage(context, page, { resources, maxBytes, over: over.signal }, stopped.reject);
      return await Promise.race([
        stopped.promise,
        load(context, density !== undefined, stopped.reject, use),
      ]);
    } finally {
      over.abort();
      // Not waited for: a page that crashed or hangs may never let its context go.
      void context.close().catch(() => undefined);
    }
  }

  /**
   * Runs `render` after those asked before it. Its time counts from this call, as in the app: one
   * that waits too long ends with `timeout` without running, and past the time the browser is
   * replaced, whatever it is doing.
   */
  function schedule<T extends { ok: boolean }>(
    render: () => Promise<T | CaptureFailure>,
  ): Promise<T | CaptureFailure> {
    if (pending > maxWaiting) {
      return Promise.resolve(
        captureFailure(
          "busy",
          `${maxWaiting} renders wait their turn already, the most there can be: nothing was ` +
            "rendered. Call again once some have ended.",
        ),
      );
    }
    pending++;
    clearTimeout(idle);
    const deadline = performance.now() + timeoutMs;
    const attempt = queue.then(async (): Promise<T | CaptureFailure> => {
      const left = deadline - performance.now();
      if (left < CAPTURE_START_MARGIN_MS) {
        return captureFailure("timeout", "The render timed out while waiting its turn.");
      }
      if (closed) return captureFailure("render-failed", CLOSED);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<CaptureFailure>((resolve) => {
        timer = setTimeout(() => {
          void discard(true);
          const message = `The render did not end within ${timeoutMs / 1000} s.`;
          resolve(captureFailure("timeout", message));
        }, left);
      });
      const rendered = render().catch((error: unknown) =>
        error instanceof RenderError
          ? error.result
          : captureFailure("render-failed", `Chromium failed: ${errorMessage(error)}`),
      );
      return Promise.race([rendered, late]).finally(() => clearTimeout(timer));
    });
    const done = attempt.finally(() => {
      pending--;
      if (idleMs === undefined || pending > 0) return;
      // In turn: a render asked just then waits for the end of this browser, and starts another.
      idle = setTimeout(() => {
        if (pending === 0) queue = rested = discard(false);
      }, idleMs);
      idle.unref();
    });
    queue = done;
    return done;
  }

  return {
    capture: (request) =>
      schedule(() =>
        onPage(request, captureDensity(request), (session) => captureNode(session, request)),
      ),
    measure: (request) =>
      schedule(() => onPage(request, undefined, (session) => measureNodes(session, request))),
    accessibility: (request) =>
      schedule(() => onPage(request, undefined, (session) => accessibilityOf(session, request))),
    print: (request) =>
      schedule(() => onPage(request, undefined, (session) => printNodes(session, request))),
    async close() {
      closed = true;
      clearTimeout(idle);
      await Promise.all([rested, discard(false)]);
    },
  };
}

const CLOSED = "The server is stopping.";

/**
 * Loads the page of `context`, to be captured or to be measured, and runs `use` on it once it is
 * ready. `stop` ends the render when the page crashes: what waits for it might never hear of it.
 */
async function load<T>(
  context: BrowserContext,
  capture: boolean,
  stop: (error: RenderError) => void,
  use: (session: PageSession) => Promise<T>,
): Promise<T> {
  const tab = await context.newPage();
  let alive = true;
  tab.on("crash", () => {
    alive = false;
    stop(new RenderError(captureFailure("render-failed", "The render page crashed.")));
  });
  const cdp = await context.newCDPSession(tab);
  // The app's captures show none either, though what it measures counts them. Before the page
  // loads: later has no effect.
  if (capture) await cdp.send("Emulation.setScrollbarsHidden", { hidden: true });
  try {
    // No time limit of its own: the render's ends the browser.
    await tab.goto(PAGE_URL, { waitUntil: "load", timeout: 0 });
  } catch (error) {
    throw new RenderError(
      captureFailure("render-failed", `The render page did not load: ${errorMessage(error)}`),
    );
  }
  const session: PageSession = {
    send: (method, params) =>
      // `page.ts` names the commands, and checks each answer like anything from outside.
      cdp.send(method as Parameters<CDPSession["send"]>[0], params as never),
    alive: () => alive && context.browser()?.isConnected() === true,
    async pdf() {
      const { data } = await cdp.send("Page.printToPDF", {
        printBackground: true,
        preferCSSPageSize: true,
        generateTaggedPDF: true,
        marginTop: 0,
        marginBottom: 0,
        marginLeft: 0,
        marginRight: 0,
      });
      return new Uint8Array(Buffer.from(data, "base64"));
    },
  };
  await pageReady(session);
  return use(session);
}

/** `aborted`, not a network error: a navigation refused so leaves the page as it is. */
const refuse = (route: Route) => route.abort("aborted");

/**
 * Answers what the page of `context` asks for: `page.html` once, the font stylesheet and the faces
 * it names, and the images of `page.assets`. Everything else is refused: another address, another
 * image of the library, a navigation, a frame. `stop` ends the render once it asks for more than
 * `maxBytes`. Images and fonts are read one at a time, and none once the render is `over`: what
 * the server holds for a page is under that limit too, but for the last file read.
 */
async function servePage(
  context: BrowserContext,
  page: RenderPage,
  {
    resources,
    maxBytes,
    over,
  }: { resources: RenderResources; maxBytes: number; over: AbortSignal },
  stop: (error: RenderError) => void,
): Promise<void> {
  const images = new Set(page.assets);
  /** Those answered, by hash. */
  const shown = new Set<string>();
  let families: Promise<readonly CachedFamily[]> | undefined;
  const cached = () => (families ??= resources.families());
  let bytes = 0;
  let served = false;
  let reading: Promise<unknown> = Promise.resolve();
  /** What `read` gives, after the files asked before it; `null` once the render is over. */
  const inTurn = <T>(read: () => Promise<T | null>): Promise<T | null> => {
    const result = reading.then(() => (over.aborted || bytes > maxBytes ? null : read()));
    reading = result.catch(() => undefined);
    return result;
  };
  /** The answer, unless the page has loaded too much with it. */
  const send = async (
    route: Route,
    contentType: string,
    body: Buffer,
    headers: Record<string, string> = {},
  ) => {
    bytes += body.byteLength;
    if (bytes > maxBytes) {
      const most = `${Math.floor(maxBytes / (1024 * 1024))} MB`;
      stop(
        new RenderError(
          captureFailure(
            "too-large",
            `The artboard, its images and its fonts are more than ${most}, the most one render ` +
              "loads: use smaller images, or fewer.",
          ),
        ),
      );
      return refuse(route);
    }
    await route.fulfill({
      contentType,
      headers: { "x-content-type-options": "nosniff", ...headers },
      body,
    });
  };
  const answer = async (route: Route): Promise<void> => {
    const request = route.request();
    const url = request.url();
    if (request.method() !== "GET") return refuse(route);
    if (request.isNavigationRequest()) {
      if (url !== PAGE_URL || served) return refuse(route);
      served = true;
      return send(route, "text/html; charset=utf-8", Buffer.from(page.html), {
        "content-security-policy": RENDER_CONTENT_SECURITY_POLICY,
      });
    }
    const hash = assetHash(url);
    if (hash !== undefined) {
      const image = images.has(hash) ? await inTurn(() => resources.image(hash)) : null;
      if (image === null) return refuse(route);
      // Counted once: a background is asked for a second time by what waits for it.
      if (shown.has(hash)) bytes -= image.bytes.byteLength;
      shown.add(hash);
      return send(route, image.type, Buffer.from(image.bytes));
    }
    if (url === `${RENDER_ORIGIN}${FONT_STYLESHEET_PATH}`) {
      const css = fontStylesheet(await cached());
      return send(route, "text/css; charset=utf-8", Buffer.from(css));
    }
    const fonts = `${RENDER_ORIGIN}${RENDER_FONT_PATH}`;
    if (url.startsWith(fonts)) {
      const file = url.slice(fonts.length);
      const face = (await cached())
        .flatMap(({ faces }) => faces)
        .find((each) => each.hash === file);
      const font = face === undefined ? null : await inTurn(() => resources.font(file));
      if (face === undefined || font === null) return refuse(route);
      return send(route, face.type, Buffer.from(font));
    }
    return refuse(route);
  };
  // A request whose page is gone meanwhile cannot be answered: nothing waits for it.
  await context.route("**/*", (route) => answer(route).catch(() => undefined));
}

/**
 * Why the browser does not start on this machine, or `undefined` when it does: asked by who sets a
 * server up, before an agent finds out. `inServer`: the signals that end the process are the server's.
 */
export async function checkChromium({ inServer = false } = {}): Promise<string | undefined> {
  const own = !inServer;
  try {
    const browser = await chromium.launch({
      headless: true,
      chromiumSandbox: true,
      timeout: CHECK_MS,
      handleSIGINT: own,
      handleSIGTERM: own,
      handleSIGHUP: own,
    });
    await browser.close();
    return undefined;
  } catch (error) {
    return errorMessage(error);
  }
}

/** The process of `browser`, or `undefined` when it does not say. */
async function browserProcess(browser: Browser): Promise<number | undefined> {
  const cdp = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    return processInfo.find(({ type }) => type === "browser")?.id;
  } catch {
    return undefined;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** Ends the browser's process at once, and with it those it started. */
function kill({ browser, pid }: Running): void {
  // Gone already, another process may have its number.
  if (pid === undefined || !browser.isConnected()) return;
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // It ended between the two.
  }
}

/** Why Chromium did not start: most often, it was never installed. */
function launchFailure(error: unknown): CaptureFailure {
  const why = whyNoChromium(errorMessage(error));
  return captureFailure(
    "render-failed",
    `${why}: ask the user to run ${repairOf(why)}, then call again. Until then none of these runs: ` +
      `${VISUAL_CHECKS.join(", ")}. Designs still open, change and save.`,
  );
}

/** What Playwright's `message` comes down to, its log and the paths of the machine left out. */
function whyNoChromium(message: string): string {
  if (/executable doesn't exist/i.test(message)) return NOT_INSTALLED;
  const [, library] = /error while loading shared libraries: ([\w.+-]+)/.exec(message) ?? [];
  if (library !== undefined) return `Chromium did not start, as the system has no ${library}`;
  if (/missing dependencies/i.test(message)) {
    return "Chromium did not start, as the system lacks libraries it needs";
  }
  if (/no usable sandbox/i.test(message)) {
    return "Chromium did not start, as the system does not let it make its sandbox";
  }
  console.error(`Chromium did not start: ${message}`);
  return "Chromium did not start, which the log of the server explains";
}

/**
 * Says whether what looks at a design can run, apart from what opens and saves it, which needs no
 * browser. `problem`: what `checkChromium` found.
 */
export function visualChecksText(problem: string | undefined): string {
  const checks = `Visual checks (${VISUAL_CHECKS.join(", ")})`;
  if (problem === undefined) return `${checks}: ready.`;
  const why = whyNoChromium(problem);
  return `${checks}: NOT ready. ${why}: run ${repairOf(why)}. Designs open and save without them.`;
}
