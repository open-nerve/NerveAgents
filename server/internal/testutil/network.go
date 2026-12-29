package testutil

import (
	"net"
	"sync"
)

// HeldNetwork is what a server writes to. While a test holds it with Lock, it takes
// nothing, like one whose buffers are full.
type HeldNetwork struct {
	sync.RWMutex
	Free int // writes up to this length pass all the same
}

// Listen returns a listener whose connections write to the network.
func (n *HeldNetwork) Listen(l net.Listener) net.Listener { return heldListener{l, n} }

type heldListener struct {
	net.Listener
	network *HeldNetwork
}

func (l heldListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	return heldConn{conn, l.network}, err
}

type heldConn struct {
	net.Conn
	network *HeldNetwork
}

func (c heldConn) Write(p []byte) (int, error) {
	if len(p) > c.network.Free {
		c.network.RLock()
		defer c.network.RUnlock()
	}
	return c.Conn.Write(p)
}
