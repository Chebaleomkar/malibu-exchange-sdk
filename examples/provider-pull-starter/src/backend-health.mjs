import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

import { readTokenEnv } from "./config.mjs";
import { fetchWithTimeout, writeManifest } from "./pricing.mjs";

const HEALTH_TIMEOUT_MS = 10000;
const CACHE_REPORT_TIMEOUT_MS = 30000;
// A cache-report check is up to five completions, which a hosted backend may bill.
const CACHE_RECHECK_MS = 60 * 60 * 1000;
// Also the shortest time between two checks, so a flapping backend cannot run up a bill.
const CACHE_RETRY_MS = 5 * 60 * 1000;

const PREFLIGHT = "waiting for the startup preflight";
const CACHE_REPORT_PENDING = "waiting for the cache-report check";

// An openai backend has no common health endpoint; GET /v1/models covers it.
const DEFAULT_HEALTH_PATHS = { vllm: "/health", sglang: "/health" };

/** Resolves to why the health endpoint is not usable, or null. */
async function checkHealth({ backend, apiKey }, fetchImpl, signal) {
  const healthPath = backend.health_path ?? DEFAULT_HEALTH_PATHS[backend.engine];
  if (healthPath === undefined) return null;
  const url = `${backend.base_url.replace(/\/+$/, "")}${healthPath}`;
  const label = `GET ${new URL(url).pathname}`;
  try {
    const response = await fetchImpl(url, {
      headers: apiKey && { Authorization: `Bearer ${apiKey}` },
      // A redirect to a login page must not count as healthy.
      redirect: "manual",
      signal,
    });
    await response.arrayBuffer();
    return response.ok ? null : `${label} returned HTTP ${response.status}`;
  } catch (error) {
    return `${label} failed (${error.cause?.code ?? error.message})`;
  }
}

/** Failure text of a malibu-probe result, or null. Drops response bodies: a cut-off one can hold part of the key. */
function probeFailure({ name, passed, details }, apiKey) {
  if (passed) return null;
  const text = details.replace(/(HTTP \d+): .*/s, "$1");
  return `${name} check failed: ${apiKey ? text.replaceAll(apiKey, "***") : text}`;
}

/** Bids an earlier run left in the manifest, or null if there are none to build on. */
function readPublishedBids(manifestPath, seqEpoch) {
  try {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    return manifest.seq_epoch === seqEpoch && Array.isArray(manifest.bids) ? manifest.bids : null;
  } catch {
    return null;
  }
}

/**
 * Tracks the backend of every offer that has a `backend` section and keeps offers out of
 * the manifest until their backend has passed its checks. Checks run on their own schedule,
 * so the pricing loop never waits for a backend.
 */
export async function createBackendGate({
  config,
  manifestPath,
  refresh = () => {},
  env = process.env,
  log,
  healthTimeoutMs = HEALTH_TIMEOUT_MS,
  cacheRecheckMs = CACHE_RECHECK_MS,
  cacheRetryMs = CACHE_RETRY_MS,
}) {
  // Offers with the same backend and model share one target, so they share its checks.
  const targets = new Map();
  for (const [index, { offer_id, served_model, backend }] of config.offers.entries()) {
    if (backend === undefined) continue;
    const key = JSON.stringify([backend, served_model]);
    if (!targets.has(key)) {
      targets.set(key, {
        backend,
        model: served_model,
        apiKey: backend.api_key_env && readTokenEnv(
          backend.api_key_env,
          // Without the name: it may be a key pasted in the wrong place.
          `the environment variable named in offers[${index}].backend.api_key_env`,
          env,
        ),
        offerIds: [],
        // Why the offers are held back, or null while they may be published.
        reason: PREFLIGHT,
        outage: PREFLIGHT,
        cache: {
          reason: backend.require_cache_report ? CACHE_REPORT_PENDING : null,
          dueAt: 0,
          checkedAt: Number.NEGATIVE_INFINITY,
          running: null,
          interrupted: false,
        },
      });
    }
    targets.get(key).offerIds.push(offer_id);
  }
  // Loaded on demand: without a backend section, the starter also runs outside this repository.
  const probe = targets.size > 0 ? await import("../../../tools/malibu-probe/src/checks.mjs") : null;
  const fetchImpl = fetchWithTimeout(healthTimeoutMs);

  const seqEpoch = config.provider.seq_epoch ?? 1;
  let published = readPublishedBids(manifestPath, seqEpoch);
  let reopened = new AbortController();
  let preflighting = false;

  /** Write the bids whose backend is healthy. Returns the offers held back. */
  function publish(bids) {
    const paused = [...targets.values()].flatMap(({ offerIds, reason }) =>
      reason === null ? [] : offerIds.map((offer_id) => ({ offer_id, reason })),
    );
    const held = new Set(paused.map((offer) => offer.offer_id));
    const open = bids.filter((bid) => !held.has(bid.offer_id));
    writeManifest(manifestPath, seqEpoch, open);
    const ids = (list) => list.map((bid) => bid.offer_id).join();
    const changed = published !== null && ids(published) !== ids(open);
    published = open;
    if (changed) refresh();
    return paused;
  }

  /** Apply the latest check results to the manifest. */
  function settle(target) {
    const previous = target.reason;
    target.reason = target.outage ?? target.cache.reason;
    const names = target.offerIds.join(", ");
    if (target.reason === null) {
      if (previous !== null) {
        log(`${names}: backend is healthy`);
        reopened.abort();
      }
      return;
    }
    if (target.reason !== previous) log(`${names} paused: ${target.reason}`);
    // Rewrites the bids already published, so a withdrawal does not need the exchange. A
    // restored offer always gets a new bid from the pricing loop instead.
    if (!preflighting && published?.some((bid) => target.offerIds.includes(bid.offer_id))) publish(published);
  }

  function probeContext({ backend, model, apiKey }, timeoutMs, signal) {
    return { rootUrl: `${backend.base_url.replace(/\/+$/, "")}/v1`, model, apiKey, timeoutMs, signal };
  }

  /** Runs beside the health checks, because five slow completions can take minutes. */
  async function checkCacheReport(target, signal) {
    const { cache, apiKey } = target;
    const run = async () =>
      probeFailure(await probe.checkCacheReport(probeContext(target, CACHE_REPORT_TIMEOUT_MS, signal)), apiKey);
    let reason = await run();
    // One failed completion on a busy server must not withdraw a published offer.
    if (reason !== null && cache.reason === null && !signal?.aborted) reason = await run();
    // After an outage, the backend may have other launch flags than the check saw.
    if (cache.interrupted) reason = CACHE_REPORT_PENDING;
    cache.checkedAt = performance.now();
    cache.dueAt = cache.checkedAt + (reason === null ? cacheRecheckMs : cacheRetryMs);
    if (signal?.aborted) return;
    cache.reason = reason;
    settle(target);
  }

  async function check(target, signal) {
    const { backend, cache } = target;
    const outage =
      (await checkHealth(target, fetchImpl, signal)) ??
      probeFailure(await probe.checkModels(probeContext(target, healthTimeoutMs, signal)), target.apiKey);
    // After a stop, the empty manifest of the drain must stay the last write.
    if (signal?.aborted) return;
    const wasDown = target.outage !== null;
    target.outage = outage;
    if (backend.require_cache_report) {
      if (outage !== null || wasDown) {
        cache.interrupted = true;
        cache.dueAt = Math.min(cache.dueAt, cache.checkedAt + cacheRetryMs);
        // An earlier pass outlives an outage only until the next check is due.
        if (performance.now() >= cache.dueAt) cache.reason = CACHE_REPORT_PENDING;
      }
      if (outage === null && cache.running === null && performance.now() >= cache.dueAt) {
        cache.interrupted = false;
        cache.running = checkCacheReport(target, signal)
          .catch((error) => log(`cache-report check failed: ${error.message}`))
          .finally(() => {
            cache.running = null;
          });
      }
    }
    settle(target);
  }

  return {
    publish,

    /** Check every backend once, then withdraw what failed. Until then an existing manifest stays as it is. */
    async preflight() {
      preflighting = true;
      await Promise.all(
        [...targets.values()].map(async (target) => {
          await check(target);
          await target.cache.running;
        }),
      );
      preflighting = false;
      if (targets.size > 0 && published !== null) publish(published);
    },

    /** Check every backend each poll_interval_ms until the signal aborts. */
    async watch(signal) {
      await Promise.all(
        [...targets.values()].map(async (target) => {
          while (!signal.aborted) {
            try {
              await check(target, signal);
            } catch (error) {
              log(`backend check failed: ${error.message}`);
            }
            await delay(config.pricing_loop.poll_interval_ms, undefined, { signal }).catch(() => {});
          }
          await target.cache.running;
        }),
      );
    },

    /** Sleep between pricing iterations; ends early when an offer can be published again. */
    async sleep(ms, signal) {
      await delay(ms, undefined, { signal: AbortSignal.any([signal, reopened.signal]) }).catch(() => {});
      if (reopened.signal.aborted) reopened = new AbortController();
    },
  };
}
