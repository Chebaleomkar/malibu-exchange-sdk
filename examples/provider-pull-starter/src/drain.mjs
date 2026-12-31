import { setTimeout as delay } from "node:timers/promises";

import { writeManifest } from "./pricing.mjs";

// Covers one worst-case Exchange poll (30 s + 20% jitter) plus fetch time.
export const DEFAULT_DRAIN_WAIT_MS = 40000;

/**
 * Withdraw every offer by publishing an empty manifest, optionally ask the
 * exchange to poll it now, then wait so the exchange can pick it up. Call only
 * after the pricing loop has returned, so the empty manifest is the last write.
 */
export async function drain({ config, manifestPath, refresh, log }) {
  writeManifest(manifestPath, config.provider.seq_epoch ?? 1, []);
  const waitMs = config.pricing_loop.drain_wait_ms ?? DEFAULT_DRAIN_WAIT_MS;
  log(`Drained ${manifestPath} (0 offers); waiting ${waitMs} ms before exit`);
  const wait = delay(waitMs);
  await refresh?.();
  await wait;
}
