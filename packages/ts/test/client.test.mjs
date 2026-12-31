import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import {
  AbortError,
  ApiError,
  MalibuClient,
  MalibuError,
  SseDecoder,
  TimeoutError,
  verifyReceiptBundle,
} from "../dist/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
const vectors = JSON.parse(fs.readFileSync(path.join(repoRoot, "vectors", "receipt-v1.json"), "utf8"));

async function startServer(handler) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let body = null;
    if (rawBody.length > 0) {
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
    }
    const record = { method: req.method, url: req.url, headers: req.headers, body };
    requests.push(record);
    await handler(record, res);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}

function jsonResponse(res, status, payload, headers = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

const sampleReceipt = vectors.receipts.find((rc) => rc.name === "vector1_settled");
const sampleChat = {
  id: "chatcmpl-1",
  object: "chat.completion",
  created: 1766202000,
  model: "example-model-v1",
  choices: [
    {
      index: 0,
      message: { role: "assistant", content: "OK" },
      finish_reason: "stop",
    },
  ],
  usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
};

const servers = [];
after(async () => {
  await Promise.all(servers.map((server) => server.close()));
});

test("publicKeys falls back to .well-known/keys.json on 404 and builds a verifying KeyRing", async () => {
  const ring = await (async () => {
    const server = await startServer((record, res) => {
      if (record.url === "/v1/exchange/public-keys") {
        jsonResponse(res, 404, { error: { code: "not_found", message: "no such route" } });
        return;
      }
      if (record.url === "/v1/exchange/.well-known/keys.json") {
        jsonResponse(res, 200, {
          keys: [
            {
              kid: vectors.keys.exchange_kid,
              purpose: "both",
              pubkey_b64: vectors.keys.exchange_pub_b64,
              not_before_ms: 0,
              not_after_ms: null,
              revoked_at_ms: null,
              compromised_at_ms: null,
              status: "active",
            },
          ],
        });
        return;
      }
      jsonResponse(res, 500, { error: { message: "unexpected path" } });
    });
    servers.push(server);
    const client = MalibuClient.anonymous({ baseUrl: server.url });
    const keys = await client.publicKeys();
    assert.equal(keys.length, 1);
    assert.equal(keys[0].kid, vectors.keys.exchange_kid);
    assert.deepEqual(server.requests.map((r) => r.url), [
      "/v1/exchange/public-keys",
      "/v1/exchange/.well-known/keys.json",
    ]);
    return client.keyRing();
  })();

  const verified = verifyReceiptBundle(ring, sampleReceipt, 0);
  assert.equal(verified.core.offer_id, "acme-gpu:example-model-v1-spot");
});

test("publicKeys uses /v1/exchange/public-keys directly when available", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.url, "/v1/exchange/public-keys");
    jsonResponse(res, 200, {
      keys: [{ kid: "live-1", purpose: "receipt", pubkey_b64: vectors.keys.exchange_pub_b64, status: "active" }],
    });
  });
  servers.push(server);
  const client = MalibuClient.anonymous({ baseUrl: server.url });
  const keys = await client.publicKeys();
  assert.equal(keys[0].kid, "live-1");
  assert.equal(server.requests.length, 1);
});

test("markets returns typed summaries", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.url, "/v1/exchange/markets");
    jsonResponse(res, 200, [
      { model_id: "example-model-v1", best_price_micro_usd_per_mtok: 40000, offer_count: 2, has_free: true },
    ]);
  });
  servers.push(server);
  const client = MalibuClient.anonymous({ baseUrl: server.url });
  const markets = await client.markets();
  assert.equal(markets.length, 1);
  assert.equal(markets[0].model_id, "example-model-v1");
  assert.equal(markets[0].has_free, true);
});

test("chatCompletion sends auth, X-CE headers and exchange options and returns metadata", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.method, "POST");
    assert.equal(record.url, "/v1/chat/completions");
    jsonResponse(res, 200, sampleChat, {
      "x-ce-job-id": "job-123",
      "x-ce-buyer-limit-nanos": "5000000000",
      "x-ce-effective-max-tokens": "16",
      "x-ce-remaining-balance-nanos": "4999997617",
      "x-ce-ignored-fields": "temperature, foo",
    });
  });
  servers.push(server);

  const client = new MalibuClient({
    apiKey: "example-key-123",
    baseUrl: `${server.url}/`,
    defaultOptions: { freeOnly: true, tag: "ts-sdk" },
  });
  const { meta, body } = await client.chatCompletionWithMeta(
    {
      model: "example-model-v1",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 16,
      exchange: { session: { free_only: true } },
    },
    { pinOffer: "offer-abc", freeOnly: false, idempotencyKey: "idem-1", explain: true },
  );

  assert.equal(body.choices[0].message.content, "OK");
  assert.equal(body.usage.total_tokens, 6);
  assert.equal(meta.jobId, "job-123");
  assert.equal(meta.buyerLimitNanos, "5000000000");
  assert.equal(meta.effectiveMaxTokens, "16");
  assert.equal(meta.remainingBalanceNanos, "4999997617");
  assert.deepEqual(meta.ignoredFields, ["temperature", "foo"]);

  const sent = server.requests[0];
  assert.equal(sent.headers.authorization, "Bearer example-key-123");
  assert.equal(sent.headers["x-ce-pin-offer"], "offer-abc");
  assert.equal(sent.headers["x-ce-free-only"], "false");
  assert.equal(sent.headers["x-ce-tag"], "ts-sdk");
  assert.equal(sent.headers["idempotency-key"], "idem-1");
  assert.equal(sent.headers["x-ce-explain"], "true");
  assert.equal(sent.headers.accept, "application/json");
  assert.equal(sent.headers["content-type"], "application/json");
  assert.deepEqual(sent.body, {
    model: "example-model-v1",
    messages: [{ role: "user", content: "Hello" }],
    max_tokens: 16,
    exchange: { session: { free_only: true } },
  });
});

test("default freeOnly option is sent as X-CE-Free-Only: true when not overridden", async () => {
  const server = await startServer((record, res) => {
    jsonResponse(res, 200, sampleChat);
  });
  servers.push(server);
  const client = new MalibuClient({
    apiKey: "k",
    baseUrl: server.url,
    defaultOptions: { freeOnly: true },
  });
  await client.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] });
  assert.equal(server.requests[0].headers["x-ce-free-only"], "true");
  assert.equal(server.requests[0].headers["x-ce-pin-offer"], undefined);
});

test("messages sends Anthropic headers, X-CE headers and decodes the response", async () => {
  const server = await startServer((record, res) => {
    assert.equal(record.method, "POST");
    assert.equal(record.url, "/v1/messages");
    jsonResponse(
      res,
      200,
      {
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "example-model-v1",
        content: [{ type: "text", text: "OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 9, output_tokens: 2 },
      },
      { "x-ce-job-id": "job-msg-1" },
    );
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "example-key-456", baseUrl: server.url });
  const { meta, body } = await client.messagesWithMeta(
    {
      model: "example-model-v1",
      max_tokens: 32,
      messages: [{ role: "user", content: "Say OK" }],
    },
    { freeOnly: true, pinOffer: "offer-xyz", anthropicBeta: "prompt-caching-2024-07-31" },
  );

  assert.equal(meta.jobId, "job-msg-1");
  assert.equal(body.type, "message");
  assert.equal(body.content[0].text, "OK");
  assert.equal(body.usage.output_tokens, 2);

  const sent = server.requests[0];
  assert.equal(sent.headers.authorization, "Bearer example-key-456");
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  assert.equal(sent.headers["anthropic-beta"], "prompt-caching-2024-07-31");
  assert.equal(sent.headers["x-ce-free-only"], "true");
  assert.equal(sent.headers["x-ce-pin-offer"], "offer-xyz");
  assert.equal(sent.body.max_tokens, 32);
  assert.equal(sent.body.stream, undefined);
});

test("chatCompletionStream parses SSE chunks split across network boundaries until [DONE]", async () => {
  const chunk1 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { role: "assistant", content: "" }, finish_reason: null }],
  };
  const chunk2 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: { content: "Hel" }, finish_reason: null }],
  };
  const chunk3 = {
    id: "chatcmpl-s",
    object: "chat.completion.chunk",
    created: 1,
    model: "m",
    choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
  };
  const sse =
    `data: ${JSON.stringify(chunk1)}\n\n` +
    `: keep-alive\n\n` +
    `data: ${JSON.stringify(chunk2)}\n\n` +
    `data: ${JSON.stringify(chunk3)}\n\n` +
    `data: [DONE]\n\n`;

  const server = await startServer((record, res) => {
    assert.equal(record.body.stream, true);
    assert.equal(record.headers.accept, "text/event-stream");
    res.writeHead(200, { "content-type": "text/event-stream", "x-ce-job-id": "job-stream" });
    // Split inside the data JSON to exercise the incremental decoder.
    const parts = [sse.slice(0, 17), sse.slice(17, 73), sse.slice(73)];
    for (const part of parts) {
      res.write(part);
    }
    res.end();
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const { meta, events } = await client.chatCompletionStream({
    model: "m",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 8,
  });
  assert.equal(meta.jobId, "job-stream");
  const received = [];
  for await (const chunk of events) {
    received.push(chunk);
  }
  assert.deepEqual(
    received.map((chunk) => chunk.id),
    ["chatcmpl-s", "chatcmpl-s", "chatcmpl-s"],
  );
  assert.equal(received[1].choices[0].delta.content, "Hel");
  assert.equal(received[2].choices[0].finish_reason, "stop");
  assert.equal(received[2].usage.completion_tokens, 2);
});

test("messagesStream yields named events with parsed data", async () => {
  const events = [
    ["message_start", { type: "message_start", message: { id: "msg_s", role: "assistant", content: [] } }],
    ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } }],
    ["message_stop", { type: "message_stop" }],
  ];
  const sse = events.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join("");

  const server = await startServer((record, res) => {
    assert.equal(record.body.stream, true);
    assert.equal(record.headers["anthropic-version"], "2023-06-01");
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(sse);
    res.end();
  });
  servers.push(server);

  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const { events: stream } = await client.messagesStream({
    model: "m",
    max_tokens: 16,
    messages: [{ role: "user", content: "hi" }],
  });
  const received = [];
  for await (const event of stream) {
    received.push(event);
  }
  assert.equal(received.length, 3);
  assert.equal(received[0].event, "message_start");
  assert.equal(received[0].data.type, "message_start");
  assert.equal(received[1].event, "content_block_delta");
  assert.equal(received[1].data.delta.text, "OK");
  assert.equal(received[2].event, "message_stop");
});

test("API errors are mapped to ApiError with status, code and body", async () => {
  const server = await startServer((record, res) => {
    if (record.url === "/v1/chat/completions") {
      if (record.headers.authorization === "Bearer bad") {
        res.writeHead(502, { "content-type": "text/plain" });
        res.end("upstream unavailable");
        return;
      }
      jsonResponse(res, 429, {
        error: { code: "free_tier_exhausted", message: "daily free quota exhausted" },
      });
      return;
    }
    jsonResponse(res, 404, { error: { message: "not found" } });
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });

  await assert.rejects(
    () => client.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.ok(error instanceof MalibuError);
      assert.equal(error.code, "api");
      assert.equal(error.status, 429);
      assert.equal(error.apiCode, "free_tier_exhausted");
      assert.match(error.message, /daily free quota exhausted/);
      assert.match(error.body, /free_tier_exhausted/);
      return true;
    },
  );

  const plainClient = new MalibuClient({ apiKey: "bad", baseUrl: server.url });
  await assert.rejects(
    () => plainClient.chatCompletion({ model: "m", messages: [{ role: "user", content: "hi" }] }),
    (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 502);
      assert.equal(error.apiCode, undefined);
      assert.match(error.message, /upstream unavailable/);
      return true;
    },
  );
});

test("transport failures surface as MalibuError with code http", async () => {
  const client = new MalibuClient({
    apiKey: "k",
    baseUrl: "http://127.0.0.1:1",
    fetch: async () => {
      throw new Error("connection refused");
    },
  });
  await assert.rejects(
    () => client.markets(),
    (error) => {
      assert.ok(error instanceof MalibuError);
      assert.equal(error.code, "http");
      assert.match(error.message, /connection refused/);
      return true;
    },
  );
});

function isTimeout(method, path, timeoutMs) {
  return (error) => {
    assert.ok(error instanceof TimeoutError && error instanceof MalibuError, String(error));
    assert.equal(error.code, "timeout");
    assert.equal(error.name, "TimeoutError");
    assert.equal(error.message, `${method} ${path} timed out after ${timeoutMs} ms`);
    return true;
  };
}

function isAbort(reason) {
  return (error) => {
    assert.ok(error instanceof AbortError && error instanceof MalibuError, String(error));
    assert.equal(error.code, "aborted");
    assert.equal(error.name, "AbortError");
    assert.equal(error.cause, reason);
    return true;
  };
}

const abortListeners = (signal) => getEventListeners(signal, "abort").length;

const chatRequest = { model: "m", messages: [{ role: "user", content: "hi" }] };
const messagesRequest = { ...chatRequest, max_tokens: 16 };

const stalls = {
  "before the headers": () => {},
  "inside the body": (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write("[");
  },
  "by trickling the body": async (res) => {
    res.writeHead(200, { "content-type": "application/json" });
    while (!res.destroyed) {
      res.write(" ");
      await delay(20);
    }
  },
};
for (const [where, stall] of Object.entries(stalls)) {
  test(`timeoutMs ends every non-streaming call when the server stalls ${where}`, { timeout: 5000 }, async () => {
    const server = await startServer((record, res) => stall(res));
    servers.push(server);
    const client = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: 300 });
    await Promise.all([
      assert.rejects(client.markets(), isTimeout("GET", "/v1/exchange/markets", 300)),
      assert.rejects(client.keyRing(), isTimeout("GET", "/v1/exchange/public-keys", 300)),
      assert.rejects(client.wellKnownKeys(), isTimeout("GET", "/v1/exchange/.well-known/keys.json", 300)),
      assert.rejects(client.chatCompletion(chatRequest), isTimeout("POST", "/v1/chat/completions", 300)),
      assert.rejects(client.messages(messagesRequest), isTimeout("POST", "/v1/messages", 300)),
    ]);
  });
}

test("timeoutMs and signal end calls whose error response body stalls", { timeout: 5000 }, async () => {
  const server = await startServer((record, res) => {
    res.writeHead(503);
    res.write("over");
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: 300 });
  const reason = new Error("shutdown");
  const controller = new AbortController();
  setTimeout(() => controller.abort(reason), 100);
  await Promise.all([
    assert.rejects(client.markets(), isTimeout("GET", "/v1/exchange/markets", 300)),
    assert.rejects(client.chatCompletionStream(chatRequest), isTimeout("POST", "/v1/chat/completions", 300)),
    assert.rejects(client.wellKnownKeys({ signal: controller.signal }), isAbort(reason)),
  ]);
});

test("publicKeys shares one time limit with its 404 fallback and closes the 404 body", { timeout: 5000 }, async () => {
  let closed404 = false;
  const server = await startServer(async (record, res) => {
    if (record.url !== "/v1/exchange/public-keys") return;
    await delay(600);
    res.on("close", () => (closed404 = !res.writableFinished));
    res.writeHead(404);
    res.write("not");
  });
  servers.push(server);
  const client = MalibuClient.anonymous({ baseUrl: server.url, timeoutMs: 1000 });
  const start = performance.now();
  await assert.rejects(client.publicKeys(), isTimeout("GET", "/v1/exchange/.well-known/keys.json", 1000));
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 1500, `took ${elapsed} ms`);
  assert.equal(server.requests.length, 2);
  assert.equal(closed404, true);
});

test("publicKeys falls back when a custom fetch has already read the 404 body", async () => {
  const server = await startServer((record, res) => {
    if (record.url === "/v1/exchange/public-keys") jsonResponse(res, 404, {});
    else jsonResponse(res, 200, { keys: [{ kid: "k1", purpose: "receipt", pubkey_b64: vectors.keys.exchange_pub_b64 }] });
  });
  servers.push(server);
  const client = MalibuClient.anonymous({
    baseUrl: server.url,
    fetch: async (url, init) => {
      const response = await fetch(url, init);
      if (!response.ok) await response.text();
      return response;
    },
  });
  assert.equal((await client.publicKeys())[0].kid, "k1");
});

test("a per-call timeoutMs overrides the client's, and null disables it", { timeout: 5000 }, async () => {
  const server = await startServer(async (record, res) => {
    await delay(400);
    jsonResponse(res, 200, record.url === "/v1/exchange/markets" ? [] : sampleChat);
  });
  servers.push(server);
  const short = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: 100 });
  const unlimited = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: null });
  await Promise.all([
    assert.rejects(short.markets(), isTimeout("GET", "/v1/exchange/markets", 100)),
    short.markets({ timeoutMs: null }),
    short.chatCompletion(chatRequest, { timeoutMs: 4000 }),
    unlimited.markets(),
    assert.rejects(unlimited.markets({ timeoutMs: 100 }), isTimeout("GET", "/v1/exchange/markets", 100)),
  ]);
});

test("signal cancels every non-streaming call and is released afterwards", { timeout: 5000 }, async () => {
  let requests = 0;
  let closed = 0;
  const server = await startServer((record, res) => {
    requests += 1;
    res.on("close", () => (closed += 1));
    if (record.method === "GET") return;
    res.writeHead(200);
    res.write("{");
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const controller = new AbortController();
  const { signal } = controller;
  const reason = { why: "user pressed stop" };
  const calls = [
    client.markets({ signal }),
    client.publicKeys({ signal }),
    client.wellKnownKeys({ signal }),
    client.keyRing({ signal }),
    client.chatCompletion(chatRequest, { signal }),
    client.messages(messagesRequest, { signal, timeoutMs: null }),
  ].map((call) => assert.rejects(call, isAbort(reason)));
  while (requests < calls.length) await delay(5);
  await delay(50);
  controller.abort(reason);
  await Promise.all(calls);
  assert.equal(abortListeners(signal), 0);
  while (closed < calls.length) await delay(5);

  await assert.rejects(client.markets({ signal }), isAbort(reason));
  assert.equal(server.requests.length, calls.length, "an aborted signal must not send a request");
});

test("signal cancels a stream, and is released however the stream ends", { timeout: 5000 }, async () => {
  let open = 0;
  const server = await startServer((record, res) => {
    open += 1;
    res.on("close", () => (open -= 1));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"id":"a"}\n\ndata: {"id":"b"}\n\n');
    if (record.body.model === "done") res.write("data: [DONE]\n\n");
    if (record.body.model === "eof") res.end();
    if (record.body.model === "bad") res.write("data: {\n\n");
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url });
  const controller = new AbortController();
  const { signal } = controller;
  const start = async (model) =>
    (await client.chatCompletionStream({ ...chatRequest, model }, { signal })).events;
  const drain = async (events) => {
    const ids = [];
    for await (const chunk of events) ids.push(chunk.id);
    return ids;
  };

  assert.deepEqual(await drain(await start("done")), ["a", "b"]);
  assert.equal(abortListeners(signal), 0, "[DONE]");
  assert.deepEqual(await drain(await start("eof")), ["a", "b"]);
  assert.equal(abortListeners(signal), 0, "end of body");
  await assert.rejects(drain(await start("bad")), (error) => error.code === "json");
  assert.equal(abortListeners(signal), 0, "parse error");
  for await (const chunk of await start("stall")) {
    assert.equal(chunk.id, "a");
    break;
  }
  assert.equal(abortListeners(signal), 0, "break");

  const stop = new AbortController();
  const stopped = await client.chatCompletionStream(chatRequest, { signal: stop.signal });
  for await (const chunk of stopped.events) {
    assert.equal(chunk.id, "a");
    stop.abort();
    break;
  }
  const late = new AbortController();
  const { events } = await client.chatCompletionStream(chatRequest, { signal: late.signal });
  assert.equal((await events.next()).value.id, "a");
  late.abort("late");
  await assert.rejects(events.next(), isAbort("late"));

  const waiting = await start("stall");
  await waiting.next();
  await waiting.next();
  const idle = await start("stall");
  await idle.next();
  await idle.next();
  assert.equal(abortListeners(signal), 2);
  const pending = assert.rejects(waiting.next(), isAbort("stop"));
  controller.abort("stop");
  await pending;
  await assert.rejects(idle.next(), isAbort("stop"));
  assert.equal(abortListeners(signal), 0, "abort");
  while (open > 0) await delay(5);
});

test("timeoutMs ends a stream that stalls before the headers or between chunks", { timeout: 5000 }, async () => {
  const server = await startServer((record, res) => {
    if (record.url === "/v1/messages") return;
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"id":"first"}\n\n');
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: 1000 });
  await assert.rejects(client.messagesStream(messagesRequest), isTimeout("POST", "/v1/messages", 1000));

  const { events } = await client.chatCompletionStream(chatRequest);
  assert.equal((await events.next()).value.id, "first");
  await assert.rejects(events.next(), isTimeout("POST", "/v1/chat/completions", 1000));
});

test("a healthy stream outlives timeoutMs, even when the caller is slow to read it", async () => {
  const server = await startServer(async (record, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (let i = 0; i < 25; i += 1) {
      res.write(`data: {"id":"${i}"}\n\n`);
      await delay(100);
    }
    res.end("data: [DONE]\n\n");
  });
  servers.push(server);
  const client = new MalibuClient({ apiKey: "k", baseUrl: server.url, timeoutMs: 1000 });
  const { events } = await client.chatCompletionStream(chatRequest);
  const ids = [];
  for await (const chunk of events) {
    ids.push(chunk.id);
    if (ids.length === 1) await delay(1200);
  }
  assert.deepEqual(ids, Array.from({ length: 25 }, (_, i) => String(i)));
});

test("a custom fetch gets an abort signal, and is timed out even if it ignores it", { timeout: 5000 }, async () => {
  servers.push(await startServer(() => {})); // The SDK timer alone does not keep the process alive.
  let signal;
  const client = MalibuClient.anonymous({
    timeoutMs: 100,
    fetch: (url, init) => {
      signal = init.signal;
      return new Promise(() => {});
    },
  });
  await assert.rejects(client.markets(), isTimeout("GET", "/v1/exchange/markets", 100));
  assert.equal(signal.aborted, true);
});

test("a stream body that ignores the signal is still timed out", { timeout: 5000 }, async () => {
  servers.push(await startServer(() => {})); // The SDK timer alone does not keep the process alive.
  async function* body() {
    yield 'data: {"id":"x"}\n\n';
    await new Promise(() => {});
  }
  const client = new MalibuClient({
    apiKey: "k",
    timeoutMs: 100,
    fetch: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "", body: body() }),
  });
  const { events } = await client.chatCompletionStream(chatRequest);
  assert.equal((await events.next()).value.id, "x");
  await assert.rejects(events.next(), isTimeout("POST", "/v1/chat/completions", 100));
});

test("leaving a stream early closes a custom fetch body", async () => {
  let closed = false;
  async function* body() {
    try {
      while (true) yield 'data: {"id":"x"}\n\n';
    } finally {
      closed = true;
    }
  }
  const client = new MalibuClient({
    apiKey: "k",
    fetch: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => "", body: body() }),
  });
  const { events } = await client.chatCompletionStream(chatRequest);
  for await (const chunk of events) {
    assert.equal(chunk.id, "x");
    break;
  }
  assert.equal(closed, true);
});

test("an invalid timeoutMs throws RangeError before a request is sent", async () => {
  let fetches = 0;
  const fetch = async () => {
    fetches += 1;
    return { ok: true, status: 200, headers: new Headers(), text: async () => "[]", body: null };
  };
  const client = new MalibuClient({ fetch });
  for (const timeoutMs of [0, -1, NaN, Infinity, 2 ** 31, "1000"]) {
    assert.throws(() => new MalibuClient({ fetch, timeoutMs }), RangeError);
    await assert.rejects(client.markets({ timeoutMs }), RangeError);
    await assert.rejects(client.chatCompletionStream(chatRequest, { timeoutMs }), RangeError);
  }
  assert.equal(fetches, 0);
  await client.markets({ timeoutMs: 2 ** 31 - 1 });
  assert.equal(fetches, 1);
});

test("SseDecoder handles comments, multiline data, CRLF and unterminated events", () => {
  const decoder = new SseDecoder();
  assert.deepEqual(decoder.push(": ping\r\n\r\ndata: line1\r\ndata: line2\r\nid: 7\r\n\r\n"), [
    { data: "line1\nline2", id: "7" },
  ]);
  // An event name without data lines is not dispatched.
  assert.deepEqual(decoder.push("event: ping\n\n"), []);
  // Event type applies to the following event; trailing CR waits for more input.
  assert.deepEqual(decoder.push("event: delta\r"), []);
  assert.deepEqual(decoder.push("\n"), []);
  assert.deepEqual(decoder.push("data: tail\r\n\r\n"), [
    { data: "tail", event: "delta", id: "7" },
  ]);
  assert.deepEqual(decoder.push("data: unterminated"), []);
  assert.deepEqual(decoder.finish(), [{ data: "unterminated", id: "7" }]);
});
