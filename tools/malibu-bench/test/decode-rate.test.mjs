import assert from "node:assert/strict";
import { test } from "node:test";

import { runBenchmark } from "../src/bench.mjs";

const token = { choices: [{ delta: { content: "x" } }] };
const finish = { choices: [{ delta: {}, finish_reason: "stop" }] };

/** Benchmark one offer whose runs replay `[delayMs, chunk]` steps on a fake clock. */
async function bench(...runs) {
  let clockMs = 0;
  const pending = [...runs];
  const fetchImpl = async (url) => {
    if (url.includes("/v1/exchange/offers")) {
      return Response.json([{ offer_id: "offer-a", is_free: true }]);
    }
    if (url.endsWith("/keys.json")) {
      return Response.json({ keys: [] });
    }
    const steps = [...pending.shift()];
    const body = new ReadableStream(
      {
        pull(controller) {
          const step = steps.shift();
          if (step === undefined) {
            controller.close();
            return;
          }
          clockMs += step[0];
          controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(step[1])}\n\n`));
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(body);
  };
  const report = await runBenchmark(
    { baseUrl: "http://mock", model: "m", runs: runs.length, maxTokens: 64, prompts: ["p"], freeOnly: true },
    { fetchImpl, now: () => clockMs },
  );
  return report.offers[0];
}

const usage = (count) => ({ choices: [], usage: { completion_tokens: count } });
const fiftyPerSecond = (count) => Array.from({ length: count }, () => [20, token]);

test("decode tok/s matches the streaming rate regardless of answer length", async () => {
  for (const count of [2, 3, 10, 200]) {
    const offer = await bench([...fiftyPerSecond(count), [0, usage(count)]]);
    assert.equal(offer.decodeTpsAvg, 50, `${count} tokens`);
  }
});

test("decode tok/s ignores a delay after the last token", async () => {
  const offer = await bench([...fiftyPerSecond(10), [200, usage(10)]]);
  assert.equal(offer.decodeTpsAvg, 50);
});

test("decode tok/s counts an end-of-sequence token that arrives as the finish chunk", async () => {
  const offer = await bench([...fiftyPerSecond(3), [20, finish], [0, usage(4)]]);
  assert.equal(offer.decodeTpsAvg, 50);
});

test("runs whose answer arrives in one chunk have no decode rate and do not skew the average", async () => {
  const oneToken = [[20, token], [1, usage(1)]];
  const oneChunk = [[20, token], [1, finish], [0, usage(10)]];
  const offer = await bench(oneToken, oneChunk, [...fiftyPerSecond(10), [0, usage(10)]]);
  assert.deepEqual(offer.runs.map((run) => run.decodeTps), [null, null, 50]);
  assert.equal(offer.decodeTpsAvg, 50);
});
