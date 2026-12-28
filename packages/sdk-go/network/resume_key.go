package network

import (
	"bytes"
	"encoding/json"
	"regexp"
	"sync"
)

const (
	resumeSubprotocol = "gladia-resume"
	resumeKeyMessage  = "resume_key"

	// wsCloseUnauthorized is how the gateway refuses a connection, among others
	// for a missing or wrong resume key. It is always final.
	wsCloseUnauthorized = 4401
)

// subprotocolToken matches what a subprotocol may contain (an RFC 7230 token).
var subprotocolToken = regexp.MustCompile("^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$")

// resumeKeyHolder keeps the resume key of a live session: a secret the gateway
// gives each connection, so that the session URL alone no longer lets someone
// else take the session over.
//
//   - the first connection offers the bare gladia-resume WebSocket subprotocol;
//   - the gateway answers with a resume_key message, a new key on every connection;
//   - a reconnect offers gladia-resume.<key>, with the latest key received.
//
// A server that does not know the subprotocol ignores it. The key stays in
// memory, here only: resume_key messages are never passed on.
type resumeKeyHolder struct {
	mu  sync.Mutex
	key string
}

// subprotocols returns what to offer on the next connection.
func (h *resumeKeyHolder) subprotocols() []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.key == "" {
		return []string{resumeSubprotocol}
	}
	return []string{resumeSubprotocol + "." + h.key}
}

func (h *resumeKeyHolder) clear() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.key = ""
}

// capture keeps the key of a resume_key message. It reports whether data is
// such a message, which must then go no further.
func (h *resumeKeyHolder) capture(data []byte) bool {
	// Cheap check first: every message goes through here.
	if !bytes.Contains(data, []byte(resumeKeyMessage)) {
		return false
	}
	var msg struct {
		Type any             `json:"type"`
		Data json.RawMessage `json:"data"`
	}
	if err := json.Unmarshal(data, &msg); err != nil {
		// Malformed: reporting it would quote its content, so the key with it.
		return bytes.Contains(data, []byte(`"`+resumeKeyMessage+`"`))
	}
	if msg.Type != resumeKeyMessage {
		return false
	}
	var body struct {
		Key string `json:"key"`
	}
	// An unusable key is ignored: the previous one still opens the session.
	if json.Unmarshal(msg.Data, &body) == nil && subprotocolToken.MatchString(body.Key) {
		h.mu.Lock()
		h.key = body.Key
		h.mu.Unlock()
	}
	return true
}
