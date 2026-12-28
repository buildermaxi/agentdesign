/** What one agent or person may ask of a remote server, and all of them together. */
export type RemoteLimits = {
  /** Requests of one: this many at once, then so many each second. */
  requests: Rate;
  /** Requests of one that run at the same time, those that wait for changes included. */
  running: number;
  /** The same, of everyone. */
  runningInAll: number;
  /** Views of one that are open. */
  sockets: number;
  /** Messages of one view. More are read later, not lost. */
  messages: Rate;
  /** Images one has the server download. */
  downloads: Rate;
  /** Images of one that are downloaded or received at the same time. Each is held in memory. */
  images: number;
  /** The same, of everyone. */
  imagesInAll: number;
  /** The largest image. */
  imageBytes: number;
  /** Connections, of everyone, let in or not. */
  connections: number;
};

export type Rate = { burst: number; perSecond: number };

export const REMOTE_LIMITS: RemoteLimits = {
  requests: { burst: 1000, perSecond: 100 },
  running: 32,
  runningInAll: 256,
  sockets: 32,
  messages: { burst: 300, perSecond: 50 },
  downloads: { burst: 100, perSecond: 1 },
  images: 4,
  imagesInAll: 8,
  imageBytes: 32 * 1024 * 1024,
  connections: 1024,
};

/** A rate as a bucket of `burst` that fills again at `perSecond`. */
export type Bucket = {
  /** Takes one: 0, or how long until there is one, in ms, and takes none. */
  take(): number;
  /** Takes one even when there is none: how long until that one is made up for, in ms. */
  owe(): number;
};

export function createBucket({ burst, perSecond }: Rate, clock = () => performance.now()): Bucket {
  let left = burst;
  let at = clock();
  const fill = () => {
    const now = clock();
    left = Math.min(burst, left + ((now - at) / 1000) * perSecond);
    at = now;
  };
  const wait = (missing: number) => Math.ceil((missing / perSecond) * 1000);
  return {
    take() {
      fill();
      if (left < 1) return wait(1 - left);
      left--;
      return 0;
    },
    owe() {
      fill();
      left--;
      return left >= 0 ? 0 : wait(-left);
    },
  };
}

/** At most `most` at the same time. */
export type Slots = {
  /** Takes one, given back by what it returns, once; `null` when all are taken. */
  take(): (() => void) | null;
  /** Runs `body` once there is one, after those asked before it. */
  run<T>(body: () => Promise<T>): Promise<T>;
};

export function createSlots(most: number): Slots {
  let taken = 0;
  const waiting: (() => void)[] = [];
  const giveBack = () => {
    let given = false;
    return () => {
      if (given) return;
      given = true;
      // The slot goes to the next one as it is: nobody takes it in between.
      const next = waiting.shift();
      if (next === undefined) taken--;
      else next();
    };
  };
  const take = () => {
    if (taken >= most) return null;
    taken++;
    return giveBack();
  };
  return {
    take,
    async run(body) {
      let done = take();
      if (done === null) {
        await new Promise<void>((resolve) => waiting.push(resolve));
        done = giveBack();
      }
      try {
        return await body();
      } finally {
        done();
      }
    },
  };
}
