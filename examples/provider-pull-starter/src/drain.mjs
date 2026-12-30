import { setTimeout as delay } from "node:timers/promises";

import { writeManifest } from "./pricing.mjs";

// Covers one worst-case Exchange poll (30 s + 20% jitter) plus fetch time.
export const DEFAULT_DRAIN_WAIT_MS = 40000;
const REFRESH_TIMEOUT_MS = 10000;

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
 * Withdraw every offer by publishing an empty manifest, optionally ask the
 * exchange to poll it now, then wait so the exchange can pick it up. Call only
 * after the pricing loop has returned, so the empty manifest is the last write.
 *
 * A failed refresh is logged, not thrown: the scheduled poll still withdraws.
 */
export async function drain({ config, manifestPath, refreshToken, log }) {
  writeManifest(manifestPath, config.provider.seq_epoch ?? 1, []);
  const waitMs = config.pricing_loop.drain_wait_ms ?? DEFAULT_DRAIN_WAIT_MS;
  log(`Drained ${manifestPath} (0 offers); waiting ${waitMs} ms before exit`);
  const wait = delay(waitMs);
  if (refreshToken) {
    try {
      await requestRefresh(config.exchange.base_url, refreshToken);
      log("Exchange refresh requested");
    } catch (error) {
      log(`Exchange refresh failed (${error.message}); relying on the scheduled poll`);
    }
  }
  await wait;
}
