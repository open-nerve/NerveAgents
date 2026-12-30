//go:build integration

package app

import (
	"net/http"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// revoke is the first step of the removal of a machine, and does not tell this server.
func (c *center) revoke(machineID string) {
	c.t.Helper()
	c.Execute(`UPDATE machine SET credential_hash = '' WHERE id = $1`, machineID)
}

// overtaken returns a machine whose second connection has got through its hello and
// waits for the last callback of the first one, which ends with release.
func overtaken(t *testing.T, c *center, b *testutil.Browser) (m *machine, first *testutil.EdgeClient, release func()) {
	t.Helper()
	m = c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	m.prompt(b, session)
	release = c.Lock(`LOCK TABLE command`)
	first = m.EdgeClient
	m.dial()
	testutil.Expect[*protocol.HelloOK](m.EdgeClient)
	c.WaitForBlocked(1)
	return m, first, release
}

func TestConnected_ReplacesItsOwnConnection_GoesOnAfterItsEnd(t *testing.T) {
	c := newCenter(t)
	m, first, release := overtaken(t, c, c.signIn())
	release()
	pending := testutil.Expect[*protocol.CommandsPending](m.EdgeClient).CommandIDs
	assert.Len(t, pending, 1)
	first.ExpectClosed()
	m.settle(protocol.CommandsState{Running: pending})
	c.WaitFor(`SELECT status = 'sent' FROM command WHERE id = $1`, pending[0])
}

// Whoever removes a machine cannot end a connection that the gateway does not know yet.
func TestConnected_TheMachineWasRemovedAfterItsHello_IsClosed(t *testing.T) {
	c := newCenter(t)
	m, _, release := overtaken(t, c, c.signIn())
	c.revoke(m.id)
	release()
	m.ExpectClosed()
	assert.Empty(t, m.Unexpected(), "it was asked about its commands")
	m.waitUntil(false)
}

func TestConnected_APageSubscribesMeanwhile_TheMachineLearnsOfIt(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	m.disconnect()
	release := c.Lock(`LOCK TABLE command`)
	m.dial()
	c.WaitForBlocked(1)
	page := c.watch(b, session)
	release()
	testutil.Expect[*protocol.CommandsPending](m.EdgeClient)
	assert.True(t, testutil.Expect[*protocol.Watch](m.EdgeClient).On)
	page.Close()
	last := testutil.Expect[*protocol.Watch](m.EdgeClient)
	if last.On { // told once more, after the question about the commands
		last = testutil.Expect[*protocol.Watch](m.EdgeClient)
	}
	assert.False(t, last.On)
}

// A machine takes a rejection for final, so it must never be the answer to a fault.
func TestConnected_TheDatabaseFails_IsClosedWithoutARejection(t *testing.T) {
	for _, table := range []string{"machine", "command"} {
		t.Run(table, func(t *testing.T) {
			c := newCenter(t)
			b := c.signIn()
			m := c.addMachine(b)
			c.Execute(`ALTER TABLE ` + table + ` RENAME TO gone`)
			m.dial()
			m.ExpectClosed()
			for _, message := range m.Unexpected() {
				assert.IsType(t, &protocol.HelloOK{}, message)
			}
			c.Execute(`ALTER TABLE gone RENAME TO ` + table)
			assert.Empty(t, m.connect())
		})
	}
}

func TestConnected_TheDatabaseDoesNotAnswer_IsClosedInTime(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.connected = 100 * time.Millisecond })
	m := c.addMachine(c.signIn())
	release := c.Lock(`LOCK TABLE command`)
	begun := time.Now()
	m.dial()
	m.ExpectClosed()
	assert.Less(t, time.Since(begun), 9*time.Second, "each step has a limit too, of 10 seconds")
	release()
	c.stop()
	c.limits.connected = 20 * time.Second
	c.start()
	assert.Empty(t, m.connect())
}

func TestSeen_NotesTheTime_AndEndsTheConnectionOfARemovedMachineOnly(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.machines.SeenInterval = 10 * time.Millisecond })
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	c.Execute(`UPDATE machine SET last_seen_at = NULL`)
	c.WaitFor(`SELECT last_seen_at IS NOT NULL FROM machine`)

	c.Execute(`ALTER TABLE machine RENAME TO gone`)
	c.logged("cannot note that a machine was heard from")
	c.Execute(`ALTER TABLE gone RENAME TO machine`)
	c.Execute(`UPDATE machine SET last_seen_at = NULL`)
	c.WaitFor(`SELECT last_seen_at IS NOT NULL FROM machine`)
	assert.False(t, m.Closed(), "the machine cannot help it")

	c.revoke(m.id)
	m.ExpectClosed()
}

// They hold up everything else for this machine.
func TestCallbacks_TheDatabaseDoesNotAnswer_AreGivenUp(t *testing.T) {
	c := newCenter(t, func(l *limits) {
		l.callback, l.machines.SeenInterval = 50*time.Millisecond, 10*time.Millisecond
	})
	m := c.addMachine(c.signIn())
	m.connect()
	release := c.Lock(`LOCK TABLE machine, command`)
	c.logged("cannot note that a machine was heard from")
	m.Close()
	c.logged("cannot note that the results of the commands of a machine are unknown")
	release()
	assert.Empty(t, m.connect())
}

func TestDisconnected_TheResultIsUnknown(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	project := m.addProject(b)
	waiting := b.Sending("GET", "/projects/"+project.ID+"/options?agent=codex", "")
	id, _ := command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	m.disconnect()
	assert.Equal(t, "unknown", c.status(id), "before the machine counts as offline")
	m.connect()
	m.settle(protocol.CommandsState{Unseen: []string{id}})
	again, _ := command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	assert.Equal(t, id, again)
	m.done(id, protocol.ListOptionsResult{})
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the options", waiting).Code, "it has only taken longer")
}

func TestHandle_ConflictPausesOneSessionOnly(t *testing.T) {
	c := newCenter(t)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	project := m.addProject(b)
	a, other := c.newSession(b, project.ID), c.newSession(b, project.ID)
	turn, cmd := m.prompt(b, a)
	m.done(cmd, protocol.PromptResult{NativeSessionID: "native"})
	second, cmd := m.prompt(b, other)
	m.done(cmd, protocol.PromptResult{NativeSessionID: "other"})
	m.reported(a, message(t, 1, turn))
	m.report(a, turnEnd(t, 1, turn))
	m.report(a, message(t, 2, turn)) // even a later valid position cannot pass the conflict
	m.report(other, message(t, 1, second))
	pause := testutil.Expect[*protocol.RecordsPaused](m.EdgeClient)
	assert.Equal(t, a, pause.SessionID)
	assert.Equal(t, protocol.RecordsPausedReasonRecordConflict, pause.Reason)
	ack := testutil.Expect[*protocol.RecordsAck](m.EdgeClient)
	assert.Equal(t, other, ack.SessionID)
	assert.Empty(t, m.Unexpected())
	assert.False(t, m.Closed())
}
