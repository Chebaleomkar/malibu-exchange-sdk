# Ed25519 Receipt Verification Specification

Every settled request on Malibu Exchange produces detached Ed25519-signed JSON envelopes. Anyone can verify receipts offline using only the public keys served at:

```text
GET https://exchange.malibu.tech/v1/exchange/.well-known/keys.json
```

## 1. Strict Base64url Decoding (RFC 4648 Section 5)

All `raw_jcs_b64`, `sig_b64`, and raw public key fields use unpadded base64url. Verifiers MUST reject:
- Any padding character (`=`)
- Characters outside `[A-Za-z0-9_-]`
- Inputs where `len % 4 == 1`
- Non-canonical trailing bits (re-encoding the decoded bytes as unpadded base64url must match the input string exactly)

Decoded Ed25519 public keys must be exactly 32 bytes. Decoded Ed25519 signatures must be exactly 64 bytes.

## 2. Signing Preimage

For detached envelopes (`ce-receipt-core/v1`, `ce-receipt-buyer/v1`, `ce-receipt-provider/v1`, `ce-receipt-adjustment/v1`):

```text
message = UTF8(schema + "\n") || raw_jcs_bytes
```

Verify `Ed25519.verify(public_key, message, sig_bytes)` directly over `raw_jcs_bytes` before parsing JSON.

For embedded signed bids (`ce-bid/v1`): remove the `signing` field, serialize the remaining object with canonical JCS, and verify over:

```text
message = UTF8("ce-bid/v1\n") || canonical_jcs_bytes
```

## 3. Canonical JSON (JCS) Requirements

After signature verification, decode `raw_jcs_bytes` strictly as UTF-8 (fatal on invalid UTF-8) and parse as a JSON object. Verifiers MUST confirm:
- Root value is a plain JSON object
- `exchange_sig` does not appear inside the signed payload
- Numbers are safe non-negative integers (`0 <= n <= 2^53 - 1`)
- Strings contain no unpaired UTF-16 surrogates
- Keys are sorted lexicographically by UTF-16 code unit order
- Re-serializing the parsed object produces the exact `raw_jcs_bytes` byte-for-byte

## 4. Key Validity Windows

When verifying against live keys from `/v1/exchange/.well-known/keys.json` at reference timestamp `ref_time_ms`:
- Reject keys where `status == "compromised"` or `compromised_at_ms != null`
- Reject if `not_before_ms` is set and `ref_time_ms < not_before_ms`
- Reject if `not_after_ms` is set and `ref_time_ms > not_after_ms`
- Reject if `revoked_at_ms` is set and `ref_time_ms >= revoked_at_ms`

## 5. Receipt Bundle Binding & Arithmetic Checks

A receipt bundle carries three detached envelopes signed by the exchange key:
- `core_env` (`ce-receipt-core/v1`)
- `buyer_env` (`ce-receipt-buyer/v1`)
- `provider_env` (`ce-receipt-provider/v1`)

Verifiers MUST enforce:
1. `buyer.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
2. `provider.core_sha256 == hex(SHA256(core_raw_jcs_bytes))`
3. Core split sum equals `core.charge.raw_supplier_nanos`:
   `input_nanos + cache_read_nanos + cache_write_short_nanos + cache_write_long_nanos + output_nanos + fixed_fee_nanos == raw_supplier_nanos`
4. Buyer display sum plus rounding equals `buyer_price.total_nanos` and matches `core.charge.buyer_debit_nanos`:
   `input_display_nanos + cache_read_display_nanos + cache_write_short_display_nanos + cache_write_long_display_nanos + output_display_nanos + fixed_fee_display_nanos + fee_rounding_nanos == total_nanos == buyer_debit_nanos`
5. `buyer_price.total_nanos <= buyer.authorized_nanos`
6. Role isolation: `core` omits `buyer_account_id` and `tag`; `buyer` omits `upstream_offer_id`, `sub_provider_slug`, and `upstream_fee_bps_included`.

## SDK Implementations

Each SDK implements every rule above and is tested against the reference vectors.

| Language | Location | Entry point |
| --- | --- | --- |
| TypeScript | `packages/ts` | `verifyReceiptBundle(ring, bundle, refTimeMs)` |
| Python | `packages/python` | `verify_receipt_bundle(ring, bundle, ref_time_ms)` |
| Rust | `crates/malibu-exchange-rs` | `verify_receipt_bundle(&ring, &bundle, ref_time_ms)`, CLI `malibu-verify-receipt` |
| Go | `packages/go` | `VerifyReceiptBundleJSON(ring, bundleJSON, refTimeMS)` |

Go, with the live key ring from `GET /v1/exchange/.well-known/keys.json` (no API key):

```go
client := malibuexchange.NewClient("") // public endpoint
ring, err := client.KeyRing(ctx)
if err != nil {
	return err
}
verified, err := malibuexchange.VerifyReceiptBundleJSON(ring, bundleJSON, time.Now().UnixMilli())
if err != nil {
	return fmt.Errorf("invalid receipt (%s): %w", malibuexchange.ErrorCode(err), err)
}
fmt.Println(verified.Core.JobID, verified.Core.Charge.BuyerDebitNanos)
```

Runnable: `cd packages/go && go run ./examples/verify -bundle receipt-bundle.json` (add `-keys keys.json` to skip the key fetch).

## Reference Test Vectors

Run `node vectors/verify_vectors.mjs` to validate all schemas and arithmetic rules against `vectors/receipt-v1.json`.
