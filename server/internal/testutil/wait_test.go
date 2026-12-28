package testutil

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// fails reports whether check ends the test that it is given.
func fails(check func(t testing.TB)) bool {
	f, over := &failures{}, make(chan struct{})
	go func() { defer close(over); check(f) }()
	<-over
	return f.failed
}

func TestReceive(t *testing.T) {
	values := make(chan int, 1)
	values <- 1
	assert.Equal(t, 1, Receive(t, "a value", values))
	assert.True(t, fails(func(t testing.TB) { receive(t, "nothing", values, time.Millisecond) }))
	close(values)
	assert.Zero(t, Receive(t, "the end", values))
}

func TestMustWait(t *testing.T) {
	values := make(chan int, 1)
	MustWait(t, values)
	values <- 1
	assert.True(t, fails(func(t testing.TB) { MustWait(t, values) }))
}
