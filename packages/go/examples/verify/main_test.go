package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestRunVerifiesGoldenReceiptOffline runs the example against the first
// golden receipt with a local keys.json, so it never touches the network.
func TestRunVerifiesGoldenReceiptOffline(t *testing.T) {
	raw, err := os.ReadFile("../../../../vectors/receipt-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors struct {
		Keys struct {
			ExchangeKid    string `json:"exchange_kid"`
			ExchangePubB64 string `json:"exchange_pub_b64"`
		} `json:"keys"`
		Receipts []map[string]json.RawMessage `json:"receipts"`
	}
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	keys, _ := json.Marshal(map[string]any{"keys": []map[string]any{{
		"kid": vectors.Keys.ExchangeKid, "purpose": "receipt", "pubkey_b64": vectors.Keys.ExchangePubB64, "status": "active",
	}}})
	keysPath := filepath.Join(dir, "keys.json")
	if err := os.WriteFile(keysPath, keys, 0o600); err != nil {
		t.Fatal(err)
	}
	bundle := vectors.Receipts[0]
	delete(bundle, "name")
	bundleJSON, _ := json.Marshal(bundle)

	var out bytes.Buffer
	if err := run([]string{"-keys", keysPath}, bytes.NewReader(bundleJSON), &out); err != nil {
		t.Fatalf("run: %v", err)
	}
	if !strings.HasPrefix(out.String(), "valid receipt:") {
		t.Fatalf("unexpected output %q", out.String())
	}

	tampered := bytes.Replace(bundleJSON, []byte(`"sig_b64":"`), []byte(`"sig_b64":"A`), 1)
	if bytes.Equal(tampered, bundleJSON) {
		t.Fatal("tamper step did not change the bundle")
	}
	if err := run([]string{"-keys", keysPath}, bytes.NewReader(tampered), &out); err == nil {
		t.Fatal("expected tampered bundle to fail verification")
	}
}
