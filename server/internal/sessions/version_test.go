package sessions_test

import (
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/sessions"
)

func TestIsOlder(t *testing.T) {
	for _, tt := range []struct {
		version, minimum string
		want             bool
	}{
		{"1.2.3", "1.2.3", false},
		{"1.2.2", "1.2.3", true},
		{"1.2.10", "1.2.9", false},
		{"1.10", "1.9.9", false},
		{"0.144.10", "0.145.0", true},
		{"2", "1.9.9", false},
		{"1.2", "1.2.0", false},
		{"1.2", "1.2.1", true},
		{"1.2.0.1", "1.2", false},
		// What cannot be compared is not held against the agent.
		{"v1.2.2", "1.2.3", false},
		{"1.2.2-beta", "1.2.3", false},
		{"1..2", "1.2.3", false},
		{"", "1.2.3", false},
		{"+1.2", "1.3", false},
		{"1.2.2", "latest", false},
		{"99999999999999999999999.0", "1.2.3", false},
	} {
		assert.Equal(t, tt.want, sessions.IsOlder(tt.version, tt.minimum), "%q, at least %q", tt.version, tt.minimum)
	}
}
