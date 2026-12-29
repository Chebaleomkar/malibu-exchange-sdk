package malibuexchange

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestClientRejectsOversizedResponses(t *testing.T) {
	big := `[{"model_id":"` + strings.Repeat("x", 4096) + `","offer_count":1,"has_free":false}]`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/v1/chat/completions" {
			w.WriteHeader(http.StatusBadGateway)
		}
		fmt.Fprint(w, big)
	}))
	defer server.Close()

	client := &Client{BaseURL: server.URL, HTTPClient: server.Client(), MaxResponseBytes: 1024}

	_, err := client.Markets(context.Background())
	var tooLarge *ResponseTooLargeError
	if !errors.As(err, &tooLarge) {
		t.Fatalf("Markets error = %v, want *ResponseTooLargeError", err)
	}
	if tooLarge.Limit != 1024 || tooLarge.Path != "/v1/exchange/markets" {
		t.Fatalf("unexpected error fields: %+v", tooLarge)
	}
	if !strings.Contains(err.Error(), "1024-byte limit") {
		t.Fatalf("error message %q lacks the limit", err.Error())
	}

	// Error bodies are capped too.
	_, err = client.ChatCompletion(context.Background(), ChatCompletionRequest{Model: "m"}, nil)
	if !errors.As(err, &tooLarge) {
		t.Fatalf("ChatCompletion error = %v, want *ResponseTooLargeError", err)
	}

	// The same body fits under a larger cap.
	client.MaxResponseBytes = int64(len(big))
	markets, err := client.Markets(context.Background())
	if err != nil {
		t.Fatalf("Markets under cap: %v", err)
	}
	if len(markets) != 1 {
		t.Fatalf("got %d markets, want 1", len(markets))
	}
}

func TestReadLimitedBoundaries(t *testing.T) {
	data, err := readLimited(strings.NewReader("abcd"), 4, "/p")
	if err != nil || string(data) != "abcd" {
		t.Fatalf("exact-size body: data=%q err=%v", data, err)
	}
	if _, err := readLimited(strings.NewReader("abcde"), 4, "/p"); err == nil {
		t.Fatal("expected error for body one byte over the limit")
	}
	if (&Client{}).maxResponseBytes() != DefaultMaxResponseBytes {
		t.Fatal("zero MaxResponseBytes should use the default")
	}
}
