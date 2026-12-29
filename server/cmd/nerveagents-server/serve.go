package main

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
	"time"
)

// serve answers requests on listener until ctx is cancelled or the listener fails. Then
// it accepts nothing more, has closeApp end what the server does, which includes every
// request, and returns when all connections are closed. When over ends, that is at once.
//
// closeApp and the HTTP server end at the same time: the latter knows nothing of the web
// sockets, and waits for requests that only the application can end.
//
// Once closeApp has returned, a connection can only be open because its client does not
// send the rest of a request or does not take the rest of an answer. Anybody can make such
// connections. So after linger they are closed, and that is no failure.
//
// failed is why the listener has failed, and left what closeApp has returned.
func serve(ctx, over context.Context, linger time.Duration, listener net.Listener, server *http.Server, closeApp func() error) (failed, left error) {
	unused := &unusedConns{open: map[net.Conn]struct{}{}}
	server.ConnState = unused.note
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()

	select {
	case err := <-served:
		failed = fmt.Errorf("serve: %w", err)
		slog.Error("no more requests can be accepted, shutting down", "error", err)
	case <-ctx.Done():
		slog.Info("shutting down")
	}

	waiting, giveUp := context.WithCancel(over)
	defer giveUp()
	var ending sync.WaitGroup
	ending.Go(func() {
		left = closeApp()
		time.AfterFunc(linger, giveUp)
	})
	ending.Go(func() {
		if server.Shutdown(waiting) != nil {
			slog.Info("the remaining HTTP connections are closed")
			_ = server.Close()
		}
	})
	unused.close()
	ending.Wait()
	return failed, left
}

// unusedConns are the connections on which no request has come yet. Browsers open some
// in advance, and Shutdown would wait for them for five seconds.
type unusedConns struct {
	mu      sync.Mutex
	open    map[net.Conn]struct{}
	closing bool
}

// note is for http.Server.ConnState.
func (u *unusedConns) note(conn net.Conn, state http.ConnState) {
	u.mu.Lock()
	defer u.mu.Unlock()
	switch {
	case state != http.StateNew:
		delete(u.open, conn)
	case u.closing:
		_ = conn.Close()
	default:
		u.open[conn] = struct{}{}
	}
}

func (u *unusedConns) close() {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.closing = true
	for conn := range u.open {
		_ = conn.Close()
	}
}

// within waits until end has returned, but not longer than ctx. If that has ended before,
// something else has used up the time, so end still has a moment.
func within(ctx context.Context, moment time.Duration, what string, end func()) error {
	ended := make(chan struct{})
	go func() { defer close(ended); end() }()
	select {
	case <-ended:
		return nil
	case <-ctx.Done():
	}
	select {
	case <-ended:
		return nil
	case <-time.After(moment):
		return fmt.Errorf("%s have not ended: %w", what, ctx.Err())
	}
}
