package edgegw_test

import (
	"context"
	"errors"
	"fmt"
	"math/rand/v2"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Everything that can happen to a few machines happens at the same time. That no
// two callbacks of a machine overlap is checked by the site itself.
func TestEverythingAtOnce_TheCallbacksKeepTheirOrder(t *testing.T) {
	const machines, workers, steps = 3, 12, 60
	o := beating(time.Millisecond, 200*time.Millisecond)
	o.SeenInterval = time.Millisecond
	s := newSite(t, o)
	sometimes := func() error {
		time.Sleep(rand.N(time.Millisecond)) // so that things meet in different ways
		if rand.IntN(20) == 0 {
			return errors.New("broken")
		}
		return nil
	}
	s.hello = func(context.Context, *protocol.Hello) (*protocol.HelloRejected, error) { return nil, sometimes() }
	s.connected = func(context.Context, string) error { return sometimes() }
	s.handle = func(context.Context, string, protocol.EdgeToCenter) error { return sometimes() }
	s.disconnected = func(string) { _ = sometimes() }

	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	var working sync.WaitGroup
	for range workers {
		working.Go(func() {
			for range steps {
				id := fmt.Sprint("m", rand.IntN(machines))
				conn, _, err := websocket.Dial(ctx, s.url, nil)
				if !assert.NoError(t, err) {
					return
				}
				ended := readAll(conn)
				// The server can close the connection at any time.
				_ = conn.Write(ctx, websocket.MessageText, hello(id))
				for n := range rand.IntN(5) {
					_ = conn.Write(ctx, websocket.MessageText, encode(report(n)))
					_ = s.gateway.Send(id, ack("s", 1))
				}
				if rand.IntN(5) == 0 {
					s.gateway.Disconnect(id)
				}
				time.Sleep(rand.N(2 * time.Millisecond))
				_ = conn.CloseNow()
				<-ended
			}
		})
	}
	working.Wait()
	require.NoError(t, s.gateway.Close(ctx))

	for m := range machines {
		id := fmt.Sprint("m", m)
		connected, online := false, false
		for i, event := range s.of(id) {
			valid := true
			switch event {
			case "connected":
				valid, connected = !connected, true
			case "disconnected":
				valid, connected = connected, false
			case "online":
				valid, online = connected && !online, true
			case "offline":
				valid, online = !connected && online, false
			case "handle", "seen":
				valid = connected && online
			}
			require.True(t, valid, "event %d of %s: %v", i, id, s.of(id)[:i+1])
		}
		assert.False(t, connected, id)
		assert.False(t, online, id)
		assert.False(t, s.gateway.Online(id), id)
		assert.NotZero(t, count(s.of(id), "handle"), id)
	}
}
