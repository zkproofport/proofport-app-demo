import { JsonRpcProvider, type JsonRpcPayload, type JsonRpcResult } from 'ethers';

/**
 * Waiting on a phone. Opening the ZKProofport app freezes the page: its clocks
 * stop, and a request that was under way may never be answered. Coming back, a
 * plain 30-second timer has already run out, so a page that trusts it gives up
 * on a proof that is ready.
 */
const TICK_MS = 500;
const ATTEMPT_MS = 8000;
const ATTEMPTS = 3;
const POLL_EVERY_MS = 2000;
const POLL_FAILURES = 15;
const TIMED_OUT = 'The request timed out. Please try again.';

/** No server answered. The request may be made again; an answer that refuses it is another kind of error. */
export class NoAnswerError extends Error {}

const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** Rejects after `ms` of the page being awake; time spent frozen in the background does not count. */
export async function whileAwake<T>(promise: Promise<T>, ms = 30000, message = TIMED_OUT): Promise<T> {
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      let awake = 0;
      timer = setInterval(() => { awake += TICK_MS; if (awake >= ms) reject(new NoAnswerError(message)); }, TICK_MS);
    })]);
  } finally { clearInterval(timer); }
}

/** The public servers fail this way when they are behind or busy; another one may still answer. */
const TRY_ELSEWHERE = /header not found|unknown block|block .*not found|rate limit|too many requests/i;

/** Asks each RPC server in turn until one answers. Every request the demos make may safely be sent twice. */
export async function askRpc<T>(urls: readonly string[], payload: unknown): Promise<T> {
  if (!urls.length) throw new Error('No RPC server is configured.');
  for (let attempt = 0; ; attempt++) {
    const last = attempt === ATTEMPTS - 1;
    const abort = new AbortController();
    try {
      const answer = await whileAwake((async () => {
        const response = await fetch(urls[attempt % urls.length], {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), signal: abort.signal,
        });
        // A busy or broken server; any other status may carry the node's own refusal.
        if (response.status === 429 || response.status >= 500) throw new Error(`HTTP ${response.status}`);
        return await response.json();
      })(), ATTEMPT_MS);
      const failed = [answer].flat().find(item => item?.error && TRY_ELSEWHERE.test(String(item.error.message)));
      if (!failed || last) return answer as T;
    } catch {
      if (last) throw new NoAnswerError('The test network did not answer. Check your connection and try again.');
    } finally { abort.abort(); }
  }
}

/** Reads a testnet through `urls`, moving on from a server that does not answer. */
export class PatientProvider extends JsonRpcProvider {
  readonly #urls: readonly string[];
  constructor(urls: readonly string[], chainId: number) {
    super(urls[0], chainId, { staticNetwork: true, cacheTimeout: -1 });
    this.#urls = urls;
  }
  async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const answer = await askRpc<JsonRpcResult | JsonRpcResult[]>(this.#urls, payload);
    return Array.isArray(answer) ? answer : [answer];
  }
}

/** Repeats a read that got no answer, so a finished proof is not lost to a bad connection. */
export async function keepAsking<T>(read: () => Promise<T>, isCurrent: () => boolean, attempts = 5): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try { return await whileAwake(read()); }
    catch (cause) {
      if (!(cause instanceof NoAnswerError) || attempt >= attempts || !isCurrent()) throw cause;
      await pause(POLL_EVERY_MS);
    }
  }
}

/**
 * Polls the relay until `isPending` says it has answered. A poll cut off while
 * the person was in the app is asked again. Undefined: the time ran out, or the
 * page moved on.
 */
export async function awaitRelayAnswer<T>(poll: () => Promise<T>, isPending: (update: T) => boolean, isCurrent: () => boolean, waitMs: number): Promise<T | undefined> {
  const expires = Date.now() + waitMs;
  let failures = 0;
  while (isCurrent() && Date.now() < expires) {
    try {
      const update = await whileAwake(poll(), ATTEMPT_MS);
      failures = 0;
      if (!isPending(update)) return update;
    } catch (cause) {
      const gone = cause instanceof Error && /not found or expired/i.test(cause.message);
      if (gone || ++failures >= POLL_FAILURES) throw cause;
    }
    await pause(POLL_EVERY_MS);
  }
  return undefined;
}
