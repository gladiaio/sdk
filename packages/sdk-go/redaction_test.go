package gladia_test

import (
	"bytes"
	"fmt"
	"log/slog"
	"strings"
	"testing"

	gladia "github.com/gladiaio/sdk/packages/sdk-go"
	"github.com/gladiaio/sdk/packages/sdk-go/network"
)

const (
	testKey    = "secret-api-key"
	testBearer = "secret-bearer"
)

func TestPrintingNeverRevealsCredentials(t *testing.T) {
	opts := gladia.ClientOptions{
		APIKey:      testKey,
		APIURL:      "https://api.gladia.io",
		HTTPHeaders: map[string]string{"Authorization": testBearer, "X-Custom": "visible"},
	}
	client, err := gladia.NewClient(&opts)
	if err != nil {
		t.Fatal(err)
	}
	live, err := client.LiveV2(nil)
	if err != nil {
		t.Fatal(err)
	}
	pre, err := client.PreRecordedV2(nil)
	if err != nil {
		t.Fatal(err)
	}
	headers := map[string]string{"x-gladia-key": testKey, "Authorization": testBearer}
	httpCfg := network.HTTPClientConfig{BaseURL: "https://api.gladia.io", Headers: headers}
	httpClient, err := network.NewHTTPClient(httpCfg)
	if err != nil {
		t.Fatal(err)
	}
	wsCfg := network.WebSocketClientConfig{BaseURL: "wss://api.gladia.io", Headers: headers}
	wsClient, err := network.NewWebSocketClient(wsCfg)
	if err != nil {
		t.Fatal(err)
	}
	wsSession, err := wsClient.CreateSession("/v2/live?token=" + testKey)
	if err != nil {
		t.Fatal(err)
	}

	values := map[string]any{
		"options":            opts,
		"*options":           &opts,
		"client":             *client,
		"*client":            client,
		"live":               *live,
		"*live":              live,
		"prerecorded":        *pre,
		"*prerecorded":       pre,
		"http config":        httpCfg,
		"*http config":       &httpCfg,
		"http client":        *httpClient,
		"*http client":       httpClient,
		"ws config":          wsCfg,
		"*ws config":         &wsCfg,
		"ws client":          *wsClient,
		"*ws client":         wsClient,
		"*ws session":        wsSession,
		"options in a slice": []gladia.ClientOptions{opts},
	}
	for name, value := range values {
		for _, verb := range []string{"%v", "%+v", "%#v", "%s", "%q", "%d", "%x"} {
			assertNoCredentials(t, name+" "+verb, fmt.Sprintf(verb, value))
		}
		var text, json bytes.Buffer
		slog.New(slog.NewTextHandler(&text, nil)).Info("m", "value", value)
		slog.New(slog.NewJSONHandler(&json, nil)).Info("m", "value", value)
		assertNoCredentials(t, name+" slog text", text.String())
		assertNoCredentials(t, name+" slog json", json.String())
	}

	// Redaction works on a copy and keeps the rest of the options readable.
	if opts.APIKey != testKey || opts.HTTPHeaders["Authorization"] != testBearer {
		t.Fatal("printing modified the options")
	}
	printed := fmt.Sprintf("%+v", opts)
	for _, want := range []string{"APIKey:[REDACTED]", "Authorization:[REDACTED]", "X-Custom:visible", "APIURL:https://api.gladia.io"} {
		if !strings.Contains(printed, want) {
			t.Errorf("missing %q in %s", want, printed)
		}
	}
}

func assertNoCredentials(t *testing.T, name, out string) {
	t.Helper()
	for _, secret := range []string{testKey, testBearer} {
		if strings.Contains(out, secret) || strings.Contains(out, fmt.Sprintf("%x", secret)) {
			t.Errorf("%s reveals %q: %s", name, secret, out)
		}
	}
}
