package network

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestHTTPErrorDropsCredentials(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Simulates a proxy or debug server echoing the request credentials.
		w.Header().Set("X-Gladia-Key", r.Header.Get("x-gladia-key"))
		w.Header().Set("Authorization", "secret-bearer")
		w.Header().Set("X-Custom", "visible")
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"message":"bad request","echo":"secret-body"}`))
	}))
	defer srv.Close()

	client, err := NewHTTPClient(HTTPClientConfig{
		BaseURL: srv.URL,
		Headers: map[string]string{"x-gladia-key": "secret-api-key"},
		Retry:   HTTPRetryConfig{MaxAttempts: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = client.Get(context.Background(), "/v2/live")
	var httpErr *HTTPError
	if !errors.As(err, &httpErr) {
		t.Fatalf("expected HTTPError, got %v", err)
	}
	for _, name := range []string{"X-Gladia-Key", "Authorization"} {
		if got := httpErr.ResponseHeader.Get(name); got != "" {
			t.Errorf("%s retained: %q", name, got)
		}
	}
	if got := httpErr.ResponseHeader.Get("X-Custom"); got != "visible" {
		t.Errorf("X-Custom = %q", got)
	}
	if body, ok := httpErr.ResponseBody.(map[string]any); !ok || body["echo"] != "secret-body" {
		t.Errorf("ResponseBody not available for inspection: %v", httpErr.ResponseBody)
	}
	dump, err := json.Marshal(httpErr)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(dump), "secret") {
		t.Errorf("JSON dump reveals credentials or body: %s", dump)
	}
}
