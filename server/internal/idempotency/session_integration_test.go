//go:build integration

package idempotency_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// session stores one.
func (s *site) session() (id string) {
	s.t.Helper()
	id = ids.New()
	s.Execute(`INSERT INTO machine (id, name, credential_hash, created_at) VALUES ($1, 'm', 'hash', now())`, id)
	s.Execute(`INSERT INTO project (id, machine_id, path, name, created_at) VALUES ($1, $1, '/p', 'p', now())`, id)
	s.Execute(`INSERT INTO session (id, project_id, agent, chosen_options, created_at, updated_at) VALUES ($1, $1, 'codex', '{}', now(), now())`, id)
	return id
}

func (s *site) postTo(id, key string) *httptest.ResponseRecorder {
	return s.send(context.Background(), key, "POST", "/sessions/"+id, "x")
}

// inTime runs fn, which must not wait for a deletion.
func inTime(t *testing.T, what string, fn func(ctx context.Context)) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	fn(ctx)
	assert.NoError(t, ctx.Err(), "%s has waited", what)
}

func TestOfSession_TheAnswersGoWithTheSession(t *testing.T) {
	s := newEcho(t)
	session, other := s.session(), s.session()
	first, kept, unrelated := s.postTo(session, "a"), s.postTo(other, "b"), s.post("c", "x")
	assert.Equal(t, first.Body.String(), s.postTo(session, "a").Body.String())
	s.Execute(`DELETE FROM session WHERE id = $1`, session)
	assert.Equal(t, 2, s.stored())
	assert.Equal(t, kept.Body.String(), s.postTo(other, "b").Body.String())
	assert.Equal(t, unrelated.Body.String(), s.post("c", "x").Body.String())
	assert.JSONEq(t, `{"call":4,"body":"x"}`, s.postTo(session, "a").Body.String())
}

func TestOfSession_AnsweredWhileTheSessionIsBeingDeleted_IsNeitherKeptNorDelayed(t *testing.T) {
	for name, answer := range map[string]http.HandlerFunc{
		"success":        status(http.StatusOK, "a secret title"),
		"internal error": status(http.StatusInternalServerError, protocol.ErrorBody{Error: protocol.ErrorDetail{Code: "internal"}}),
	} {
		t.Run(name, func(t *testing.T) {
			s := newEcho(t)
			g := newGate(answer)
			s.does(g.serve)
			session := s.session()
			first := make(chan *httptest.ResponseRecorder, 1)
			go func() { first <- s.postTo(session, "k") }()
			testutil.Receive(t, "the request", g.entered)
			release := s.Lock(`DELETE FROM session`)
			close(g.open)
			testutil.Receive(t, "the answer", first)
			release()
			assert.Zero(t, s.stored())
			assert.NotContains(t, s.log.String(), "cannot keep the answer", "it has waited until the limit")
		})
	}
}

func TestOfSession_SessionIsGoneOrUnknown_IsAsWithoutIt(t *testing.T) {
	nothing := func() {}
	for name, id := range map[string]func(s *site) (id string, release func()){
		"is being deleted": func(s *site) (string, func()) { return s.session(), s.Lock(`DELETE FROM session`) },
		"is removed": func(s *site) (string, func()) {
			id := s.session()
			s.Execute(`UPDATE session SET removed_at = now()`)
			return id, nothing
		},
		"unknown": func(*site) (string, func()) { return ids.New(), nothing },
		"no id":   func(*site) (string, func()) { return "x", nothing },
		"U+0000":  func(*site) (string, func()) { return "%00", nothing },
	} {
		t.Run(name, func(t *testing.T) {
			s := newEcho(t)
			id, release := id(s)
			inTime(t, "the request", func(ctx context.Context) {
				for range 2 {
					res := s.send(ctx, "k", "POST", "/sessions/"+id, "x")
					require.Equal(t, http.StatusCreated, res.Code, res.Body)
					assert.JSONEq(t, `{"call":1,"body":"x"}`, res.Body.String())
				}
			})
			release()
			assert.Equal(t, 1, s.stored())
		})
	}
}

func TestSweep_DeletesTheKeysOfADayAgo(t *testing.T) {
	s := newEcho(t)
	s.post("old", "x")
	s.pass(time.Hour)
	kept := s.post("new", "x")
	s.pass(23*time.Hour - time.Millisecond)
	s.service.Sweep(t.Context())
	assert.Equal(t, 2, s.stored())
	s.pass(time.Millisecond)
	s.service.Sweep(t.Context())
	assert.Equal(t, 1, s.stored())
	assert.Equal(t, kept.Body.String(), s.post("new", "x").Body.String())
	assert.Empty(t, s.log.String())
}

// Deleting a session can take minutes, and has the rows of its keys.
func TestSweep_KeysThatAreBeingDeletedWithTheirSession_AreLeftOut(t *testing.T) {
	s := newEcho(t)
	s.postTo(s.session(), "of-the-session")
	s.post("old", "x")
	s.pass(24 * time.Hour)
	release := s.Lock(`DELETE FROM session`)
	inTime(t, "the sweep", s.service.Sweep)
	assert.Equal(t, 1, s.stored())
	inTime(t, "a request", func(ctx context.Context) {
		assert.Equal(t, http.StatusCreated, s.send(ctx, "new", "POST", "/things", "x").Code)
	})
	release()
	assert.Equal(t, 1, s.stored())
	assert.Empty(t, s.log.String())
}

func TestSweep_Fails_IsLogged_UnlessTheServerStops(t *testing.T) {
	s := newEcho(t)
	s.Execute(`ALTER TABLE idempotency_key RENAME TO gone`)
	stopped, stop := context.WithCancel(t.Context())
	stop()
	s.service.Sweep(stopped)
	assert.Empty(t, s.log.String())
	s.service.Sweep(t.Context())
	assert.Contains(t, s.log.String(), "cannot delete the old keys")
}
