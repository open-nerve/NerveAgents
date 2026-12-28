package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"sync"
)

// serve answers requests on listener until ctx is cancelled or the listener fails. Then
// it accepts nothing more, has closeApp end what the server does, and returns when all
// requests have been answered. When over ends, it closes the connections that are left.
//
// Both go on at the same time: the HTTP server knows nothing of the web sockets, and
// waits for requests that only the application can end.
func serve(ctx, over context.Context, listener net.Listener, server *http.Server, closeApp func() error) error {
	unused := &unusedConns{open: map[net.Conn]struct{}{}}
	server.ConnState = unused.note
	served := make(chan error, 1)
	go func() { served <- server.Serve(listener) }()

	var failed, notShut, notClosed error
	select {
	case err := <-served:
		failed = fmt.Errorf("serve: %w", err)
		slog.Error("no more requests can be accepted, shutting down", "error", err)
	case <-ctx.Done():
		slog.Info("shutting down")
	}

	var ending sync.WaitGroup
	ending.Go(func() { notClosed = closeApp() })
	ending.Go(func() {
		if err := server.Shutdown(over); err != nil {
			notShut = fmt.Errorf("HTTP connections have not ended: %w", err)
			_ = server.Close()
		}
	})
	unused.close()
	ending.Wait()
	return errors.Join(failed, notClosed, notShut)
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

// within waits until end has returned, but not longer than ctx.
func within(ctx context.Context, what string, end func()) error {
	ended := make(chan struct{})
	go func() { defer close(ended); end() }()
	select {
	case <-ended:
		return nil
	case <-ctx.Done():
		return fmt.Errorf("%s have not ended: %w", what, ctx.Err())
	}
}
