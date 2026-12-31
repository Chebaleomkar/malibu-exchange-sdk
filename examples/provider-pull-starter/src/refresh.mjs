import { setTimeout as delay } from "node:timers/promises";

const REFRESH_TIMEOUT_MS = 10000;
const MIN_INTERVAL_MS = 10000;

async function requestRefresh(baseUrl, token) {
  const response = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/control/providers/pull/refresh`, {
    method: "POST",
    headers: { Accept: "application/json", Authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
  });
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
}

/**
 * Returns refresh(): ask the exchange to poll the manifest now, at most once per
 * minIntervalMs. Calls inside that window share one trailing request, so call it after
 * writing the manifest. The promise settles once that request has finished.
 *
 * A failed refresh is logged, not thrown: the scheduled poll still reads the manifest.
 */
export function createRefresher({ baseUrl, token, log, minIntervalMs = MIN_INTERVAL_MS }) {
  let last = Promise.resolve();
  let nextAt = 0;
  let queued = null;
  const send = async () => {
    await delay(Math.max(0, nextAt - performance.now()));
    // From here on the exchange may already have read the manifest, so a new call must queue again.
    queued = null;
    try {
      await requestRefresh(baseUrl, token);
      log("Exchange refresh requested");
    } catch (error) {
      log(`Exchange refresh failed (${error.message}); relying on the scheduled poll`);
    }
    // Counted from the response, so network delay cannot bring two calls closer together.
    nextAt = performance.now() + minIntervalMs;
  };
  return () => {
    if (queued === null) {
      queued = last.then(send);
      last = queued;
    }
    return queued;
  };
}
