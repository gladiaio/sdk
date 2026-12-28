package live

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/gladiaio/sdk/packages/sdk-go/clientoptions"
)

const resumeAsk = "gladia-resume"

// resumeServer records the subprotocol offered by each connection. serve runs
// once per connection (numbered from 0); returning drops it abruptly.
type resumeServer struct {
	srv    *httptest.Server
	mu     sync.Mutex
	offers []string
}

func newResumeServer(t *testing.T, echo bool, serve func(n int, conn *websocket.Conn)) *resumeServer {
	t.Helper()
	rs := &resumeServer{}
	rs.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		offered := r.Header.Get("Sec-WebSocket-Protocol")
		var opts websocket.AcceptOptions
		if echo && offered != "" {
			opts.Subprotocols = []string{offered}
		}
		conn, err := websocket.Accept(w, r, &opts)
		if err != nil {
			return
		}
		defer conn.CloseNow()
		rs.mu.Lock()
		n := len(rs.offers)
		rs.offers = append(rs.offers, offered)
		rs.mu.Unlock()
		serve(n, conn)
	}))
	t.Cleanup(rs.srv.Close)
	return rs
}

func (rs *resumeServer) offered() []string {
	rs.mu.Lock()
	defer rs.mu.Unlock()
	return append([]string(nil), rs.offers...)
}

func sendText(conn *websocket.Conn, text string) {
	_ = conn.Write(context.Background(), websocket.MessageText, []byte(text))
}

func sendKey(conn *websocket.Conn, key string) {
	sendText(conn, fmt.Sprintf(`{"type":"resume_key","session_id":"sess-1","data":{"key":%q}}`, key))
}

// recorder collects everything a user can see from the session handlers.
type recorder struct {
	mu   sync.Mutex
	seen []string
}

func (r *recorder) add(format string, args ...any) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.seen = append(r.seen, fmt.Sprintf(format, args...))
}

func (r *recorder) all() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return strings.Join(r.seen, "\n")
}

func (r *recorder) handlers() SessionHandlers {
	return SessionHandlers{
		OnMessage: func(m map[string]any) { r.add("message %v", m) },
		OnError:   func(err error) { r.add("error %v", err) },
		OnEnding:  func(code int, reason string) { r.add("ending %d %s", code, reason) },
		OnEnded:   func(code int, reason string) { r.add("ended %d %s", code, reason) },
	}
}

// connectResume goes through the public client, so it also checks the opt-in.
func connectResume(t *testing.T, rs *resumeServer, closeCodes []clientoptions.StatusCodeMatcher, h SessionHandlers) *Session {
	t.Helper()
	opts := clientoptions.Default()
	opts.APIURL = rs.srv.URL
	opts.WSRetry.Delay = func(int) time.Duration { return time.Millisecond }
	if closeCodes != nil {
		opts.WSRetry.CloseCodes = closeCodes
	}
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	s, err := client.ConnectSession(ConnectSessionOptions{
		ID: "sess-1", URL: "ws" + strings.TrimPrefix(rs.srv.URL, "http"),
	}, h)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.EndSession)
	return s
}

func assertOffers(t *testing.T, rs *resumeServer, want ...string) {
	t.Helper()
	if got := rs.offered(); !reflect.DeepEqual(got, want) {
		t.Fatalf("offered %q, want %q", got, want)
	}
}

func TestResumeKeyRotatesAndNeverReachesTheUser(t *testing.T) {
	rec := &recorder{}
	rs := newResumeServer(t, true, func(n int, conn *websocket.Conn) {
		switch n {
		case 0:
			sendKey(conn, "secret-1")
			sendText(conn, `{"type":"transcript","data":{"n":0}}`)
		case 1:
			sendKey(conn, "secret-2")
		case 2: // dropped before the new key: the one presented is still valid
		case 3: // unusable or malformed keys are ignored, and not quoted in errors
			sendText(conn, `{"type":"resume_key","data":{"key":"secret bad"}}`)
			sendText(conn, `{"type":"resume_key","data":{"key":42}}`)
			sendText(conn, `{"type":"resume_key"}`)
			sendText(conn, `{"type":"resume_key","data":{"key":"secret-cut`)
		default:
			_ = conn.Close(websocket.StatusNormalClosure, "")
		}
	})
	waitEnded(t, connectResume(t, rs, nil, rec.handlers()))

	assertOffers(t, rs, resumeAsk, resumeAsk+".secret-1", resumeAsk+".secret-2",
		resumeAsk+".secret-2", resumeAsk+".secret-2")
	seen := rec.all()
	if strings.Contains(seen, "secret") || strings.Contains(seen, "resume_key") || strings.Contains(seen, "error") {
		t.Errorf("the key or its message reached the user: %s", seen)
	}
	if !strings.Contains(seen, "transcript") {
		t.Errorf("other messages must still be delivered: %s", seen)
	}
}

func TestResumeAsksAgainWhenNoKeyWasReceived(t *testing.T) {
	// echo=false: a server that does not know the subprotocol.
	for _, echo := range []bool{true, false} {
		t.Run(fmt.Sprintf("echo=%v", echo), func(t *testing.T) {
			rs := newResumeServer(t, echo, func(n int, conn *websocket.Conn) {
				if n == 1 {
					_ = conn.Close(websocket.StatusNormalClosure, "")
				}
			})
			rec := &recorder{}
			waitEnded(t, connectResume(t, rs, nil, rec.handlers()))
			assertOffers(t, rs, resumeAsk, resumeAsk)
			if strings.Contains(rec.all(), "error") {
				t.Errorf("unexpected error: %s", rec.all())
			}
		})
	}
}

func TestResumeRefusalIsFinalWhateverTheRetryOptions(t *testing.T) {
	rs := newResumeServer(t, true, func(n int, conn *websocket.Conn) {
		if n == 0 {
			sendKey(conn, "secret-1")
			return
		}
		_ = conn.Close(4401, "Invalid resume key")
	})
	rec := &recorder{}
	s := connectResume(t, rs, []clientoptions.StatusCodeMatcher{{Start: 1002, End: 4999}}, rec.handlers())
	waitEnded(t, s)
	time.Sleep(50 * time.Millisecond) // a retry would come after a 1 ms delay
	assertOffers(t, rs, resumeAsk, resumeAsk+".secret-1")
	if !strings.Contains(rec.all(), "ended 4401") {
		t.Errorf("missing the close code: %s", rec.all())
	}
}

func TestResumeKeysAreNotSharedBetweenSessions(t *testing.T) {
	rs := newResumeServer(t, true, func(_ int, conn *websocket.Conn) {
		sendKey(conn, "secret-1")
		<-conn.CloseRead(context.Background()).Done()
	})
	opts := clientoptions.Default()
	opts.APIURL = rs.srv.URL
	client, err := NewClient(opts)
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"a", "b"} {
		s, err := client.ConnectSession(ConnectSessionOptions{ID: id, URL: "ws" + strings.TrimPrefix(rs.srv.URL, "http")}, SessionHandlers{})
		if err != nil {
			t.Fatal(err)
		}
		waitConnected(t, s)
		defer s.EndSession()
	}
	eventually(t, "both connections", func() bool { return len(rs.offered()) == 2 })
	assertOffers(t, rs, resumeAsk, resumeAsk)
}
