//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func (s *site) remove(options ...testutil.RequestOption) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("DELETE", s.path(""), "", options...)
}

// work gives the session a history that is full of secrets, with a turn in progress.
func (s *site) work() (first protocol.PromptResponse) {
	s.t.Helper()
	first, _ = s.said("a secret question")
	s.done(first.CommandID, `{"nativeSessionId":"native"}`)
	s.report(message(1, first.TurnID, "n1"), requested(2, first.TurnID, "a1"), requested(3, first.TurnID, "a2"))
	require.Equal(s.t, http.StatusAccepted, s.reply("a1", "yes").Code)
	require.Equal(s.t, http.StatusOK, s.Send("PATCH", s.path(""), `{"title":"a secret title"}`).Code)
	id, answered := s.choosing("b")
	s.done(id, encoded(protocol.SetOptionResult{Options: options("b", "", "")}))
	require.Contains(s.t, testutil.Receive(s.t, "the changed session", answered).Body.String(), "a secret title")
	return first
}

// assertNothingLeft checks that the content of the sessions cannot be found anywhere
// in the database. The path of the project belongs to the project.
func (s *site) assertNothingLeft() {
	s.t.Helper()
	assert.Zero(s.t, s.Number(`SELECT count(*) FROM session`))
	for _, table := range s.tablesWithSecrets() {
		assert.Equal(s.t, "project", table)
	}
}

// tablesWithSecrets returns the names of the tables in which something of what the
// tests report, or of what the user has written, can be found.
func (s *site) tablesWithSecrets() (found []string) {
	s.t.Helper()
	// As a text, a bytea would be in hexadecimal digits.
	rows, err := s.pool.Query(context.Background(), `SELECT table_name::text, string_agg(CASE data_type
		WHEN 'bytea' THEN format('encode(%I, ''escape'')', column_name) ELSE format('%I::text', column_name) END, ', ')
		FROM information_schema.columns WHERE table_schema = 'public' GROUP BY table_name ORDER BY table_name`)
	require.NoError(s.t, err)
	columns, err := pgx.CollectRows(rows, pgx.RowToStructByPos[struct{ Table, List string }])
	require.NoError(s.t, err)
	for _, c := range columns {
		if s.Number(fmt.Sprintf(`SELECT count(*) FROM %q WHERE concat_ws(' ', %s) LIKE '%%secret%%'`, c.Table, c.List)) > 0 {
			found = append(found, c.Table)
		}
	}
	return found
}

// closed checks that the machine has been told once to close the session, and
// returns the command.
func (s *site) closed() (commandID string) {
	s.t.Helper()
	all := s.machine.commands(protocol.CommandKindCloseSession)
	require.Len(s.t, all, 1)
	var params protocol.CloseSessionParams
	require.NoError(s.t, json.Unmarshal(all[0].Params, &params))
	assert.Equal(s.t, s.session, params.SessionID)
	return all[0].CommandID
}

func TestRemove_MachineOnline_IsToldToCloseIt_AndNothingIsLeft(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	assert.Equal(t, []string{"command", "idempotency_key", "project", "record", "session"}, s.tablesWithSecrets())
	assert.Equal(t, []string{"session removed"}, s.pushes(func() { assert.Equal(t, http.StatusNoContent, s.remove().Code) }))
	s.assertNothingLeft()
	assert.Empty(t, s.machine.commands(protocol.CommandKindCancel), "closing it is enough")
	s.requireNoSession(s.session)
	assert.Empty(t, s.list())

	assert.Equal(t, 1, s.tombstones(), "until the machine has closed it")
	s.done(s.closed(), `{}`)
	assert.Zero(t, s.tombstones())
}

func TestRemove_MachineOffline_IsToldWhenItIsBack(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	s.machine.setConnected(false)
	assert.Equal(t, http.StatusNoContent, s.remove().Code)
	s.assertNothingLeft()
	assert.Empty(t, s.machine.commands(protocol.CommandKindCloseSession))
	assert.Equal(t, 1, s.tombstones())

	s.machine.setConnected(true)
	s.clear()
	s.done(s.closed(), `{}`)
	assert.Zero(t, s.tombstones())
}

// The machine has connected and looked for sessions to close before this one is
// committed.
func TestRemove_MachineComesBackJustThen_IsToldAtOnce(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	s.machine.setConnected(false)
	s.machine.mu.Lock()
	s.machine.onOnline = func() {
		s.machine.setConnected(true)
		assert.NoError(t, s.sessions.ClearTombstones(context.Background(), s.machine.id))
		assert.Empty(t, s.machine.commands(protocol.CommandKindCloseSession))
	}
	s.machine.mu.Unlock()
	assert.Equal(t, http.StatusNoContent, s.remove().Code)
	s.closed()
}

func TestRemove_WithoutTurns_IsNothingToTheMachine(t *testing.T) {
	for _, connected := range []bool{true, false} {
		s := newSite(t, sessions.Options{})
		s.machine.setConnected(connected)
		assert.Equal(t, http.StatusNoContent, s.remove().Code)
		s.assertNothingLeft()
		assert.Zero(t, s.tombstones())
		assert.Zero(t, s.Number(`SELECT count(*) FROM command`))
	}
}

// The answers that are kept for repeated requests have the title of the session.
func TestRemove_KeptAnswersGoWithTheSession(t *testing.T) {
	for name, remove := range map[string]func(s *site){
		"by itself":        func(s *site) { assert.Equal(t, http.StatusNoContent, s.remove().Code) },
		"with its project": func(s *site) { s.Execute(`DELETE FROM project`) },
		"with its machine": func(s *site) { s.Execute(`DELETE FROM machine`) },
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			s.work()
			remove(s)
			s.assertNothingLeft()
			assert.Zero(t, s.Number(`SELECT count(*) FROM idempotency_key`), "none of them has any use")
		})
	}
}

func TestRemove_RepeatedRequest_LearnsThatTheSessionIsGone(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	for _, value := range []string{"v1", "v2"} {
		id, answered := s.choosing(value, testutil.WithKey("key-of-"+value))
		s.done(id, encoded(protocol.SetOptionResult{Options: options(value, "", "")}))
		require.Equal(t, http.StatusOK, testutil.Receive(t, "the answer", answered).Code)
	}
	repeat := func(value string) {
		body := encoded(protocol.SetOptionRequest{Option: "model", Value: value})
		testutil.RequireError(t, s.Send("POST", s.path("/options"), body, testutil.WithKey("key-of-"+value)), 404, protocol.ErrorCodeSessionNotFound)
	}
	release := s.holdData()
	removed := s.Sending("DELETE", s.path(""), "")
	s.WaitForBlocked(1)
	repeat("v1") // while its data is being deleted
	release()
	require.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	repeat("v2")
}

// Storing the key of a request refers to the session, which takes no time. That is no
// reason to leave the data where it is, as for somebody who is deleting it already.
func TestRemove_AKeyIsBeingStoredJustThen_TheDataIsDeletedAllTheSame(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	release := s.Lock(`SELECT FROM session FOR KEY SHARE`)
	removed := s.Sending("DELETE", s.path(""), "")
	s.WaitForBlocked(1)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	s.assertNothingLeft()
}

// Writing to a session is not deleting it: a request that comes meanwhile is still
// one of the session.
func TestRemove_KeyOfARequestThatWaitsForAnotherWriter_GoesToo(t *testing.T) {
	s := newSite(t, sessions.Options{})
	var answered <-chan *httptest.ResponseRecorder
	s.inSession(func(context.Context, *store.Tx) error {
		answered = s.Sending("POST", s.path("/cancel"), "")
		s.WaitFor(`SELECT count(*) = 1 FROM idempotency_key WHERE session_id = $1`, s.session)
		return nil
	})
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 409, protocol.ErrorCodeNoTurnInProgress)
	assert.Equal(t, http.StatusNoContent, s.remove().Code)
	assert.Zero(t, s.Number(`SELECT count(*) FROM idempotency_key`))
}

// holdData keeps the data of the session from being deleted until release. Whatever
// else happens to the session is not held.
func (s *site) holdData() (release func()) {
	s.t.Helper()
	return s.Lock(`SELECT FROM record WHERE session_id = $1 FOR UPDATE`, s.session)
}

// answeredAtOnce checks what the machine gets to hear about a session that is
// removed while it goes on working.
func (s *site) answeredAtOnce(turnID, openCommand string) {
	s.t.Helper()
	start := time.Now()
	answer, err := s.records(s.machine.id, s.session, message(4, turnID, "n4"), ended(5, turnID, "completed"))
	require.NoError(s.t, err)
	assert.Equal(s.t, &protocol.SessionGone{Type: protocol.SessionGoneTypeSessionGone, SessionID: s.session}, answer)
	title := "secret"
	require.NoError(s.t, s.info(protocol.SessionInfo{SessionID: s.session, Title: &title}))
	s.fail(openCommand, because(protocol.ErrorCodeApprovalNotPending)) // is confirmed
	s.reconnect()
	s.unseen(openCommand)
	assert.Less(s.t, time.Since(start), 5*time.Second)
}

func (s *site) sweptAtOnce() {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(s.t.Context(), 5*time.Second)
	defer cancel()
	s.sessions.Sweep(ctx)
	assert.NoError(s.t, ctx.Err(), "it has waited")
}

func TestRemove_WhileTheDataIsDeleted_TheSessionIsGoneForEverybody_AndNobodyWaits(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.work().TurnID
	open := s.machine.commands(protocol.CommandKindAnswerApproval)[0].CommandID
	release := s.holdData()
	done := s.Sending("DELETE", s.path(""), "")
	s.WaitForBlocked(1)

	s.closed()
	s.requireNoSession(s.session) // with a second DELETE
	assert.Empty(t, s.list())
	found, err := s.sessions.SessionsOf(t.Context(), s.machine.id)
	require.NoError(t, err)
	assert.Empty(t, found)
	s.answeredAtOnce(turn, open)
	assert.Empty(t, s.pushes(s.sweptAtOnce), "it is left to the one that is at it")
	testutil.MustWait(t, done)

	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", done).Code)
	s.assertNothingLeft()
	assert.NotContains(t, s.log.String(), "still there")
}

func TestRemove_DataCannotBeDeleted_IsNoErrorAndTheNextSweepDoesIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn := s.work().TurnID
	open := s.machine.commands(protocol.CommandKindAnswerApproval)[0].CommandID
	release := s.holdData()
	s.sessions.SetDeleteTimeout(100 * time.Millisecond)
	assert.Equal(t, []string{"session removed"}, s.pushes(func() { assert.Equal(t, http.StatusNoContent, s.remove().Code) }))
	assert.Contains(t, s.log.String(), "the data of a removed session is still there")
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM session`))

	s.requireNoSession(s.session)
	assert.Empty(t, s.list())
	s.answeredAtOnce(turn, open)
	assert.Empty(t, s.pushes(s.sweptAtOnce), "fails too")
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM session`))

	release()
	s.sessions.SetDeleteTimeout(timeout)
	assert.Equal(t, []string{"session removed"}, s.pushes(func() { s.sessions.Sweep(t.Context()) }))
	s.assertNothingLeft()
	assert.Empty(t, s.pushes(func() { s.sessions.Sweep(t.Context()) }))
}

// For the machine and the pages the session is gone, whatever becomes of its data.
func TestRemove_TheServerStopsWhileTheDataIsDeleted_TheNextOneDoesIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	ctx, stop := testutil.Stoppable(t)
	release := s.holdData()
	removed := s.Sending("DELETE", s.path(""), "", testutil.Until(ctx))
	s.WaitForBlocked(1)
	testutil.MustWait(t, removed)
	stop()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", removed).Code)
	s.WaitForBlocked(0)
	release()
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM session WHERE removed_at IS NOT NULL`))
	s.closed()
	s.sessions.Sweep(t.Context())
	s.assertNothingLeft()
}

// sweepTells returns the sessions of which the pages learn by a sweep that they are gone.
func (s *site) sweepTells() (list []string) {
	s.t.Helper()
	before := len(s.recorder.Events())
	s.sessions.Sweep(s.t.Context())
	for _, event := range s.recorder.Events()[before:] {
		list = append(list, event.Message.(protocol.SessionRemovedPush).SessionID)
	}
	return list
}

// If the server does not learn that a session was marked as removed, it tells nobody,
// and pages go on watching it.
func TestSweep_TellsThePagesWhichSessionsAreGone(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := s.addSession(s.machine.id)
	s.addSession(s.machine.id) // stays
	s.Execute(`UPDATE session SET removed_at = now() WHERE id IN ($1, $2)`, s.session, other)
	assert.ElementsMatch(t, []string{s.session, other}, s.sweepTells())
	assert.Equal(t, 1, s.Number(`SELECT count(*) FROM session`))
}

func TestSweep_OldestFirst_OneThatFailsDoesNotStopTheOthers(t *testing.T) {
	s := newSite(t, sessions.Options{})
	kept := s.session
	s.Execute(`CREATE TABLE deleted (n bigint GENERATED ALWAYS AS IDENTITY, id text)`)
	s.Execute(`CREATE FUNCTION note() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
		IF OLD.title = 'broken' THEN RAISE EXCEPTION 'a secret reason'; END IF;
		INSERT INTO deleted (id) VALUES (OLD.id); RETURN OLD; END $$`)
	s.Execute(`CREATE TRIGGER note BEFORE DELETE ON session FOR EACH ROW EXECUTE FUNCTION note()`)
	removed := []string{}
	for i := range 4 {
		id := s.addSession(s.machine.id)
		s.Execute(`UPDATE session SET removed_at = $2::timestamptz - make_interval(mins => $3), title = CASE WHEN $3 = 2 THEN 'broken' END WHERE id = $1`, id, s.clock(), i)
		removed = append(removed, id)
	}
	assert.Equal(t, []string{removed[3], removed[1], removed[0]}, s.sweepTells())
	assert.Equal(t, fmt.Sprintf(`{%s,%s,%s}`, removed[3], removed[1], removed[0]), s.Text(`SELECT array_agg(id ORDER BY n)::text FROM deleted`))
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM session WHERE id IN ($1, $2)`, kept, removed[2]))
	assert.Contains(t, s.log.String(), removed[2])
	s.requireNoSession(removed[2])
}

func TestSweep_EndsWithItsContext(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	s.Execute(`UPDATE session SET removed_at = now()`)
	other := s.addSession(s.machine.id)
	s.Execute(`UPDATE session SET removed_at = now() + interval '1 hour' WHERE id = $1`, other)
	release := s.holdData()
	ctx, stop := context.WithCancel(t.Context())
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		s.sessions.Sweep(ctx)
	}()
	s.WaitForBlocked(1)
	stop()
	testutil.Receive(t, "the end", swept)
	release()
	assert.Equal(t, 2, s.Number(`SELECT count(*) FROM session`))
	assert.NotContains(t, s.log.String(), "ERROR", "stopping the server is no fault")
}

func TestRemove_ManyAtOnce_OneRemovesIt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	all := make([]*httptest.ResponseRecorder, 10)
	told := s.pushes(func() {
		atOnce(len(all)+2, func(i int) {
			if i < len(all) {
				all[i] = s.remove()
			} else {
				s.sessions.Sweep(context.Background())
			}
		})
	})
	assert.Contains(t, [][]string{{"session removed"}, {"session removed", "session removed"}}, told, "again if a sweep has deleted the data")
	assert.Equal(t, 1, count(all, http.StatusNoContent))
	assert.Equal(t, len(all)-1, count(all, http.StatusNotFound))
	s.assertNothingLeft()
	s.closed()
	assert.NotContains(t, s.log.String(), "ERROR")
}

func TestRemove_ClientGoesAwayWhileTheDataIsDeleted_IsFinished(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	release := s.holdData()
	ctx, cancel := context.WithCancel(t.Context())
	done := s.Sending("DELETE", s.path(""), "", testutil.Until(ctx))
	s.WaitForBlocked(1)
	cancel()
	testutil.MustWait(t, done)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", done).Code)
	s.assertNothingLeft()
}

func TestRemove_ClientGoesAwayInTheFirstStep_IsFinished(t *testing.T) {
	for _, connected := range []bool{true, false} {
		s := newSite(t, sessions.Options{})
		s.work()
		s.machine.setConnected(connected)
		ctx, cancel := context.WithCancel(t.Context())
		s.machine.mu.Lock()
		s.machine.onOnline = cancel
		s.machine.mu.Unlock()
		assert.Equal(t, http.StatusNoContent, s.remove(testutil.Until(ctx)).Code)
		assert.Error(t, ctx.Err())
		s.assertNothingLeft()
		assert.NotContains(t, s.log.String(), "ERROR")
	}
}

// Whichever comes first, nothing of the prompt is left, and the machine closes the
// session if it has got the prompt.
func TestRemove_WithAPromptAtOnce(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`DELETE FROM session`)
	for range 20 {
		s.session = s.addSession(s.machine.id)
		var prompted, removed *httptest.ResponseRecorder
		prompts, closes := len(s.machine.commands(protocol.CommandKindPrompt)), len(s.machine.commands(protocol.CommandKindCloseSession))
		atOnce(2, func(i int) {
			if i == 0 {
				prompted = s.say("a secret question")
			} else {
				removed = s.remove()
			}
		})
		assert.Equal(t, http.StatusNoContent, removed.Code)
		wanted := 0
		if prompted.Code == http.StatusAccepted {
			wanted = 1
		} else {
			testutil.RequireError(t, prompted, 404, protocol.ErrorCodeSessionNotFound)
		}
		assert.Len(t, s.machine.commands(protocol.CommandKindPrompt), prompts+wanted)
		assert.Len(t, s.machine.commands(protocol.CommandKindCloseSession), closes+wanted)
	}
	s.assertNothingLeft()
}

func TestRemove_WhileAnOptionIsChanged_ThatIsAnsweredAtOnce(t *testing.T) {
	pool := testutil.NewDB(t)
	s := newSiteOn(t, pool, pool, sessions.Options{}, commands.Options{Deadline: time.Hour, RunLimit: time.Hour})
	s.work()
	s.begun()
	_, answered := s.choosing("b")
	release := s.holdData()
	done := s.Sending("DELETE", s.path(""), "")
	testutil.RequireError(t, testutil.Receive(t, "the answer", answered), 404, protocol.ErrorCodeSessionNotFound)
	testutil.MustWait(t, done)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the answer", done).Code)
}

func TestSweep_WhileTheMachineIsDeleted_DoesNotWait(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.Execute(`UPDATE session SET removed_at = now()`)
	release := s.Lock(`DELETE FROM machine`)
	assert.Empty(t, s.pushes(s.sweptAtOnce), "machine_removed says it")
	release()
	assert.NotContains(t, s.log.String(), "ERROR")
}

// The deletion of the machine takes the sessions too. Neither may wait for something
// that the other has.
func TestSweep_MachineIsDeletedMeanwhile_BothEnd(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.work()
	s.Execute(`UPDATE session SET removed_at = now()`)
	release := s.holdData()
	swept, deleted := make(chan struct{}), make(chan error, 1)
	go func() {
		defer close(swept)
		s.sessions.Sweep(context.Background())
	}()
	s.WaitForBlocked(1)
	go func() {
		_, err := s.pool.Exec(context.Background(), `DELETE FROM machine`)
		deleted <- err
	}()
	s.WaitForBlocked(2)
	release()
	testutil.Receive(t, "the sweep", swept)
	assert.NoError(t, testutil.Receive(t, "the deletion", deleted))
	s.assertNothingLeft()
	assert.NotContains(t, s.log.String(), "ERROR")
}
