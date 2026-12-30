// Usage: node drain.mjs <starter dir> <label> <idle|midrequest> <run>
// Stops a real `price` process with SIGTERM while a real `serve` process keeps serving,
// then polls GET /offers.json until it lists no unexpired bid.
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [dir, label, scenario, run] = process.argv.slice(2);
const starter = path.resolve(dir);
const { generateSigningKey, writeSigningKeyFile } = await import(pathToFileURL(path.join(starter, "src/keys.mjs")));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "drain-"));
writeSigningKeyFile(path.join(tmp, "key.pem"), generateSigningKey().privateKeyPem);

let hang = false;
let onHang;
const hung = new Promise((r) => (onHang = r));
const exchange = http.createServer((req, res) => {
  if (hang) return onHang();
  res.end(req.url.includes("standing-demand") ? '{"active":false,"targets":[]}' : "[]");
});
await new Promise((r) => exchange.listen(0, "127.0.0.1", r));

// Shipped template values; only identity, addresses and (midrequest) the poll interval change.
const config = JSON.parse(fs.readFileSync(path.join(starter, "config.example.json"), "utf8"));
Object.assign(config.provider, {
  provider_id: "0194b8c2-1111-7000-8000-000000000001", slug: "myorg", kid: "k1",
  signing_key_path: "./key.pem", manifest_path: "./offers.json",
});
config.offers[0].offer_id = "myorg:model-a";
config.exchange.base_url = `http://127.0.0.1:${exchange.address().port}`;
config.server = { host: "127.0.0.1", port: 0, tls: null, allow_insecure_http: true };
if (scenario === "midrequest") config.pricing_loop.poll_interval_ms = 1000;
fs.writeFileSync(path.join(tmp, "config.json"), JSON.stringify(config));

const cli = (cmd) => spawn(process.execPath, [path.join(starter, "bin/provider-pull-starter.mjs"), cmd, "--config", path.join(tmp, "config.json")]);
const waitFor = (child, re) => new Promise((resolve) => {
  let out = "";
  child.stdout.on("data", (d) => { out += d; const m = out.match(re); if (m) resolve(m); });
});
const price = cli("price");
await waitFor(price, /Wrote /);
if (scenario === "midrequest") { hang = true; await hung; } else await new Promise((r) => setTimeout(r, 1000));
const serve = cli("serve");
const [, url] = await waitFor(serve, /manifest at (\S+)/);
const liveBids = async () => {
  const { bids } = await (await fetch(url)).json();
  return bids.filter((b) => b.issued_at_ms + b.valid_for_ms > Date.now()).length;
};
if ((await liveBids()) !== 1) throw new Error("expected 1 live bid before the stop");

const t0 = performance.now();
let exitMs = null;
const exited = once(price, "exit").then(([code, sig]) => { exitMs = performance.now() - t0; return code ?? sig; });
price.kill("SIGTERM");
while ((await liveBids()) > 0) {
  if (performance.now() - t0 > 330000) throw new Error("bids still live after 330 s");
  await new Promise((r) => setTimeout(r, 5));
}
const liveMs = performance.now() - t0;
const exit = await exited;
console.log(JSON.stringify({ label, scenario, run: Number(run), live_bid_ms_after_sigterm: Math.round(liveMs), price_exit: exit, price_exit_ms: Math.round(exitMs) }));
serve.kill("SIGKILL");
process.exit(0);
