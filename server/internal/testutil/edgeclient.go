package testutil

import (
	"net/http"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const maxEdgeMessage = 4 << 20 // what an edge program accepts from the server

// EdgeClient is the connection of a simulated edge program; see client.
type EdgeClient struct{ *client }

// DialEdge connects to the edge gateway at url, which may begin with http or ws.
// The connection ends with the test.
func DialEdge(t *testing.T, url string) *EdgeClient {
	t.Helper()
	c, _, err := TryDialEdge(t, url) //nolint:bodyclose // see dial
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// TryDialEdge is DialEdge for when the server may refuse the connection. With the error
// comes its answer, if there is one.
func TryDialEdge(t *testing.T, url string) (*EdgeClient, *http.Response, error) {
	t.Helper()
	c, res, err := dial(t, nil, url, nil, maxEdgeMessage, func(data []byte) (any, error) {
		return protocol.DecodeCenterToEdge(data)
	})
	if err != nil {
		return nil, res, err
	}
	return &EdgeClient{c}, nil, nil
}

// Hello introduces the machine, as this version of the edge program. The answer
// is for Expect.
func (c *EdgeClient) Hello(machineID, credential string) {
	c.t.Helper()
	c.Send(&protocol.Hello{
		Type: protocol.HelloTypeHello, ProtocolVersion: protocol.Version, EdgeVersion: "test",
		MachineID: machineID, Credential: credential,
	})
}

// Send sends a message, which has to be valid. For whether it arrives see SendRaw.
func (c *EdgeClient) Send(m protocol.EdgeToCenter) {
	c.t.Helper()
	data, err := protocol.EncodeEdgeToCenter(m)
	if err != nil {
		c.t.Fatalf("encode a message of the edge program: %T: %v", m, err)
	}
	c.SendRaw(data)
}

// Expect returns the next message of this type, among those received before the
// call too, and leaves all others for later calls. The test ends if there is none
// in time, or the connection ends without one.
func Expect[T protocol.CenterToEdge](c *EdgeClient) T {
	c.t.Helper()
	return expect[T](c.client)
}

// Unexpected returns the messages received so far that no Expect has taken.
func (c *EdgeClient) Unexpected() []protocol.CenterToEdge {
	left := c.left()
	messages := make([]protocol.CenterToEdge, len(left))
	for i, m := range left {
		messages[i] = m.(protocol.CenterToEdge)
	}
	return messages
}
