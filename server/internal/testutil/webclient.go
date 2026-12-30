package testutil

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	neturl "net/url"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// WebClient is the web socket of a simulated web page; see client. Its messages are
// the …Push types of package protocol.
type WebClient struct{ *client }

// The Go type of each "type" of message.
var pushes = map[string]func([]byte) (any, error){
	"subscribed": into[protocol.SubscribedPush],
	"record":     into[protocol.RecordPush], "turn": into[protocol.TurnPush], "approval": into[protocol.ApprovalPush],
	"live": into[protocol.LivePush], "session": into[protocol.SessionPush], "command": into[protocol.CommandPush],
	"machine": into[protocol.MachinePush], "session_removed": into[protocol.SessionRemovedPush],
	"machine_removed": into[protocol.MachineRemovedPush], "keepalive": into[protocol.KeepalivePush],
}

// The negotiated view is fixed when connecting. A wrong-view push must
// still fail the test even if it is valid in the other view.
var pushesV2 = func() map[string]func([]byte) (any, error) {
	current := maps.Clone(pushes)
	delete(current, "record")
	delete(current, "approval")
	current["subscribed"] = into[protocol.SubscribedPushV2]
	current["timeline_changed"] = into[protocol.TimelineChangedPush]
	return current
}()

func into[T any](data []byte) (any, error) {
	var m T
	err := json.Unmarshal(data, &m)
	return m, err
}

// DialWeb connects to the web socket for the pages at url, which may begin with http
// or ws. The header should have the origin and the cookie of a browser, if the server
// looks at them. The connection ends with the test.
func DialWeb(t *testing.T, url string, header http.Header) *WebClient {
	t.Helper()
	c, _, err := TryDialWeb(t, url, header) //nolint:bodyclose // see dial
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// TryDialWeb is DialWeb for when the server may refuse the connection. With the error
// comes its answer, if there is one.
func TryDialWeb(t *testing.T, url string, header http.Header) (*WebClient, *http.Response, error) {
	t.Helper()
	return tryDialWeb(t, nil, url, header)
}

func tryDialWeb(t *testing.T, from *http.Client, url string, header http.Header) (*WebClient, *http.Response, error) {
	t.Helper()
	u, err := neturl.Parse(url)
	if err != nil {
		return nil, nil, err
	}
	view := u.Query()["view"]
	definition, types := "CenterToWeb", pushes
	if len(view) == 1 && view[0] == "2" {
		definition, types = "CenterToWebV2", pushesV2
	}
	c, res, err := dial(t, from, url, header, -1, func(data []byte) (any, error) { return decodePush(definition, types, data) })
	if err != nil {
		return nil, res, err
	}
	return &WebClient{c}, nil, nil
}

func decodePush(definition string, types map[string]func([]byte) (any, error), data []byte) (any, error) {
	if err := protocol.Validate(definition, data); err != nil {
		return nil, err
	}
	var m struct{ Type string }
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	decode := types[m.Type]
	if decode == nil {
		return nil, fmt.Errorf("the tests do not know the type %q", m.Type)
	}
	return decode(data)
}

// Subscribe asks for what happens in the session. The answer is for Pushed: a
// protocol.SubscribedPush, or a protocol.SessionRemovedPush if there is no such session.
func (c *WebClient) Subscribe(sessionID string) {
	c.t.Helper()
	c.send(protocol.Subscribe{Type: protocol.SubscribeTypeSubscribe, SessionID: sessionID})
}

// Unsubscribe ends what Subscribe has begun. There is no answer.
func (c *WebClient) Unsubscribe(sessionID string) {
	c.t.Helper()
	c.send(protocol.Unsubscribe{Type: protocol.UnsubscribeTypeUnsubscribe, SessionID: sessionID})
}

func (c *WebClient) send(m any) {
	c.t.Helper()
	data, err := protocol.Marshal(m)
	if err != nil {
		c.t.Fatalf("encode a message of the page: %v", err)
	}
	c.SendRaw(data)
}

// Pushed returns the next message of this type, among those received before the call
// too, and leaves all others for later calls. The test ends if there is none in time,
// or the connection ends without one. Pushed[any] returns the next message whatever
// it is.
func Pushed[T any](c *WebClient) T {
	c.t.Helper()
	return expect[T](c.client)
}

// Left returns the messages received so far that no Pushed has taken.
func (c *WebClient) Left() []any { return c.left() }

// TakeAll returns all messages received so far that nobody has taken, and leaves none
// for later calls. changed is closed when there are more, or when the connection has
// ended.
func (c *WebClient) TakeAll() (messages []any, changed <-chan struct{}) { return c.takeAll() }
