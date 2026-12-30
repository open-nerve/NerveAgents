//go:build integration

package app

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// Here the server loses its database during a commit, for longer than it asks what has
// become of that. So it can say neither that something has happened nor that it has not.

// forgetful does not ask for long.
func forgetful(l *limits) { l.commit = 100 * time.Millisecond }

// repair lets the server have its database again. The connections that were cut are not
// what these tests are about.
func (c *center) repair() {
	c.line.Repair()
	c.running().pool.Reset()
}

func requireUnknown(t *testing.T, res *httptest.ResponseRecorder) {
	t.Helper()
	testutil.RequireError(t, res, http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
}

func TestOutcomeUnknown_ARequest_IsNotCarriedOutAgain(t *testing.T) {
	for name, carriedOut := range map[string]bool{"it was carried out": true, "it was not": false} {
		t.Run(name, func(t *testing.T) {
			c := newCenter(t, forgetful)
			b := c.signIn()
			m := c.addMachine(b)
			m.connect()
			project := m.addProject(b)
			create := func() *httptest.ResponseRecorder {
				return b.Send("POST", "/projects/"+project.ID+"/sessions", `{"agent":"codex","options":{}}`, testutil.WithKey("k"))
			}
			c.line.BreakAtCommit(carriedOut, true)
			first := create()
			requireUnknown(t, first)
			c.repair()
			assert.Equal(t, first.Body.String(), create().Body.String())
			c.restart()
			assert.Equal(t, first.Body.String(), create().Body.String())
			assert.Equal(t, map[bool]int{true: 1, false: 0}[carriedOut], c.Number(`SELECT count(*) FROM session`))
		})
	}
}

func TestOutcomeUnknown_TheServerStops_TheRequestIsNotCarriedOutAgain(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	project := m.addProject(b)
	create := func() <-chan *httptest.ResponseRecorder {
		return b.Sending("POST", "/projects/"+project.ID+"/sessions", `{"agent":"codex","options":{}}`, testutil.WithKey("k"))
	}
	c.line.BreakAtCommit(true, true)
	creating := create()
	require.Eventually(t, func() bool { return c.line.Refused() > 2 }, 20*time.Second, time.Millisecond, "it does not ask again")
	c.stop() // long before it would give up
	first := testutil.Receive(t, "the answer", creating)
	requireUnknown(t, first)
	nothingRunning(t)

	c.line.Repair()
	c.start()
	assert.Equal(t, first.Body.String(), testutil.Receive(t, "the answer", create()).Body.String())
	assert.Equal(t, 1, c.Number(`SELECT count(*) FROM session`))
}

// These have no key. A 500 would say that nothing has changed.
func TestOutcomeUnknown_ARequestWithoutAKey_SaysSo(t *testing.T) {
	for name, send := range map[string]func(b *testutil.Browser, session string) *httptest.ResponseRecorder{
		"a new name": func(b *testutil.Browser, session string) *httptest.ResponseRecorder {
			return b.Send("PATCH", "/sessions/"+session, `{"title":"another secret"}`)
		},
		"a deletion": func(b *testutil.Browser, session string) *httptest.ResponseRecorder {
			return b.Send("DELETE", "/sessions/"+session, "")
		},
		"a code": func(b *testutil.Browser, _ string) *httptest.ResponseRecorder {
			return b.Send("POST", "/enroll-codes", "")
		},
		"the end": func(b *testutil.Browser, _ string) *httptest.ResponseRecorder { return b.Send("POST", "/logout", "") },
		"a new login": func(b *testutil.Browser, _ string) *httptest.ResponseRecorder {
			return b.Send("POST", "/login", `{"password":"`+testutil.Password+`"}`)
		},
	} {
		t.Run(name, func(t *testing.T) {
			c := newCenter(t, forgetful)
			b := c.signIn()
			m := c.addMachine(b)
			m.connect()
			session := m.addSession(b)
			c.line.BreakAtCommit(true, true)
			requireUnknown(t, send(b, session))
		})
	}
}

func TestOutcomeUnknown_WhatAMachineReports_IsNotConfirmed(t *testing.T) {
	for name, carriedOut := range map[string]bool{"it was carried out": true, "it was not": false} {
		t.Run(name, func(t *testing.T) {
			c := newCenter(t, forgetful)
			b := c.signIn()
			m := c.addMachine(b)
			m.connect()
			session := m.addSession(b)
			turn, prompted := m.prompt(b, session)
			c.WaitFor(`SELECT status = 'sent' FROM command WHERE id = $1`, prompted)

			c.line.BreakAtCommit(carriedOut, true)
			first := message(t, 1, turn)
			m.report(session, first)
			m.ExpectClosed()
			assert.Empty(t, m.Unexpected(), "confirmed, although nobody knows whether it is stored")
			c.repair()
			assert.Equal(t, []string{prompted}, m.connect())
			m.settle(protocol.CommandsState{Running: []string{prompted}})
			m.reported(session, first)
			assert.Equal(t, 1, c.Number(`SELECT count(*) FROM record WHERE seq = 1`))

			c.line.BreakAtCommit(carriedOut, true)
			m.result(prompted, protocol.PromptResult{NativeSessionID: "native"})
			m.ExpectClosed()
			assert.Empty(t, m.Unexpected(), "confirmed, although nobody knows whether it is stored")
			c.repair()
			assert.Len(t, m.connect(), map[bool]int{true: 0, false: 1}[carriedOut])
			m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
			assert.Equal(t, "done", c.status(prompted))
		})
	}
}

// Nobody has sent the command or told the pages, as nobody knew that there was anything
// to tell. The machine and the pages are still connected and have nothing to say, so they
// would never find out by themselves.
func TestOutcomeUnknown_ItWasCarriedOut_TheMachineAndThePagesLearnOfIt(t *testing.T) {
	c := newCenter(t, forgetful)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	page := c.watch(b, session)
	page.Subscribe("none")
	testutil.Pushed[protocol.SessionRemovedPush](page) // so the first subscription has committed, which it does after its answer

	c.line.BreakAtCommit(true, true)
	requireUnknown(t, b.Send("POST", "/sessions/"+session+"/prompt", `{"text":"a secret question"}`))
	m.ExpectClosed()
	page.ExpectClosed()
	c.repair()

	prompted := c.Text(`SELECT id FROM command WHERE kind = 'prompt'`)
	assert.Equal(t, []string{prompted}, m.connect())
	m.settle(protocol.CommandsState{Unseen: []string{prompted}})
	again, _ := command[protocol.PromptParams](m, protocol.CommandKindPrompt)
	assert.Equal(t, prompted, again)
	m.done(prompted, protocol.PromptResult{NativeSessionID: "native"})
}
