//go:build integration

package app

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// pageRoutes returns the paths below the API that pages use with this method, from the
// server itself, so that none is forgotten.
func (c *center) pageRoutes(method string) (paths []string) {
	c.t.Helper()
	err := chi.Walk(c.running().app.handler.(chi.Routes), func(m, route string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		path, isAPI := strings.CutPrefix(route, base+"/api")
		if m == method && isAPI && path != "/ws" && !strings.HasPrefix(path, "/edge/") {
			paths = append(paths, strings.NewReplacer("{id}", ids.New(), "{approvalId}", "a1").Replace(path))
		}
		return nil
	})
	require.NoError(c.t, err)
	return paths
}

// A database that is frozen, or that a firewall has cut off, still accepts connections.
// Nobody should look at a page that is loading for minutes.
func TestReads_TheDatabaseDoesNotAnswer_EndSoon(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.reads = 50 * time.Millisecond })
	b := c.signIn()
	answers := map[string]<-chan *httptest.ResponseRecorder{}
	paths := c.pageRoutes("GET")
	require.Contains(t, paths, "/machines")

	c.line.Hold()
	defer c.line.Release()
	begun := time.Now()
	for _, path := range paths {
		if !strings.HasSuffix(path, "/options") {
			answers[path] = b.Sending("GET", path, "")
		}
	}
	for path, answer := range answers {
		testutil.RequireError(t, testutil.Receive(t, path, answer), 500, protocol.ErrorCodeInternal)
	}
	assert.Less(t, time.Since(begun), 5*time.Second, "the limits of the other requests are longer")

	c.line.Release()
	require.Eventually(t, func() bool { return b.Send("GET", "/machines", "").Code == http.StatusOK },
		20*time.Second, 10*time.Millisecond, "it does not recover")
}

func TestReads_WhatWaitsForAMachine_AndWebSockets_HaveOtherLimits(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.reads = 50 * time.Millisecond })
	b := c.signIn()
	m := c.addMachine(b)
	page := b.Connect()
	m.connect()
	project := m.addProject(b)
	options := b.Sending("GET", "/projects/"+project.ID+"/options?agent=codex", "")
	id, _ := command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	testutil.MustWait(t, options)
	m.done(id, protocol.ListOptionsResult{})
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the options", options).Code)

	page.Subscribe(ids.New())
	testutil.Pushed[protocol.SessionRemovedPush](page)
}
