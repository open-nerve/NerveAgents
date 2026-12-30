package push_test

import (
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/stretchr/testify/assert"
)

func TestRequestedView(t *testing.T) {
	for _, q := range []string{"", "after=5", "other=2"} {
		v, ok := push.RequestedView(q)
		assert.True(t, ok, q)
		assert.Equal(t, push.Legacy, v, q)
	}
	for _, q := range []string{"view=2", "after=5&view=2"} {
		v, ok := push.RequestedView(q)
		assert.True(t, ok, q)
		assert.Equal(t, push.Timeline, v, q)
	}
	for _, q := range []string{"view", "view=", "view=02", "view=2&view=2", "view=2&view=1", "view=invalid", "view=2&k=%zz"} {
		_, ok := push.RequestedView(q)
		assert.False(t, ok, q)
	}
}
