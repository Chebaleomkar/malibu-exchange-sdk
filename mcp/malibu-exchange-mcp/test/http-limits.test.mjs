import assert from "node:assert/strict";
import http from "node:http";
import { test } from "node:test";

import {
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_TIMEOUT_MS,
  ResponseTooLargeError,
  TimeoutError,
  getJson,
  parsePositiveInt,
} from "../dist/mcp/malibu-exchange-mcp/src/http.js";
import { createServer as createMcpServer } from "../dist/mcp/malibu-exchange-mcp/src/server.js";

async function withServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}

test("defaults are 15s timeout and 4 MiB response cap", () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 15_000);
  assert.equal(DEFAULT_MAX_RESPONSE_BYTES, 4 * 1024 * 1024);
});

test("parsePositiveInt accepts positive integers only", () => {
  assert.equal(parsePositiveInt("2500"), 2500);
  assert.equal(parsePositiveInt(" 10 "), 10);
  assert.equal(parsePositiveInt(undefined), undefined);
  assert.equal(parsePositiveInt("0"), undefined);
  assert.equal(parsePositiveInt("-5"), undefined);
  assert.equal(parsePositiveInt("1.5"), undefined);
  assert.equal(parsePositiveInt("abc"), undefined);
});

test("a server that never responds fails with a timeout error", async () => {
  await withServer(
    () => {
      // Never respond.
    },
    async (baseUrl) => {
      const started = Date.now();
      await assert.rejects(
        getJson(baseUrl, "/v1/exchange/markets", undefined, { timeoutMs: 200 }),
        (error) => error instanceof TimeoutError && /timed out after 200 ms/.test(error.message),
      );
      assert.ok(Date.now() - started < 5000, "timeout should fire promptly");
    },
  );
});

test("a body that stalls mid-stream also times out", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.write("[");
      // Never finish the body.
    },
    async (baseUrl) => {
      await assert.rejects(
        getJson(baseUrl, "/v1/exchange/markets", undefined, { timeoutMs: 200 }),
        TimeoutError,
      );
    },
  );
});

test("a fetch implementation that ignores the abort signal still times out", async () => {
  const hangingFetch = () => new Promise(() => {});
  await assert.rejects(
    getJson("http://example.invalid", "/x", hangingFetch, { timeoutMs: 50 }),
    TimeoutError,
  );
});

test("oversized responses with a Content-Length are rejected", async () => {
  const body = JSON.stringify("x".repeat(2048));
  await withServer(
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) });
      res.end(body);
    },
    async (baseUrl) => {
      await assert.rejects(
        getJson(baseUrl, "/v1/exchange/markets", undefined, { maxResponseBytes: 1024 }),
        (error) => error instanceof ResponseTooLargeError && /1024-byte limit/.test(error.message),
      );
    },
  );
});

test("oversized chunked responses without Content-Length are rejected while streaming", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      const chunk = "x".repeat(512);
      res.write('"');
      for (let i = 0; i < 16; i += 1) res.write(chunk);
      res.end('"');
    },
    async (baseUrl) => {
      await assert.rejects(
        getJson(baseUrl, "/v1/exchange/markets", undefined, { maxResponseBytes: 1024 }),
        ResponseTooLargeError,
      );
    },
  );
});

test("oversized bodies are rejected for fetch implementations without a stream", async () => {
  const fakeFetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify("y".repeat(100)) });
  await assert.rejects(getJson("http://example.invalid", "/x", fakeFetch, { maxResponseBytes: 10 }), ResponseTooLargeError);
});

test("responses within the cap still parse", async () => {
  await withServer(
    (req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify([{ model_id: "m" }]));
    },
    async (baseUrl) => {
      const data = await getJson(baseUrl, "/v1/exchange/markets", undefined, { maxResponseBytes: 1024, timeoutMs: 2000 });
      assert.deepEqual(data, [{ model_id: "m" }]);
    },
  );
});

test("MCP tools surface timeouts and oversized responses as tool errors", async () => {
  await withServer(
    (req, res) => {
      if (req.url.startsWith("/v1/exchange/markets")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(["z".repeat(4096)]));
      }
      // standing-demand never responds
    },
    async (baseUrl) => {
      const server = createMcpServer({ baseUrl, timeoutMs: 200, maxResponseBytes: 1024 });
      const call = (name) =>
        server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } });
      const large = await call("list_markets");
      assert.equal(large.result.isError, true);
      assert.match(large.result.content[0].text, /exceeds the 1024-byte limit/);
      const slow = await call("get_standing_demand");
      assert.equal(slow.result.isError, true);
      assert.match(slow.result.content[0].text, /timed out after 200 ms/);
    },
  );
});
