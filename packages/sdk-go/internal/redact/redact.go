// Package redact keeps credentials out of printed values and retained errors.
package redact

import "strings"

// Placeholder replaces a credential in printed values.
const Placeholder = "[REDACTED]"

// IsSensitiveHeader reports whether the header carries credentials (case-insensitive).
func IsSensitiveHeader(name string) bool {
	switch strings.ToLower(name) {
	case "x-gladia-key", "authorization", "cookie":
		return true
	default:
		return false
	}
}

// Secret returns Placeholder, or "" when s is empty so that a missing key stays visible.
func Secret(s string) string {
	if s == "" {
		return ""
	}
	return Placeholder
}

// Headers returns a copy of headers with credential values replaced.
func Headers(headers map[string]string) map[string]string {
	if headers == nil {
		return nil
	}
	out := make(map[string]string, len(headers))
	for name, value := range headers {
		if IsSensitiveHeader(name) {
			value = Secret(value)
		}
		out[name] = value
	}
	return out
}
