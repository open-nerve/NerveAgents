//go:build integration

package sessions_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// create asks for a new session in the project of the machine, which has its id.
func (s *site) createSession(body string, options ...testutil.RequestOption) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", "/projects/"+s.machine.id+"/sessions", body, options...)
}

func (s *site) list() []protocol.Session {
	s.t.Helper()
	return testutil.Decode[protocol.SessionList](s.t, s.Send("GET", "/projects/"+s.machine.id+"/sessions", "")).Items
}

func TestCreate_TheMachineNeedsNotBeOnline(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.machine.setConnected(false)
	s.pass(time.Second)
	n := len(s.recorder.Events())
	session := testutil.Decode[protocol.Session](t, s.createSession(`{"agent":"codex","options":{"model":"m","mode":"any words"}}`))
	assert.True(t, ids.Valid(session.ID))
	assert.Equal(t, protocol.Session{
		ID: session.ID, ProjectID: s.machine.id, Agent: "codex", ChosenOptions: protocol.ChosenOptions{Model: ptr("m"), Mode: ptr("any words")},
		CreatedAt: "2026-01-02T03:04:06.000Z", UpdatedAt: "2026-01-02T03:04:06.000Z",
	}, session)
	assert.Equal(t, []push.Event{{Message: protocol.SessionPush{Type: "session", Session: session}}}, s.recorder.Events()[n:])
	assert.Zero(t, s.Number(`SELECT count(*) FROM command`))
	s.session = session.ID
	assert.Equal(t, session, s.get())
}

func TestCreate_WhatTheMachineHasReportedAboutTheAgentDecides(t *testing.T) {
	s := newSite(t, sessions.Options{})
	for _, tt := range []struct {
		agents string
		code   protocol.ErrorCode // empty if the session is created
	}{
		{`[]`, ""},
		{`[{"kind":"another","installed":false,"minVersion":"1.0.0"}]`, ""},
		{`[{"kind":"codex","installed":true,"minVersion":"1.0.0"}]`, ""},
		{`[{"kind":"codex","installed":true,"version":"1.0.0","minVersion":"1.0.0","signedIn":true}]`, ""},
		{`[{"kind":"codex","installed":true,"version":"nightly","minVersion":"1.0.0"}]`, ""},
		{`[{"kind":"codex","installed":false,"minVersion":"1.0.0"}]`, protocol.ErrorCodeAgentNotInstalled},
		{`[{"kind":"another","installed":true},{"kind":"codex","installed":true,"version":"1.0.0","signedIn":false}]`, protocol.ErrorCodeAgentNotSignedIn},
		{`[{"kind":"codex","installed":true,"version":"0.9.12","minVersion":"0.10.0","signedIn":true}]`, protocol.ErrorCodeAgentVersionTooOld},
	} {
		s.Execute(`UPDATE machine SET agents = $1`, tt.agents)
		if tt.code == "" {
			assert.Equal(t, http.StatusCreated, s.createSession(`{"agent":"codex","options":{}}`).Code, tt.agents)
			continue
		}
		s.changesNothing(func() { testutil.RequireError(t, s.createSession(`{"agent":"codex","options":{}}`), 422, tt.code) })
	}
}

// Deleting a long history takes minutes, for which nobody may wait.
func TestCreate_MachineOrProjectIsBeingDeleted_IsRefusedAtOnce(t *testing.T) {
	for name, tt := range map[string]struct {
		before, deletion string
		code             protocol.ErrorCode
	}{
		"machine":                     {`UPDATE machine SET credential_hash = ''`, `DELETE FROM machine`, protocol.ErrorCodeMachineNotFound},
		"machine, just before it was": {``, `DELETE FROM machine`, protocol.ErrorCodeProjectNotFound},
		"project":                     {``, `DELETE FROM project`, protocol.ErrorCodeProjectNotFound},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.Execute(tt.before)
			release := s.Lock(tt.deletion)
			ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
			defer cancel()
			testutil.RequireError(t, s.createSession(`{"agent":"codex","options":{}}`, testutil.Until(ctx)), 404, tt.code)
			assert.NoError(t, ctx.Err(), "it has waited")
			release()
		})
	}
}

func TestCloseProject_KeepsNewSessionsOutUntilItIsOpenedAgain(t *testing.T) {
	s := newSite(t, sessions.Options{})
	reopen := s.sessions.CloseProject(s.machine.id)
	s.changesNothing(func() {
		testutil.RequireError(t, s.createSession(`{"agent":"codex","options":{}}`), 404, protocol.ErrorCodeProjectNotFound)
	})
	reopen()
	assert.Equal(t, http.StatusCreated, s.createSession(`{"agent":"codex","options":{}}`).Code)
}

func TestList_TheOneUsedLastComesFirst_WithTheTurnInProgress(t *testing.T) {
	s := newSite(t, sessions.Options{})
	oldest := s.session
	s.pass(time.Second)
	second := s.addSession(s.machine.id)
	s.pass(time.Second)
	third := s.addSession(s.machine.id)
	s.addMachine("other")
	s.addSession("other")

	listed := func() (list []string) {
		for _, session := range s.list() {
			list = append(list, session.ID)
			s.session = session.ID
			assert.Equal(t, s.get(), session)
		}
		return list
	}
	assert.Equal(t, []string{third, second, oldest}, listed())
	s.pass(time.Second)
	s.session = oldest
	prompt, _ := s.said("a secret question")
	assert.Equal(t, []string{oldest, third, second}, listed())
	assert.Equal(t, prompt.TurnID, s.list()[0].CurrentTurn.ID)
	assert.Nil(t, s.list()[1].CurrentTurn)

	found, err := s.sessions.SessionsOf(t.Context(), s.machine.id)
	require.NoError(t, err)
	assert.Equal(t, []string{oldest, second, third}, found)
	found, err = s.sessions.SessionsOf(t.Context(), ids.New())
	require.NoError(t, err)
	assert.Empty(t, found)

	s.Execute(`DELETE FROM session`)
	assert.JSONEq(t, `{"items":[]}`, s.Send("GET", "/projects/"+s.machine.id+"/sessions", "").Body.String())
}

// queries counts the queries to the database.
type queries struct{ n atomic.Int64 }

func (q *queries) TraceQueryStart(ctx context.Context, _ *pgx.Conn, _ pgx.TraceQueryStartData) context.Context {
	q.n.Add(1)
	return ctx
}

func (*queries) TraceQueryEnd(context.Context, *pgx.Conn, pgx.TraceQueryEndData) {}

func TestList_ManySessions_NeedNoMoreQueriesThanOne(t *testing.T) {
	pool, seen := testutil.NewDB(t), &queries{}
	config := pool.Config()
	config.ConnConfig.Tracer = seen
	traced, err := pgxpool.NewWithConfig(t.Context(), config)
	require.NoError(t, err)
	t.Cleanup(traced.Close)
	s := newSiteOn(t, pool, traced, sessions.Options{})
	needed := func() int64 {
		before := seen.n.Load()
		s.list()
		return seen.n.Load() - before
	}
	one := needed()
	assert.Positive(t, one)
	for range 10 {
		s.session = s.addSession(s.machine.id)
		s.startTurn()
	}
	assert.Equal(t, one, needed())
	assert.Len(t, s.list(), 11)
}

// The id of a project looks like that of a session. They must not be mixed up.
func TestRoutes_IDOfTheOtherKind_IsNotFound(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.requireNoSession(s.machine.id)
	testutil.RequireError(t, s.Send("GET", "/projects/"+s.session+"/sessions", ""), 404, protocol.ErrorCodeProjectNotFound)
	testutil.RequireError(t, s.Send("POST", "/projects/"+s.session+"/sessions", `{"agent":"codex","options":{}}`), 404, protocol.ErrorCodeProjectNotFound)
	assert.False(t, strings.Contains(s.log.String(), "ERROR"), s.log)
}
