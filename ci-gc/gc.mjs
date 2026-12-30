// Does a stalled request still time out when GC runs while a shutdown signal is attached?
import fs from "node:fs"; import http from "node:http"; import os from "node:os"; import path from "node:path";
const S = "../examples/provider-pull-starter/src/";
const { priceOnce, createPricingState } = await import(S + process.argv[2]);
const config = { exchange: {}, offers: [] };
let hung = 0;
for (const stall of ["headers", "body"]) for (let i = 0; i < 5; i++) {
  const server = http.createServer((q, r) => { if (stall === "body") r.write("{"); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  config.exchange.base_url = `http://127.0.0.1:${server.address().port}`;
  const gc = setInterval(() => globalThis.gc(), 50);
  const t0 = Date.now();
  const out = await Promise.race([
    priceOnce({ config, signingKeyPath: "x", manifestPath: "x", state: createPricingState(), requestTimeoutMs: 500, signal: new AbortController().signal }).then(() => "resolved", (e) => e.name),
    new Promise((r) => setTimeout(r, 3000, "HUNG")),
  ]);
  clearInterval(gc); if (out === "HUNG") hung++;
  console.log(process.version, process.argv[2], stall, out, Date.now() - t0 + "ms");
  server.closeAllConnections(); server.close();
}
console.log(`RESULT ${process.version} ${process.argv[2]} hung ${hung}/10`);
process.exit(0);
