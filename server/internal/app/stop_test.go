//go:build integration

package app

import (
	"bufio"
	"bytes"
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// patient has nothing cut off when the server stops, so that a test shows what ends by
// itself.
func patient(l *limits) { l.grace = time.Hour }

// impatient has everything cut off almost at once.
func impatient(l *limits) { l.grace = 10 * time.Millisecond }

// stopping stops the server in the background.
func (c *center) stopping() (stopped <-chan struct{}) {
	done := make(chan struct{})
	go func() { defer close(done); c.stop() }()
	c.logged("the server ends its work")
	return done
}

func nothingRunning(t *testing.T) {
	t.Helper()
	for _, name := range []string{
		"app.(*App)", "app.(*edge)", "app.every", "app.start", // the test itself is in app too
		"auth", "commands", "edgegw", "enroll", "httpapi", "idempotency", "live", "machines", "projects", "runs", "sessions", "store", "webws",
	} {
		testutil.NothingRunning(t, "internal/"+name+".")
	}
}

func TestClose_OpenWebSockets_EndAtOnce(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	page := c.watch(b, m.addSession(b))
	idle := b.Connect()

	c.stop()
	m.ExpectClosed()
	assert.Equal(t, websocket.StatusGoingAway, page.ExpectClosed())
	assert.Equal(t, websocket.StatusGoingAway, idle.ExpectClosed())
	nothingRunning(t)
	assert.Contains(t, c.log.String(), `"msg":"the server ends its work","open":0`, "they are no requests")
	assert.NotContains(t, c.log.String(), "cut off")
}

func TestClose_ARequestWaitsForAMachine_IsUnknown_NowAndAfterTheRestart(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	add := func() <-chan *httptest.ResponseRecorder {
		return b.Sending("POST", "/machines/"+m.id+"/projects", `{"path":"/secret/place"}`, testutil.WithKey("k"))
	}
	waiting := add()
	id, _ := command[protocol.CheckDirParams](m, protocol.CommandKindCheckDir)
	c.WaitFor(`SELECT status = 'sent' FROM command`) // the machine can have it earlier, and cutting that off is logged as an error
	c.stop()
	testutil.RequireError(t, testutil.Receive(t, "the answer", waiting), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	m.ExpectClosed()
	nothingRunning(t)
	assert.Empty(t, c.faults())

	c.start()
	assert.Equal(t, []string{id}, m.connect())
	m.settle(protocol.CommandsState{Running: []string{id}})
	testutil.RequireError(t, testutil.Receive(t, "the answer", add()), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	m.done(id, protocol.CheckDirResult{ResolvedPath: "/secret/place"})
	assert.Equal(t, 1, c.Number(`SELECT count(*) FROM command`))
	assert.Empty(t, m.Unexpected())
}

// The machine is still there, although nobody else can come.
func TestClose_TheMachineAnswersInTime_TheRequestGetsIt(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	page := b.Connect()
	waiting := b.Sending("POST", "/machines/"+m.id+"/projects", `{"path":"/secret/place"}`)
	id, _ := command[protocol.CheckDirParams](m, protocol.CommandKindCheckDir)

	stopped := c.stopping()
	assert.Equal(t, websocket.StatusGoingAway, page.ExpectClosed())
	_, refused, err := testutil.TryDialEdge(t, c.url("/edge/ws")) //nolint:bodyclose // the library has read it
	require.Error(t, err)
	assert.Equal(t, http.StatusServiceUnavailable, refused.StatusCode)
	testutil.MustWait(t, stopped)
	m.result(id, protocol.CheckDirResult{ResolvedPath: "/secret/place"})
	testutil.Decode[protocol.Project](t, testutil.Receive(t, "the answer", waiting))
	testutil.Receive(t, "the end", stopped)
	m.ExpectClosed()
	nothingRunning(t)
	assert.NotContains(t, c.log.String(), "cut off")
}

func TestClose_AMachineReportsWhileARequestIsOpen_IsConfirmed(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	turn, _ := m.prompt(b, session)
	project := c.Text(`SELECT id FROM project`)
	waiting := b.Sending("GET", "/projects/"+project+"/options?agent=codex", "")
	id, _ := command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)

	stopped := c.stopping()
	m.reported(session, message(t, 1, turn))
	assert.Equal(t, 1, c.Number(`SELECT count(*) FROM record WHERE seq = 1`))
	m.result(id, protocol.ListOptionsResult{})
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the options", waiting).Code)
	testutil.Receive(t, "the end", stopped)
}

func TestClose_AMachineReportsAtTheLastMoment_IsNotConfirmed(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	turn, prompt := m.prompt(b, session)
	project := c.Text(`SELECT id FROM project`)
	waiting := b.Sending("GET", "/projects/"+project+"/options?agent=codex", "")
	open, _ := command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	c.WaitFor(`SELECT count(*) = 2 FROM command WHERE status = 'sent'`) // or cutting that off is logged as an error
	release := c.Lock(`LOCK TABLE record`)
	m.report(session, message(t, 1, turn))
	c.WaitForBlocked(1)
	// The other way round, what the signal cuts off there would look like a fault of the
	// database, whenever that is faster than the end of the connection.
	app := c.running().app
	signal := app.stop
	app.stop = func() {
		assert.Eventually(t, m.Closed, 20*time.Second, time.Millisecond, "the connection ends before the signal")
		signal()
	}

	c.stop()
	m.ExpectClosed()
	assert.Empty(t, c.faults())
	assert.Empty(t, m.Unexpected(), "confirmed without being stored")
	testutil.RequireError(t, testutil.Receive(t, "the answer", waiting), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	release()
	assert.Zero(t, c.Number(`SELECT count(*) FROM record WHERE seq = 1`))
	c.start()
	assert.ElementsMatch(t, []string{prompt, open}, m.connect())
	m.reported(session, message(t, 1, turn))
	assert.Equal(t, 1, c.Number(`SELECT count(*) FROM record WHERE seq = 1`))
}

func TestClose_ARequestWithoutAKeyWaitsForAMachine_IsUnknown(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	waiting := b.Sending("GET", "/projects/"+m.addProject(b).ID+"/options?agent=codex", "")
	command[protocol.ListOptionsParams](m, protocol.CommandKindListOptions)
	c.stop()
	testutil.RequireError(t, testutil.Receive(t, "the answer", waiting), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
}

// holdDeletion keeps the deletion of a session from going on until release.
func (c *center) holdDeletion() (release func()) {
	c.t.Helper()
	return c.Lock(`SELECT FROM record FOR UPDATE`)
}

func TestClose_ARequestThatEndsByItself_IsWaitedFor(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	m.prompt(b, session)
	release := c.holdDeletion()
	deleting := b.Sending("DELETE", "/sessions/"+session, "")
	c.WaitForBlocked(1)

	stopped := c.stopping()
	testutil.RequireError(t, b.Send("GET", "/me", ""), http.StatusServiceUnavailable, protocol.ErrorCodeInternal)
	testutil.MustWait(t, stopped)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", deleting).Code)
	testutil.Receive(t, "the end", stopped)
	assert.Zero(t, c.Number(`SELECT count(*) FROM session`))
}

func TestClose_ALongDeletion_IsRolledBackAndDoneLater(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	m.prompt(b, session)
	release := c.holdDeletion()
	deleting := b.Sending("DELETE", "/machines/"+m.id, "")
	c.WaitForBlocked(1)
	c.stop()
	testutil.RequireError(t, testutil.Receive(t, "the answer", deleting), http.StatusInternalServerError, protocol.ErrorCodeInternal)
	c.WaitForBlocked(0)
	release()
	nothingRunning(t)
	assert.Equal(t, 1, c.Number(`SELECT count(*) FROM record`))

	c.start()
	assert.Equal(t, http.StatusNoContent, b.Send("DELETE", "/machines/"+m.id, "").Code)
	assert.Zero(t, c.Number(`SELECT count(*) FROM record`))
}

// Nobody would know what the database has done.
func TestClose_DuringACommit_WaitsForIt(t *testing.T) {
	c := newCenter(t, impatient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	c.Execute(`CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NULL; END $$`)
	c.Execute(`CREATE CONSTRAINT TRIGGER held AFTER UPDATE ON session DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION held()`)
	release := c.Lock(`SELECT pg_advisory_xact_lock(1)`)
	renaming := b.Sending("PATCH", "/sessions/"+session, `{"title":"another secret"}`)
	c.WaitForBlocked(1)

	stopped := c.stopping()
	c.logged("what is still going on is cut off")
	m.ExpectClosed() // although the request is still open
	testutil.MustWait(t, stopped)
	release()
	assert.Equal(t, http.StatusOK, testutil.Receive(t, "the answer", renaming).Code)
	testutil.Receive(t, "the end", stopped)
	assert.Equal(t, "another secret", c.Text(`SELECT title FROM session`))
}

func TestClose_DuringAHello_EndsAtOnce(t *testing.T) {
	c := newCenter(t, patient)
	m := c.addMachine(c.signIn())
	release := c.Lock(`LOCK TABLE machine`)
	m.dial()
	c.WaitForBlocked(1)
	c.stop()
	m.ExpectClosed()
	assert.Empty(t, m.Unexpected(), "it must try again")
	release()
}

// What follows the end of a connection does not know of the connection any more, only
// of the server.
func TestClose_DuringCallbacks_CutsThemOff(t *testing.T) {
	c := newCenter(t, impatient, func(l *limits) { l.callback = time.Hour })
	m := c.addMachine(c.signIn())
	release := c.Lock(`LOCK TABLE command`)
	m.dial()
	testutil.Expect[*protocol.HelloOK](m.EdgeClient)
	c.WaitForBlocked(1)
	begun := time.Now()
	c.stop()
	assert.Less(t, time.Since(begun), 9*time.Second, "the queries have a limit too, of 10 seconds")
	m.ExpectClosed()
	nothingRunning(t)
	release()
}

func TestClose_WhileAMachineIsAnnounced_CutsThatOff(t *testing.T) {
	c := newCenter(t, impatient)
	m := c.addMachine(c.signIn())
	m.connect()
	release := c.Lock(`LOCK TABLE machine`)
	m.Close()
	c.WaitForBlocked(1)
	begun := time.Now()
	c.stop()
	assert.Less(t, time.Since(begun), 9*time.Second, "an announcement has a limit too, of 10 seconds")
	nothingRunning(t)
	assert.Empty(t, c.faults())
	release()
}

func TestClose_WhileAPageSubscribes_EndsAtOnce(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	page := b.Connect()
	release := c.Lock(`LOCK TABLE session`)
	page.Subscribe(session)
	c.WaitForBlocked(1)
	c.stop()
	page.ExpectClosed()
	release()
}

// request sends the beginning of a request to the server, and returns the connection.
func request(t *testing.T, address, text string) net.Conn {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	require.NoError(t, conn.SetDeadline(time.Now().Add(20*time.Second)))
	_, err = io.WriteString(conn, text)
	require.NoError(t, err)
	return conn
}

func TestClose_InTheMiddleOfABody_DoesNotWaitForTheRest(t *testing.T) {
	c := newCenter(t, impatient)
	conn := request(t, c.running().http.Listener.Addr().String(), "POST "+base+"/api/login HTTP/1.1\r\nHost: na.example\r\n"+
		"Origin: "+origin+"\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{\"password\":\"")
	app := c.running().app
	require.Eventually(t, func() bool { return app.requests.count() == 1 }, 20*time.Second, time.Millisecond)
	c.stop()
	res, err := http.ReadResponse(bufio.NewReader(conn), nil)
	require.NoError(t, err)
	require.NoError(t, res.Body.Close())
	assert.Equal(t, http.StatusBadRequest, res.StatusCode)
}

func TestClose_AClientThatDoesNotTakeItsAnswer_IsLeft(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.grace, l.answer = 10*time.Millisecond, 10*time.Millisecond })
	app := c.running().app
	written := make(chan error, 1)
	server := httptest.NewServer(app.track(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		for {
			if _, err := w.Write(bytes.Repeat([]byte("x"), 1<<20)); err != nil {
				written <- err
				return
			}
		}
	})))
	defer server.Close()
	request(t, server.Listener.Addr().String(), "GET / HTTP/1.1\r\nHost: na.example\r\n\r\n")
	require.Eventually(t, func() bool { return app.requests.count() == 1 }, 20*time.Second, time.Millisecond)
	testutil.MustWait(t, written)
	c.stop()
	assert.Error(t, testutil.Receive(t, "the end of the answer", written))
}

func TestClose_DuringTheSweeps_EndsThemAtOnce(t *testing.T) {
	c := newCenter(t, patient)
	c.stop()
	release := c.Lock(`LOCK TABLE idempotency_key`)
	begun := time.Now()
	c.start()
	assert.Equal(t, http.StatusOK, c.signIn().Send("GET", "/machines", "").Code)
	assert.Less(t, time.Since(begun), 9*time.Second, "the start waits for a sweep, which has 10 seconds")
	c.WaitForBlocked(1)
	c.stop()
	nothingRunning(t)
	release()
}

func TestClose_AgainAndAtTheSameTime(t *testing.T) {
	c := newCenter(t)
	app := c.running().app
	closed := make(chan error, 3)
	for range cap(closed) {
		go func() { closed <- app.Close(t.Context()) }()
	}
	for range cap(closed) {
		assert.NoError(t, testutil.Receive(t, "the end", closed))
	}
	assert.NoError(t, app.Close(t.Context()))
	requireError(t, send(app.Handler(), "GET", "/healthz", ""), http.StatusServiceUnavailable, protocol.ErrorCodeInternal)
}

func TestClose_TimeIsOver_SaysWhatHasNotEnded(t *testing.T) {
	c := newCenter(t, patient)
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	session := m.addSession(b)
	m.prompt(b, session)
	release := c.holdDeletion()
	deleting := b.Sending("DELETE", "/sessions/"+session, "")
	c.WaitForBlocked(1)
	ctx, cancel := context.WithTimeout(t.Context(), 50*time.Millisecond)
	defer cancel()
	err := c.running().app.Close(ctx)
	require.ErrorIs(t, err, context.DeadlineExceeded)
	assert.Contains(t, err.Error(), "the requests have not ended")
	assert.Contains(t, err.Error(), "the connections of the machines have not ended", "which wait for the requests")
	assert.Equal(t, 2, strings.Count(err.Error(), "not ended"), err)
	// The session is marked as removed, and that is all that the page has asked for.
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", deleting).Code, "cut off now")
	release()
}

func TestSweeps_AtTheStartAndThenAgain(t *testing.T) {
	c := newCenter(t, func(l *limits) { l.sweeps = 10 * time.Millisecond })
	b := c.signIn()
	m := c.addMachine(b)
	m.connect()
	project := m.addProject(b)
	leave := func() {
		c.newSession(b, project.ID)
		c.Execute(`INSERT INTO idempotency_key (key, request_hash, created_at) VALUES ('old', '', now() - interval '2 days')`)
		c.Execute(`UPDATE session SET removed_at = now()`)
	}
	swept := func() {
		c.WaitFor(`SELECT NOT EXISTS (SELECT FROM session) AND NOT EXISTS (SELECT FROM idempotency_key WHERE key = 'old')`)
	}
	leave()
	swept()
	c.stop()
	c.limits.sweeps = time.Hour
	c.start()
	swept()
	leave()
	c.restart()
	swept()
}

func TestStart_TheCommandsCannotBeRecovered_DoesNotStart(t *testing.T) {
	c := newCenter(t)
	c.stop()
	c.Execute(`ALTER TABLE command RENAME TO gone`)
	p, d := c.open()
	_, err := start(t.Context(), d, c.limits)
	require.Error(t, err)
	nothingRunning(t)
	require.NoError(t, p.redis.Close())
	p.pool.Close()
}
