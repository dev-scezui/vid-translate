/**
 * Call a remote API with a stall timeout and retries that are reported, so a
 * slow or rate-limited service never looks like a frozen job. Use it with the
 * SDK's own retries turned off (maxRetries: 0).
 */
import { setTimeout as sleep } from "node:timers/promises";

const MAX_WAIT_SEC = 60;

/** The readable part of an SDK error, whose message is often a status code plus raw JSON. */
function describe(err) {
  const quoted = /"message":\s*"((?:\\.|[^"\\])*)"/.exec(err.message)?.[1];
  const text = (quoted ?? err.message).split(/\\n|\n| For more information/)[0].slice(0, 200);
  return err.status ? `${err.status} ${text.replace(new RegExp(`^${err.status}\\s*`), "")}` : text;
}

/** Seconds the service asked us to wait, from the Retry-After header or the error text. */
function requestedWaitSec(err) {
  const header = Number(err.headers?.get?.("retry-after"));
  if (header > 0) return header;
  const match = /(?:retry|try again) in (?:(\d+)h)?(?:(\d+)m(?!s))?(?:([\d.]+)(ms|s))?/i.exec(err.message);
  if (!match || !(match[1] || match[2] || match[3])) return null;
  const [, h = 0, m = 0, rest = 0, unit] = match;
  return Number(h) * 3600 + Number(m) * 60 + Number(rest) / (unit === "ms" ? 1000 : 1);
}

function formatWait(sec) {
  if (sec < 60) return `${Math.ceil(sec)}s`;
  const h = Math.floor(sec / 3600);
  const m = Math.ceil((sec % 3600) / 60);
  return h ? `${h}h ${m}m` : `${m}m`;
}

const isConnectionError = (err) =>
  /Connection/.test(err.constructor?.name ?? "") || (err instanceof TypeError && /terminated|fetch failed/.test(err.message));

const isTransient = (err) =>
  isConnectionError(err) || [408, 409, 429].includes(err.status) || err.status >= 500 || /overloaded/i.test(err.message);

/**
 * @param {(ctx: {signal: AbortSignal, alive: () => void}) => Promise<T>} attempt
 *   Make one request. Call `alive()` whenever a streamed response sends data.
 * @param {object} opts
 * @param {string} opts.service Name shown in messages.
 * @param {number} [opts.retries]
 * @param {number} [opts.stallMs] Give up on an attempt after this long without a response or new data.
 * @param {(message: string) => void} [opts.onRetry]
 * @returns {Promise<T>}
 * @template T
 */
export async function callWithRetry(attempt, { service, signal, retries = 4, stallMs = 120_000, onRetry = () => {} }) {
  for (let tried = 1; ; tried++) {
    const stall = new AbortController();
    let timer;
    const alive = () => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(), stallMs);
    };
    alive();
    try {
      return await attempt({ signal: signal ? AbortSignal.any([signal, stall.signal]) : stall.signal, alive });
    } catch (err) {
      if (signal?.aborted) throw err;
      const stalled = stall.signal.aborted;
      // Not a service problem (bad output, refusal, missing key): pass it on unchanged.
      if (!stalled && !err.status && !isTransient(err)) throw err;

      const reason = stalled ? `no response for ${formatWait(stallMs / 1000)}` : describe(err);
      const asked = stalled ? null : requestedWaitSec(err);
      // A long wait or a daily limit means the quota is used up; retrying can't help.
      if (asked > MAX_WAIT_SEC || (asked === null && err.status === 429 && /per ?day/i.test(err.message))) {
        const when = asked ? ` Try again in ${formatWait(asked)}.` : "";
        throw new Error(`${service} quota is used up: ${reason}${when}`, { cause: err });
      }
      if (!(stalled || isTransient(err)) || tried > retries) {
        const attempts = tried > 1 ? ` after ${tried} attempts` : "";
        throw new Error(`${service} failed${attempts}: ${reason}`, { cause: err });
      }
      const waitSec = asked ?? Math.min(2 ** tried, 30);
      onRetry(`${service}: ${reason}. Retrying in ${formatWait(waitSec)} (attempt ${tried + 1} of ${retries + 1})`);
      await sleep(waitSec * 1000, undefined, { signal });
    } finally {
      clearTimeout(timer);
    }
  }
}
