import assert from "node:assert/strict";
import { test } from "node:test";

import { runBenchmark } from "../src/bench.mjs";

/** Benchmark one offer that streams `tokenCount` tokens, 20 ms apart, on a fake clock. */
async function benchFiftyTokensPerSecond(tokenCount) {
  let clockMs = 0;
  const sse = (chunk) => new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`);
  const fetchImpl = async (url) => {
    if (url.includes("/v1/exchange/offers")) {
      return Response.json([{ offer_id: "offer-a", is_free: true }]);
    }
    if (url.endsWith("/keys.json")) {
      return Response.json({ keys: [] });
    }
    let sent = 0;
    const body = new ReadableStream(
      {
        pull(controller) {
          if (sent < tokenCount) {
            clockMs += 20;
            sent += 1;
            controller.enqueue(sse({ choices: [{ delta: { content: "x" } }] }));
          } else {
            controller.enqueue(sse({ choices: [], usage: { completion_tokens: tokenCount } }));
            controller.close();
          }
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body);
  };
  const report = await runBenchmark(
    { baseUrl: "http://mock", model: "m", runs: 1, maxTokens: 64, prompts: ["p"], freeOnly: true },
    { fetchImpl, now: () => clockMs },
  );
  return report.offers[0].runs[0].decodeTps;
}

test("decode tok/s matches the streaming rate regardless of answer length", async () => {
  for (const tokenCount of [2, 3, 10, 200]) {
    assert.equal(await benchFiftyTokensPerSecond(tokenCount), 50, `${tokenCount} tokens`);
  }
  assert.equal(await benchFiftyTokensPerSecond(1), null, "one token has no decode interval");
});
