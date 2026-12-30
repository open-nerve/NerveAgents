package testutil

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestWebClient_SendsWhatItIsTold_AndTellsHowTheConnectionHasEnded(t *testing.T) {
	received := make(chan string, 2)
	c := DialWeb(t, serve(t, func(ctx context.Context, conn *websocket.Conn) {
		for range 2 {
			_, data, err := conn.Read(ctx)
			assert.NoError(t, err)
			received <- string(data)
		}
		assert.NoError(t, conn.Close(websocket.StatusTryAgainLater, ""))
	}), nil)
	c.Subscribe("s1")
	c.Unsubscribe("s2")
	assert.JSONEq(t, `{"type":"subscribe","sessionId":"s1"}`, <-received)
	assert.JSONEq(t, `{"type":"unsubscribe","sessionId":"s2"}`, <-received)
	assert.Equal(t, websocket.StatusTryAgainLater, c.ExpectClosed())
	assert.Equal(t, websocket.StatusCode(-1), DialWeb(t, serve(t, func(context.Context, *websocket.Conn) {}), nil).ExpectClosed())
}

func TestPushed_KnowsEveryMessage(t *testing.T) {
	t.Run("first", func(t *testing.T) { testPushed(t, false) })
	t.Run("view2", func(t *testing.T) { testPushed(t, true) })
}

func testPushed(t *testing.T, v2 bool) {
	files, err := filepath.Glob("../../../protocol/examples/*Push*/*.json")
	require.NoError(t, err)
	var messages []string
	suffix := ""
	definitions := pushes
	if v2 {
		suffix = "?view=2"
		definitions = pushesV2
	}
	kinds := map[string]bool{}
	for _, file := range files {
		name := filepath.Base(filepath.Dir(file))
		switch name {
		case "SubscribedPushV2", "TimelineChangedPush":
			if !v2 {
				continue
			}
		case "SubscribedPush", "RecordPush", "ApprovalPush":
			if v2 {
				continue
			}
		}
		data, err := os.ReadFile(file) //nolint:gosec // an example of the repository
		require.NoError(t, err)
		messages = append(messages, string(data))
		kinds[name] = true
	}
	require.Len(t, kinds, len(definitions))

	c := DialWeb(t, serve(t, func(ctx context.Context, conn *websocket.Conn) { write(ctx, t, conn, messages...) })+suffix, nil)
	c.ExpectClosed()
	require.Len(t, c.Left(), len(messages))
	for i, m := range c.Left() {
		encoded, err := protocol.Marshal(m)
		require.NoError(t, err)
		assert.JSONEq(t, messages[i], string(encoded))
	}
	assert.Equal(t, protocol.KeepalivePush{Type: "keepalive"}, Pushed[protocol.KeepalivePush](c))
	assert.NotEmpty(t, Pushed[protocol.TurnPush](c).SessionID)
	for range len(messages) - 2 {
		Pushed[any](c)
	}
	assert.Empty(t, c.Left())
}

func TestTakeAll_TakesWhatIsThere_AndTellsWhenThereIsMore(t *testing.T) {
	more := make(chan struct{})
	c := DialWeb(t, serve(t, func(ctx context.Context, conn *websocket.Conn) {
		write(ctx, t, conn, `{"type":"keepalive"}`, `{"type":"machine_removed","machineId":"1"}`)
		<-more
		write(ctx, t, conn, `{"type":"machine_removed","machineId":"2"}`)
		<-more
	}), nil)
	take := func(n int) (messages []any, changed <-chan struct{}) {
		for {
			some, next := c.TakeAll()
			messages, changed = append(messages, some...), next
			if len(messages) >= n {
				return messages, changed
			}
			Receive(t, "a message", changed)
		}
	}
	removed := func(id string) any {
		return protocol.MachineRemovedPush{Type: protocol.MachineRemovedPushTypeMachineRemoved, MachineID: id}
	}
	messages, changed := take(2)
	assert.Equal(t, []any{protocol.KeepalivePush{Type: "keepalive"}, removed("1")}, messages)
	select {
	case <-changed:
		t.Error("there is nothing new")
	default:
	}
	more <- struct{}{}
	Receive(t, "the news", changed)
	messages, changed = take(1)
	assert.Equal(t, []any{removed("2")}, messages)
	more <- struct{}{}
	Receive(t, "the end of the connection", changed)
	assert.True(t, c.Closed())
}

func TestWebClient_AMessageThatIsNotInTheProtocol_FailsTheTest(t *testing.T) {
	begin := make(chan struct{})
	c := DialWeb(t, serve(t, func(ctx context.Context, conn *websocket.Conn) {
		<-begin
		write(ctx, t, conn, `{"type":"keepalive","more":1}`)
	}), nil)
	f := &failures{TB: t}
	c.t, c.timeout = f, time.Hour
	close(begin)
	c.ExpectClosed()
	assert.True(t, f.failed)
}
