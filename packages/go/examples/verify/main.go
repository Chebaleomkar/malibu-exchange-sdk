// Command verify checks a Malibu Exchange receipt bundle offline.
//
// It fetches the public key ring from GET /v1/exchange/.well-known/keys.json
// (no API key needed) or reads it from -keys, then verifies the bundle's
// Ed25519 signatures, key windows, core_sha256 binding and arithmetic without
// any further network access.
//
//	go run ./examples/verify -bundle receipt-bundle.json
//	go run ./examples/verify -bundle receipt-bundle.json -keys keys.json   # fully offline
package main

import (
	"context"
	"flag"
	"fmt"
	"io"
	"os"
	"time"

	malibuexchange "github.com/MalibuAI/malibu-exchange-sdk/packages/go"
)

func main() {
	if err := run(os.Args[1:], os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "verify:", err)
		os.Exit(1)
	}
}

func run(args []string, stdin io.Reader, stdout io.Writer) error {
	flags := flag.NewFlagSet("verify", flag.ContinueOnError)
	bundlePath := flags.String("bundle", "-", `receipt bundle JSON {"core_env","buyer_env","provider_env"} ("-" = stdin)`)
	keysPath := flags.String("keys", "", "keys.json to verify fully offline (default: fetch the live key ring)")
	baseURL := flags.String("base-url", malibuexchange.DefaultBaseURL, "exchange API root used to fetch keys")
	refTimeMS := flags.Int64("ref-time-ms", 0, "reference time for key validity windows (default: now)")
	if err := flags.Parse(args); err != nil {
		return err
	}

	var bundleJSON []byte
	var err error
	if *bundlePath == "-" {
		bundleJSON, err = io.ReadAll(io.LimitReader(stdin, 1<<20))
	} else {
		bundleJSON, err = os.ReadFile(*bundlePath)
	}
	if err != nil {
		return fmt.Errorf("read bundle: %w", err)
	}

	var ring *malibuexchange.KeyRing
	if *keysPath != "" {
		keysJSON, err := os.ReadFile(*keysPath)
		if err != nil {
			return fmt.Errorf("read keys: %w", err)
		}
		if ring, err = malibuexchange.ParseKeyRing(keysJSON); err != nil {
			return fmt.Errorf("parse keys: %w", err)
		}
	} else {
		client := malibuexchange.NewClient("") // public endpoint: no API key
		client.BaseURL = *baseURL
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if ring, err = client.KeyRing(ctx); err != nil {
			return fmt.Errorf("fetch keys: %w", err)
		}
	}

	ref := *refTimeMS
	if ref == 0 {
		ref = time.Now().UnixMilli()
	}
	verified, err := malibuexchange.VerifyReceiptBundleJSON(ring, bundleJSON, ref)
	if err != nil {
		return fmt.Errorf("invalid receipt (%s): %w", malibuexchange.ErrorCode(err), err)
	}
	fmt.Fprintf(stdout, "valid receipt: job %s, buyer debit %d nanos, core_sha256 %s\n",
		verified.Core.JobID, verified.Core.Charge.BuyerDebitNanos, verified.CoreSHA256)
	return nil
}
