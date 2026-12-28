//go:build integration

package sessions_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/idempotency"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const timeout = 20 * time.Second // ends a test that would otherwise hang

// secret is in every text that the tests report, and must never be logged.
const secret = "secret"

// machine stands in for the gateway and the one machine that is connected to it.
type machine struct {
	id string

	mu        sync.Mutex
	connected bool
	sent      []*protocol.Command
	onOnline  func() // called once, after the next question whether the machine is online has been answered
}

func (m *machine) Send(machineID string, message protocol.CenterToEdge) error {
	if _, err := protocol.EncodeCenterToEdge(message); err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if machineID != m.id || !m.connected {
		return edgegw.ErrOffline
	}
	if c, ok := message.(*protocol.Command); ok {
		m.sent = append(m.sent, c)
	}
	return nil
}

func (m *machine) Online(machineID string) bool {
	m.mu.Lock()
	online, hook := machineID == m.id && m.connected, m.onOnline
	m.onOnline = nil
	m.mu.Unlock()
	if hook != nil {
		hook()
	}
	return online
}

// commands returns the commands of this kind that the machine has got.
func (m *machine) commands(kind protocol.CommandKind) []*protocol.Command {
	m.mu.Lock()
	defer m.mu.Unlock()
	list := []*protocol.Command{}
	for _, c := range m.sent {
		if c.Kind == kind {
			list = append(list, c)
		}
	}
	return list
}

func (m *machine) setConnected(connected bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.connected = connected
}

// times returns how often the machine has got the command.
func (m *machine) times(commandID string) (n int) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, c := range m.sent {
		if c.CommandID == commandID {
			n++
		}
	}
	return n
}

// pages is the publisher. Every push is compared with the database: the session
// is still locked then, so what is pushed has to be stored, in its final state.
// Each call has the events of one transaction.
type pages struct {
	*testutil.Recorder
	s *site
}

func (p *pages) Publish(events ...push.Event) {
	seen, others := map[string]bool{}, false
	for _, event := range events {
		var object, stored string
		var toSession bool
		var args []any
		switch m := event.Message.(type) {
		case protocol.RecordPush:
			assert.False(p.s.t, others, "a record is pushed after what follows from it")
			object, toSession = fmt.Sprint("record ", m.Record.ID), true
			stored, args = `SELECT count(*) = 1 FROM record WHERE id = $1 AND turn_id = $2 AND session_id = $3`,
				[]any{m.Record.ID, m.Record.TurnID, m.SessionID}
			if m.Record.Kind == "approval" { // counts as a push of the approval too
				var body protocol.ApprovalBody
				assert.NoError(p.s.t, json.Unmarshal(m.Record.Body, &body))
				p.s.assertStored(`SELECT status = $2 AND option_id IS NOT DISTINCT FROM $3 FROM approval WHERE record_id = $1`,
					m.Record.ID, body.State.Status, body.State.OptionID)
				seen[fmt.Sprint("approval ", m.Record.ID)] = true
			}
		case protocol.ApprovalPush:
			object, toSession = fmt.Sprint("approval ", m.RecordID), true
			stored, args = `SELECT status = $2 AND option_id IS NOT DISTINCT FROM $3 AND session_id = $4 FROM approval WHERE record_id = $1`,
				[]any{m.RecordID, m.State.Status, m.State.OptionID, m.SessionID}
		case protocol.TurnPush:
			object = "turn " + m.Turn.ID
			stored, args = `SELECT status = $2 AND (ended_at IS NULL) = $3 AND session_id = $4 FROM turn WHERE id = $1`,
				[]any{m.Turn.ID, m.Turn.Status, m.Turn.EndedAt == nil, m.SessionID}
		case protocol.SessionPush:
			object = "session " + m.Session.ID
			var current *string
			if m.Session.CurrentTurn != nil {
				current = &m.Session.CurrentTurn.ID
			}
			stored, args = `SELECT title IS NOT DISTINCT FROM $2 AND (SELECT id FROM turn WHERE session_id = s.id AND ended_at IS NULL)
				IS NOT DISTINCT FROM $3 AND updated_at = $4 FROM session s WHERE id = $1`,
				[]any{m.Session.ID, m.Session.Title, current, m.Session.UpdatedAt}
		case protocol.SessionRemovedPush:
			object = "removal " + m.SessionID
			stored, args = `SELECT count(*) = 1 FROM session WHERE id = $1 AND removed_at IS NOT NULL`, []any{m.SessionID}
		default:
			continue
		}
		assert.False(p.s.t, seen[object], "%s is pushed twice by one transaction", object)
		seen[object] = true
		if !strings.HasPrefix(object, "record") {
			others = true
		}
		if toSession {
			assert.NotEmpty(p.s.t, event.SessionID, "%s is only for the pages of its session", object)
		} else {
			assert.Empty(p.s.t, event.SessionID, "%s is for every page", object)
		}
		p.s.assertStored(stored, args...)
	}
	p.Recorder.Publish(events...)
}

type site struct {
	t        *testing.T
	pool     *pgxpool.Pool
	store    *store.Store
	recorder *pages
	log      *testutil.Log
	machine  *machine
	commands *commands.Service
	sessions *sessions.Service
	handler  http.Handler // the routes for the page
	session  string

	mu  sync.Mutex
	now time.Time
}

// newSite returns a server with one machine, which is connected, and one session.
// When the test ends, what has to be true of all sessions is checked.
func newSite(t *testing.T, o sessions.Options) *site {
	t.Helper()
	pool := testutil.NewDB(t)
	return newSiteOn(t, pool, pool, o)
}

// newSiteOn gives the server a pool of its own, and other limits for the commands.
func newSiteOn(t *testing.T, pool, server *pgxpool.Pool, o sessions.Options, limits ...commands.Options) *site {
	t.Helper()
	s := &site{
		t: t, pool: pool, log: testutil.CaptureLog(t), machine: &machine{id: ids.New(), connected: true},
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	s.recorder = &pages{Recorder: testutil.NewRecorder(t), s: s}
	s.store = store.New(server, s.recorder)
	s.commands = commands.New(s.store, s.machine, s.clock, append(limits, commands.Options{})[0])
	s.sessions = sessions.New(s.store, s.commands, s.clock, o)
	r := chi.NewRouter()
	s.sessions.Routes(r, idempotency.New(s.store, s.clock).Wrap)
	s.handler = r
	s.addMachine(s.machine.id)
	s.session = s.addSession(s.machine.id)
	t.Cleanup(s.check)
	return s
}

func (s *site) addMachine(id string) {
	s.t.Helper()
	s.execute(`INSERT INTO machine (id, name, credential_hash, created_at) VALUES ($1, 'm', 'hash', now())`, id)
	s.execute(`INSERT INTO project (id, machine_id, path, name, created_at) VALUES ($1, $1, '/secret/place', 'p', now())`, id)
}

func (s *site) addSession(machineID string) string {
	s.t.Helper()
	id := ids.New()
	s.execute(`INSERT INTO session (id, project_id, agent, chosen_options, created_at, updated_at)
		VALUES ($1, $2, 'codex', '{}', $3, $3)`, id, machineID, s.clock())
	return id
}

func (s *site) check() {
	for what, query := range map[string]string{
		"turns that have ended with a pending approval": `SELECT count(*) FROM turn t JOIN approval a ON a.turn_id = t.id
			WHERE t.ended_at IS NOT NULL AND a.status = 'pending'`,
		"turns whose status does not fit their end": `SELECT count(*) FROM turn
			WHERE (ended_at IS NULL) <> (status IN ('running', 'awaiting_approval'))`,
		"turns with a turn_end that go on": `SELECT count(*) FROM turn t JOIN record r ON r.turn_id = t.id AND r.kind = 'turn_end'
			WHERE t.ended_at IS NULL OR t.status <> r.body->>'reason'`,
		"turns that do not wait for their approvals, or for none": `SELECT count(*) FROM turn t WHERE t.ended_at IS NULL
			AND (t.status = 'awaiting_approval') <> EXISTS (SELECT 1 FROM approval a WHERE a.turn_id = t.id AND a.status = 'pending')`,
		"approvals whose state does not fit their times": `SELECT count(*) FROM approval
			WHERE (status = 'pending') <> (resolved_at IS NULL) OR (status = 'answered') <> (option_id IS NOT NULL)`,
	} {
		assert.Zero(s.t, s.number(query), what)
	}
	assert.NotContains(s.t, s.log.String(), secret)
}

func (s *site) execute(sql string, args ...any) {
	s.t.Helper()
	_, err := s.pool.Exec(context.Background(), sql, args...)
	require.NoError(s.t, err)
}

func (s *site) number(query string, args ...any) (n int) {
	s.t.Helper()
	assert.NoError(s.t, s.pool.QueryRow(context.Background(), query, args...).Scan(&n))
	return n
}

func (s *site) text(query string, args ...any) (text string) {
	s.t.Helper()
	assert.NoError(s.t, s.pool.QueryRow(context.Background(), query, args...).Scan(&text), query)
	return text
}

func (s *site) assertStored(query string, args ...any) {
	s.t.Helper()
	var yes bool
	assert.NoError(s.t, s.pool.QueryRow(context.Background(), query, args...).Scan(&yes), query)
	assert.True(s.t, yes, "pushed but not stored: %s %v", query, args)
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *site) pass(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

// fault has the database do something with the rows of a table for which the
// condition is true, until heal.
func (s *site) fault(table, condition, action string) {
	s.t.Helper()
	s.execute(`CREATE OR REPLACE FUNCTION fault() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN IF ` + condition + ` THEN ` + action + `; END IF; RETURN NEW; END $$`)
	s.execute(`CREATE TRIGGER fault BEFORE INSERT OR UPDATE ON ` + table + ` FOR EACH ROW EXECUTE FUNCTION fault()`)
}

func (s *site) refuse(table, condition string) {
	s.t.Helper()
	s.fault(table, condition, `RAISE EXCEPTION 'refused: %', NEW USING ERRCODE = '22000'`)
}

// cut breaks the connection to the database in the middle of a transaction.
func (s *site) cut(table, condition string) {
	s.t.Helper()
	s.fault(table, condition, `PERFORM pg_terminate_backend(pg_backend_pid())`)
}

func (s *site) heal(table string) { s.t.Helper(); s.execute(`DROP TRIGGER fault ON ` + table) }

// The records of the machine. Their time is an hour behind the clock of the server.

const reportedAt = "2026-01-02T02:04:05.678Z"

func record(seq int, turnID string, kind string, body any) protocol.DurableRecord {
	encoded, err := json.Marshal(body)
	if err != nil {
		panic(err)
	}
	return protocol.DurableRecord{Seq: seq, TurnID: turnID, At: reportedAt, Kind: kind, Body: encoded}
}

func message(seq int, turnID, nativeID string) protocol.DurableRecord {
	r := record(seq, turnID, "agent_message", protocol.AgentMessageBody{Text: "a secret <text>"})
	r.NativeID = &nativeID
	return r
}

func requested(seq int, turnID, approvalID string) protocol.DurableRecord {
	command := "cat /secret/place"
	return record(seq, turnID, "approval_requested", protocol.ApprovalRequestedBody{
		ApprovalID: approvalID, ToolKind: "execute", Title: "a secret <title>", Detail: protocol.ApprovalDetail{Command: &command},
		Options: []protocol.ApprovalOption{{OptionID: "yes", Kind: "allow_once", Label: "Yes"}, {OptionID: "no", Kind: "reject_once", Label: "No"}},
	})
}

func answered(seq int, turnID, approvalID, optionID string) protocol.DurableRecord {
	return record(seq, turnID, "approval_resolved", protocol.ApprovalResolvedBody{ApprovalID: approvalID, Outcome: "answered", OptionID: &optionID})
}

func expired(seq int, turnID, approvalID string) protocol.DurableRecord {
	return record(seq, turnID, "approval_resolved", protocol.ApprovalResolvedBody{ApprovalID: approvalID, Outcome: "expired"})
}

func ended(seq int, turnID string, reason protocol.TurnEndReason) protocol.DurableRecord {
	return record(seq, turnID, "turn_end", protocol.TurnEndBody{Reason: reason, Usage: &usage})
}

var usage = protocol.Usage{InputTokens: 10, OutputTokens: 20, TotalTokens: 30}

func notice(seq int, turnID string) protocol.DurableRecord {
	return record(seq, turnID, "notice", protocol.NoticeBody{Code: protocol.ErrorCodeAdapterExited, Message: "a secret reason"})
}

// records has the machine report records the way they pass the gateway.
func (s *site) records(machineID, sessionID string, records ...protocol.DurableRecord) (protocol.CenterToEdge, error) {
	s.t.Helper()
	data, err := protocol.EncodeEdgeToCenter(&protocol.Records{Type: protocol.RecordsTypeRecords, SessionID: sessionID, Records: records})
	require.NoError(s.t, err)
	m, err := protocol.DecodeEdgeToCenter(data)
	require.NoError(s.t, err)
	// Cancelled, not with a deadline, so that it is told apart from the limit of the server.
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	defer time.AfterFunc(timeout, cancel).Stop()
	answer, err := s.sessions.Records(ctx, machineID, m.(*protocol.Records))
	if err != nil {
		assert.Nil(s.t, answer, "an answer together with an error")
		return nil, err
	}
	_, invalid := protocol.EncodeCenterToEdge(answer)
	require.NoError(s.t, invalid)
	return answer, nil
}

// report has the machine report records of the session, and checks that all are
// confirmed.
func (s *site) report(records ...protocol.DurableRecord) {
	s.t.Helper()
	answer, err := s.records(s.machine.id, s.session, records...)
	require.NoError(s.t, err)
	last := 0
	for _, r := range records {
		last = max(last, r.Seq)
	}
	require.Equal(s.t, &protocol.RecordsAck{Type: protocol.RecordsAckTypeRecordsAck, SessionID: s.session, AckedSeq: last}, answer)
}

func (s *site) info(m protocol.SessionInfo) error {
	s.t.Helper()
	m.Type = protocol.SessionInfoTypeSessionInfo
	data, err := protocol.EncodeEdgeToCenter(&m)
	require.NoError(s.t, err)
	decoded, err := protocol.DecodeEdgeToCenter(data)
	require.NoError(s.t, err)
	return s.sessions.Info(context.Background(), s.machine.id, decoded.(*protocol.SessionInfo))
}

// inSession changes the session as the requests of the user will.
func (s *site) inSession(fn func(ctx context.Context, tx *store.Tx) error) {
	s.t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	require.NoError(s.t, s.store.InSession(ctx, s.session, func(tx *store.Tx, _ dbgen.Session) error { return fn(ctx, tx) }))
}

func (s *site) create(ctx context.Context, tx *store.Tx, kind protocol.CommandKind, params any) (string, error) {
	return s.commands.Create(ctx, tx, s.machine.id, &s.session, kind, params)
}

// startTurn stores a turn, without the command that starts it.
func (s *site) startTurn() (turnID string) {
	s.t.Helper()
	turnID = ids.New()
	s.inSession(func(ctx context.Context, tx *store.Tx) error {
		_, err := tx.CreateTurn(ctx, dbgen.CreateTurnParams{ID: turnID, SessionID: s.session, Status: "running", StartedAt: s.clock()})
		return err
	})
	return turnID
}

// prompt sends a message of the user.
func (s *site) prompt() (turnID, commandID string) {
	s.t.Helper()
	turnID = ids.New()
	s.inSession(func(ctx context.Context, tx *store.Tx) error {
		_, err := tx.CreateTurn(ctx, dbgen.CreateTurnParams{ID: turnID, SessionID: s.session, Status: "running", StartedAt: s.clock()})
		if err != nil {
			return err
		}
		commandID, err = s.create(ctx, tx, protocol.CommandKindPrompt, protocol.PromptParams{
			SessionID: s.session, TurnID: turnID, Text: "a secret question", Agent: "codex", Cwd: "/secret/place",
		})
		return err
	})
	return turnID, commandID
}

func (s *site) cancel(turnID string) (commandID string) {
	s.t.Helper()
	s.inSession(func(ctx context.Context, tx *store.Tx) (err error) {
		commandID, err = s.create(ctx, tx, protocol.CommandKindCancel, protocol.CancelParams{SessionID: s.session, TurnID: turnID})
		return err
	})
	return commandID
}

// answer sends the answer of the user to an approval, which has to be free.
func (s *site) answer(approvalID, optionID string) (commandID string) {
	s.t.Helper()
	require.NoError(s.t, s.byUser(func(ctx context.Context, c *sessions.Change) (err error) {
		commandID, err = s.create(ctx, c.Tx(), protocol.CommandKindAnswerApproval,
			protocol.AnswerApprovalParams{SessionID: s.session, ApprovalID: approvalID, OptionID: optionID})
		if err != nil {
			return err
		}
		return c.OccupyApproval(ctx, approvalID, commandID)
	}))
	return commandID
}

func (s *site) setOption(option protocol.OptionID, value string) (commandID string) {
	s.t.Helper()
	s.inSession(func(ctx context.Context, tx *store.Tx) (err error) {
		commandID, err = s.create(ctx, tx, protocol.CommandKindSetOption, protocol.SetOptionParams{
			SessionID: s.session, Agent: "codex", Cwd: "/secret/place", NativeSessionID: "n", Option: option, Value: value,
		})
		return err
	})
	return commandID
}

func (s *site) reconnect() {
	s.t.Helper()
	s.machine.setConnected(false)
	require.NoError(s.t, s.commands.Disconnected(context.Background(), s.machine.id))
	s.machine.setConnected(true)
	require.NoError(s.t, s.commands.Connected(context.Background(), s.machine.id))
}

// unseen has the machine say, after a reconnect, which commands it has not got.
func (s *site) unseen(commandIDs ...string) {
	s.t.Helper()
	require.NoError(s.t, s.commands.HandleState(context.Background(), s.machine.id,
		&protocol.CommandsState{Type: protocol.CommandsStateTypeCommandsState, Unseen: commandIDs}))
}

func (s *site) done(commandID, result string) {
	s.t.Helper()
	raw := json.RawMessage(result)
	require.NoError(s.t, s.commands.HandleResult(context.Background(), s.machine.id,
		&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: commandID, OK: true, Result: &raw}))
}

func (s *site) fail(commandID string, detail protocol.ErrorDetail) {
	s.t.Helper()
	require.NoError(s.t, s.commands.HandleResult(context.Background(), s.machine.id,
		&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: commandID, Error: &detail}))
}

func because(code protocol.ErrorCode) protocol.ErrorDetail {
	return protocol.ErrorDetail{Code: code, Message: "a secret reason"}
}

// What is stored, in short.

func (s *site) commandStatus(id string) string {
	s.t.Helper()
	return s.text(`SELECT status FROM command WHERE id = $1`, id)
}

func (s *site) turn(id string) dbgen.Turn {
	s.t.Helper()
	row, err := s.store.Read().GetTurn(context.Background(), id)
	require.NoError(s.t, err)
	return row.Turn
}

func (s *site) row() dbgen.Session {
	s.t.Helper()
	row, err := s.store.Read().GetSession(context.Background(), s.session)
	require.NoError(s.t, err)
	return row
}

func (s *site) lastSeq() int {
	s.t.Helper()
	return s.number(`SELECT last_seq FROM session WHERE id = $1`, s.session)
}

func (s *site) approval(id string) dbgen.Approval {
	s.t.Helper()
	row, err := s.store.Read().GetApproval(context.Background(), dbgen.GetApprovalParams{SessionID: s.session, ApprovalID: id})
	require.NoError(s.t, err)
	return row
}

// stored lists the records of the session in their order: the seq, or "-" for those
// of the server, the kind, and what tells it from others of this kind.
func (s *site) stored() []string {
	s.t.Helper()
	rows, err := s.pool.Query(context.Background(), `SELECT concat_ws(' ', COALESCE(seq::text, '-'), kind,
			CASE kind WHEN 'agent_message' THEN native_id WHEN 'turn_end' THEN body->>'reason' WHEN 'notice' THEN body->>'code'
			ELSE body->>'approvalId' END)
		FROM record WHERE session_id = $1 ORDER BY id`, s.session)
	require.NoError(s.t, err)
	defer rows.Close()
	list := []string{}
	for rows.Next() {
		var text string
		require.NoError(s.t, rows.Scan(&text))
		list = append(list, text)
	}
	require.NoError(s.t, rows.Err())
	return list
}

// pushes returns what the pages were told while fn ran, in short, without the
// commands.
func (s *site) pushes(fn func()) []string {
	s.t.Helper()
	before := len(s.recorder.Events())
	fn()
	list := []string{}
	for _, event := range s.recorder.Events()[before:] {
		switch m := event.Message.(type) {
		case protocol.RecordPush:
			text := "record " + m.Record.Kind
			if m.Record.Kind == "approval" {
				var body protocol.ApprovalBody
				require.NoError(s.t, json.Unmarshal(m.Record.Body, &body))
				text += " " + string(body.State.Status)
			}
			list = append(list, text)
		case protocol.ApprovalPush:
			text := "approval " + s.text(`SELECT approval_id FROM approval WHERE record_id = $1`, m.RecordID) + " " + string(m.State.Status)
			if m.State.OptionID != nil {
				text += " " + *m.State.OptionID
			}
			list = append(list, text)
		case protocol.TurnPush:
			list = append(list, "turn "+string(m.Turn.Status))
		case protocol.SessionPush:
			text := "session idle"
			if m.Session.CurrentTurn != nil {
				text = "session " + string(m.Session.CurrentTurn.Status)
			}
			list = append(list, text)
		case protocol.SessionRemovedPush:
			list = append(list, "session removed")
		}
	}
	return list
}

// last returns the latest push of this type.
func last[T any](s *site) T {
	s.t.Helper()
	events := s.recorder.Events()
	for i := len(events) - 1; i >= 0; i-- {
		if m, ok := events[i].Message.(T); ok {
			return m
		}
	}
	s.t.Fatalf("nothing of this type was pushed")
	panic("unreachable")
}
