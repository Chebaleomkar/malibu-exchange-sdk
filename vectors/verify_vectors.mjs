import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixturePath = path.join(__dirname, "receipt-v1.json");
const bundle = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const utf8Fatal = new TextDecoder("utf-8", { fatal: true });

function b64urlDecode(s) {
  assert.equal(typeof s, "string");
  assert.match(s, /^[A-Za-z0-9_-]*$/, `invalid base64url char in ${s}`);
  assert.equal(s.includes("="), false, "padding forbidden in rawurl_b64");
  assert.notEqual(s.length % 4, 1, `invalid base64url length in ${s}`);
  const pad = s.length % 4 === 0 ? "" : "=".repeat(4 - (s.length % 4));
  const buf = Buffer.from(s + pad, "base64url");
  assert.equal(buf.toString("base64url"), s, `non-canonical trailing bits in ${s}`);
  return buf;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function ed25519KeyFromRaw(rawPub) {
  assert.equal(rawPub.length, 32);
  const spkiPrefix = Buffer.from("302a300506032b6570032100", "hex");
  return crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, rawPub]),
    format: "der",
    type: "spki",
  });
}

function assertNoLoneSurrogates(s) {
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      assert.ok(i + 1 < s.length, "unpaired high surrogate");
      const next = s.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, "invalid low surrogate");
      i++;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      assert.fail("unpaired low surrogate");
    }
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function canonicalizeJCS(val) {
  if (val === null || typeof val === "boolean") return JSON.stringify(val);
  if (typeof val === "number") {
    assert.ok(Number.isInteger(val) && val >= 0 && val <= Number.MAX_SAFE_INTEGER, `unsafe int ${val}`);
    return String(val);
  }
  if (typeof val === "string") {
    assertNoLoneSurrogates(val);
    return JSON.stringify(val);
  }
  if (Array.isArray(val)) return "[" + val.map(canonicalizeJCS).join(",") + "]";
  const keys = Object.keys(val).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return "{" + keys.map((k) => `${canonicalizeJCS(k)}:${canonicalizeJCS(val[k])}`).join(",") + "}";
}

function verifyDetachedEnvelope(pubKeyObj, env, expectedSchema) {
  assert.equal(env.schema, expectedSchema);
  assert.ok(env.kid.length > 0);
  const rawBytes = b64urlDecode(env.raw_jcs_b64);
  const sigBytes = b64urlDecode(env.sig_b64);
  assert.equal(sigBytes.length, 64);
  const msg = Buffer.concat([Buffer.from(`${env.schema}\n`, "utf8"), rawBytes]);
  assert.ok(crypto.verify(null, msg, pubKeyObj, sigBytes), `Ed25519 verify failed for ${env.schema}`);
  const text = utf8Fatal.decode(rawBytes);
  const parsed = JSON.parse(text);
  assert.ok(isPlainObject(parsed), `${env.schema} root must be a plain object`);
  assert.equal(Object.hasOwn(parsed, "exchange_sig"), false, "exchange_sig forbidden inside JCS");
  assert.ok(Buffer.from(canonicalizeJCS(parsed), "utf8").equals(rawBytes), "non-canonical JCS bytes");
  return { rawBytes, parsed };
}

const exPub = ed25519KeyFromRaw(b64urlDecode(bundle.keys.exchange_pub_b64));
const provPub = ed25519KeyFromRaw(b64urlDecode(bundle.keys.provider_pub_b64));

// 1. Verify signed bids (embedded Ed25519 over canonical JCS without signing)
for (const key of ["bid_spot", "bid_promo", "bid_hosted"]) {
  const bid = { ...bundle[key] };
  const sigObj = bid.signing;
  delete bid.signing;
  const unsigned = Buffer.from(canonicalizeJCS(bid), "utf8");
  const msg = Buffer.concat([Buffer.from("ce-bid/v1\n", "utf8"), unsigned]);
  assert.ok(crypto.verify(null, msg, provPub, b64urlDecode(sigObj.sig_b64)), `${key} verify failed`);
}

// 2. Verify all detached receipt envelopes, binding, isolation, and arithmetic
const seenByName = new Map();
for (const rc of bundle.receipts) {
  const core = verifyDetachedEnvelope(exPub, rc.core_env, "ce-receipt-core/v1");
  const coreHash = sha256Hex(core.rawBytes);
  const buyer = verifyDetachedEnvelope(exPub, rc.buyer_env, "ce-receipt-buyer/v1");
  const prov = verifyDetachedEnvelope(exPub, rc.provider_env, "ce-receipt-provider/v1");

  assert.equal(buyer.parsed.core_sha256, coreHash);
  assert.equal(prov.parsed.core_sha256, coreHash);
  assert.equal(Object.hasOwn(core.parsed, "buyer_account_id"), false);
  assert.equal(Object.hasOwn(core.parsed, "tag"), false);
  assert.equal(Object.hasOwn(buyer.parsed, "upstream_offer_id"), false);
  assert.equal(Object.hasOwn(buyer.parsed, "sub_provider_slug"), false);
  assert.equal(Object.hasOwn(buyer.parsed, "upstream_fee_bps_included"), false);

  const sp = core.parsed.split;
  const splitSum =
    sp.input_nanos +
    sp.cache_read_nanos +
    sp.cache_write_short_nanos +
    sp.cache_write_long_nanos +
    sp.output_nanos +
    sp.fixed_fee_nanos;
  assert.equal(splitSum, core.parsed.charge.raw_supplier_nanos, `${rc.name} split sum mismatch`);

  const bp = buyer.parsed.buyer_price;
  const compSum =
    bp.input_display_nanos +
    bp.cache_read_display_nanos +
    bp.cache_write_short_display_nanos +
    bp.cache_write_long_display_nanos +
    bp.output_display_nanos +
    bp.fixed_fee_display_nanos;
  assert.equal(compSum + bp.fee_rounding_nanos, bp.total_nanos, `${rc.name} display sum mismatch`);
  assert.equal(bp.total_nanos, core.parsed.charge.buyer_debit_nanos, `${rc.name} total mismatch`);
  assert.ok(bp.total_nanos <= buyer.parsed.authorized_nanos, `${rc.name} total > authorized`);
  seenByName.set(rc.name, { core: core.parsed, buyer: buyer.parsed });
}

assert.equal(seenByName.get("vector1_settled").core.charge.buyer_debit_nanos, 237300);
assert.equal(seenByName.get("vector3_rounding").core.charge.buyer_debit_nanos, 238605);
assert.equal(seenByName.get("vector3_rounding").buyer.buyer_price.fee_rounding_nanos, 2);
assert.equal(seenByName.get("inclusive_reasoning_clamped").core.usage.clamped_reasoning_output_tokens, 1192);
assert.equal(seenByName.get("additive_reasoning_clamped").core.usage.clamped_reasoning_output_tokens, 2048);
assert.equal(seenByName.get("cap_held_overflow").core.charge.cap_held_nanos, 38605);
assert.equal(seenByName.get("promo_zero").core.offer_id, "acme-gpu:example-model-v1-free");
assert.equal(seenByName.get("promo_zero").core.charge.buyer_debit_nanos, 0);
assert.equal(seenByName.get("waived_zero_cost").core.charge.funding_source, "WAIVED");
assert.equal(seenByName.get("waived_zero_cost").core.split.input_nanos, 0);
assert.equal(seenByName.get("exchange_funded_restart").core.charge.funding_source, "EXCHANGE_FUNDED");
assert.equal(seenByName.get("exchange_funded_restart").core.charge.fee_nanos, 0);

// 3. Verify all adjustment envelopes cover distinct IDs and directions
const adjIDs = new Set();
const adjDirs = new Set();
for (const env of bundle.adjustments) {
  const { parsed } = verifyDetachedEnvelope(exPub, env, "ce-receipt-adjustment/v1");
  assert.equal(adjIDs.has(parsed.adjustment_id), false, "duplicate adjustment_id");
  adjIDs.add(parsed.adjustment_id);
  adjDirs.add(parsed.direction);
}
assert.equal(adjIDs.size, 3);
assert.deepEqual([...adjDirs].sort(), ["clawback_provider", "credit_buyer", "credit_provider"]);

console.log(`VECTORS_OK bids=3 receipts=${bundle.receipts.length} adjustments=${bundle.adjustments.length}`);
