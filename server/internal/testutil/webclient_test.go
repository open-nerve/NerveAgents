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
	files, err := filepath.Glob("../../../protocol/examples/*Push/*.json")
	require.NoError(t, err)
	var messages []string
	kinds := map[string]bool{}
	for _, file := range files {
		data, err := os.ReadFile(file) //nolint:gosec // an example of the repository
		require.NoError(t, err)
		messages = append(messages, string(data))
		kinds[filepath.Base(filepath.Dir(file))] = true
	}
	require.Len(t, kinds, len(pushes))

	c := DialWeb(t, serve(t, func(ctx context.Context, conn *websocket.Conn) { write(ctx, t, conn, messages...) }), nil)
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
