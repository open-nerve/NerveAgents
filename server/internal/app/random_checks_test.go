//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// rest waits until nobody has anything left to do or to say, except for turns that wait
// for the user, and until the pages show what there is.
func (r *round) rest() {
	r.until("everything comes to rest", func() string {
		edge := r.edge.State()
		if !edge.AtRest() {
			return fmt.Sprintf("the edge program is busy: %+v", edge)
		}
		for what, query := range map[string]string{
			"open commands":               `SELECT id, kind || ' ' || status FROM command WHERE finished_at IS NULL`,
			"sessions to be closed":       `SELECT session_id, '' FROM session_tombstone`,
			"data of deleted sessions":    `SELECT id, '' FROM session WHERE removed_at IS NOT NULL`,
			"turns that wait for nobody":  `SELECT id, '' FROM turn WHERE status = 'running'`,
			"requests that go on":         `SELECT application_name, state FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
			"turns that the edge has not": `SELECT id, status FROM turn WHERE ended_at IS NULL AND NOT id = ANY($1)`,
		} {
			args := []any{}
			if strings.Contains(query, "$1") {
				args = append(args, slices.Collect(maps.Values(edge.Turns)))
			}
			if found := r.list(query, args...); len(found) > 0 {
				return fmt.Sprintf("%d %s: %s", len(found), what, strings.Join(found[:min(len(found), 5)], ", "))
			}
		}
		turns := r.turns()
		var differences []string
		for _, p := range r.tabs() {
			p.pump()
			differences = append(differences, p.differences(turns)...)
		}
		// Nothing confirms these, so nobody can tell when they have arrived.
		differences = append(differences, r.optionDifferences(r.edge.Journal())...)
		return strings.Join(differences, "\n")
	})
	r.note("everything is at rest")
}

// list returns what a query finds: an id, and something about it.
func (r *round) list(query string, args ...any) (found []string) {
	rows, err := r.server.pool.Query(context.Background(), query, args...)
	if err != nil {
		r.t.Fatal(err)
	}
	var id, about string
	_, err = pgx.ForEachRow(rows, []any{&id, &about}, func() error {
		found = append(found, strings.TrimSpace(r.short(id)+" "+about))
		return nil
	})
	if err != nil {
		r.t.Fatal(err)
	}
	return found
}

// check compares everything with everything. It must be at rest.
func (r *round) check() {
	for _, o := range r.operations {
		// If nobody knows whether a session was deleted, it is either there or not. If not, it
		// has to be gone like all others.
		if o.kind == doDelete && o.open() && !r.server.has(`SELECT true FROM session WHERE id = $1`, o.session) {
			r.removed[o.session] = true
		}
	}
	journal := r.edge.Journal()
	r.checkTurns()
	r.checkRecords(journal)
	r.checkHistory(journal)
	r.checkCommands(journal)
	r.checkOperations(journal)
	r.checkAsked(journal)
	r.checkDeleted()
}

func (r *round) checkTurns() {
	for what, query := range map[string]string{
		"sessions with more than one turn in progress": `SELECT count(*) FROM (SELECT FROM turn WHERE ended_at IS NULL GROUP BY session_id HAVING count(*) > 1) s`,
		"turns that have ended without one turn_end":   `SELECT count(*) FROM turn t WHERE ended_at IS NOT NULL AND (SELECT count(*) FROM record WHERE turn_id = t.id AND kind = 'turn_end') <> 1`,
		"turns in progress with a turn_end":            `SELECT count(*) FROM turn t WHERE ended_at IS NULL AND EXISTS (SELECT FROM record WHERE turn_id = t.id AND kind = 'turn_end')`,
		"turns that have ended with an approval open":  `SELECT count(*) FROM approval a JOIN turn t ON t.id = a.turn_id WHERE t.ended_at IS NOT NULL AND a.status = 'pending'`,
		"turns without a message of the user":          `SELECT count(*) FROM turn t WHERE (SELECT count(*) FROM record WHERE turn_id = t.id AND kind = 'user_message') <> 1`,
		"turns whose status is not that of their end":  `SELECT count(*) FROM turn t JOIN record r ON r.turn_id = t.id AND r.kind = 'turn_end' WHERE r.body->>'reason' <> t.status`,
	} {
		if n := r.server.number(query); n > 0 {
			r.t.Errorf("the database has %d %s", n, what)
		}
	}
	// The other way round: rest has seen to it that the edge has all that the server has.
	ended := r.server.number(`SELECT count(*) FROM turn WHERE ended_at IS NOT NULL AND id = ANY($1)`, slices.Collect(maps.Values(r.edge.State().Turns)))
	if ended > 0 {
		r.t.Errorf("%d turns are running at the edge that have ended for the server", ended)
	}
}

// turns returns all turns as the pages should show them.
func (r *round) turns() map[string]protocol.Turn {
	type row struct {
		protocol.Turn
		usage *protocol.Usage
	}
	rows, err := r.server.pool.Query(context.Background(), `SELECT id, number, status, started_at, ended_at, usage FROM turn`)
	if err != nil {
		r.t.Fatal(err)
	}
	turns := map[string]protocol.Turn{}
	for rows.Next() {
		var t row
		var started, ended = new(timestamp), new(timestamp)
		if err := rows.Scan(&t.ID, &t.Index, (*string)(&t.Status), started, ended, &t.usage); err != nil {
			r.t.Fatal(err)
		}
		t.StartedAt, t.EndedAt, t.Usage = protocol.Timestamp(*started.text()), ended.text(), t.usage
		turns[t.ID] = t.Turn
	}
	if err := rows.Err(); err != nil {
		r.t.Fatal(err)
	}
	return turns
}

// checkRecords replays what the edge program has written, by the rules of the contract,
// and expects exactly that in the database: each record once, except for those that have
// to be skipped.
func (r *round) checkRecords(journal testutil.SimJournal) {
	r.skipped = map[written]bool{}
	living := r.living()
	for _, id := range slices.Sorted(maps.Keys(journal.Records)) { // the log is about all of them
		var expected []string
		messages, open, ended := map[string]bool{}, map[string]bool{}, map[string]bool{}
		for _, rec := range journal.Records[id] {
			var body struct{ ApprovalID string }
			_ = json.Unmarshal(rec.Body, &body)
			skipped := false
			switch rec.Kind {
			case "tool_tracking", "tool_update", "approval_link":
				continue // These leave a receipt but no independent timeline row.
			case "tool_call":
				rec.Body = json.RawMessage("{}") // Summary and reference live in tool_call.
			case "agent_message": // the agent repeats some after a restart
				skipped = messages[*rec.NativeID]
				messages[*rec.NativeID] = true
			case "approval_requested":
				open[body.ApprovalID] = true
			case "approval_resolved": // the edge program repeats some, or has not noted them
				skipped = !open[body.ApprovalID]
				delete(open, body.ApprovalID)
			case "turn_end": // the same
				skipped = ended[rec.TurnID]
				ended[rec.TurnID] = true
			}
			if skipped {
				r.skipped[written{id, rec.Seq}] = true
			} else {
				expected = append(expected, fmt.Sprint(rec.Seq, " ", rec.Kind, " ", r.short(rec.TurnID), " ", rec.At, " ", canonical(rec.Body)))
			}
		}
		if !slices.Contains(living, id) {
			continue
		}
		rows, err := r.server.pool.Query(context.Background(),
			`SELECT seq, kind, turn_id, at, body FROM record WHERE session_id = $1 AND seq IS NOT NULL ORDER BY id`, id)
		if err != nil {
			r.t.Fatal(err)
		}
		stored, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (string, error) {
			var seq int
			var kind, turn string
			at, body := new(timestamp), json.RawMessage{}
			err := row.Scan(&seq, &kind, &turn, at, &body)
			return fmt.Sprint(seq, " ", kind, " ", r.short(turn), " ", *at.text(), " ", canonical(body)), err
		})
		if err != nil {
			r.t.Fatal(err)
		}
		if !slices.Equal(expected, stored) {
			r.t.Errorf("the records of %s are not those that the edge program has written:%s", r.short(id), compare(expected, stored))
		}
		if n := len(journal.Records[id]); n != r.server.number(`SELECT last_seq FROM session WHERE id = $1`, id) {
			r.t.Errorf("the server does not know that the last record of %s has the number %d", r.short(id), n)
		}
	}
	// What the server concludes is only for turns of which the edge program knows nothing.
	if n := r.server.number(`SELECT count(*) FROM record c WHERE c.kind = 'turn_end' AND c.seq IS NULL
		AND EXISTS (SELECT FROM record e WHERE e.turn_id = c.turn_id AND e.seq IS NOT NULL)`); n > 0 {
		r.t.Errorf("the server has ended %d turns itself that the edge program had begun", n)
	}
}

// checkCommands compares what the server says about each command with what the edge
// program has done.
func (r *round) checkCommands(journal testutil.SimJournal) {
	done, texts := map[string]int{}, map[string]int{}
	for _, d := range journal.Done {
		if done[d.CommandID]++; done[d.CommandID] == 2 {
			r.t.Errorf("the command %s (%s) was carried out twice", r.short(d.CommandID), d.Kind)
		}
		if d.Kind == protocol.CommandKindPrompt {
			var params protocol.PromptParams
			_ = json.Unmarshal(d.Params, &params)
			if texts[params.Text]++; texts[params.Text] == 2 {
				r.t.Errorf("a message of the user has reached the agent twice: %s", params.Text)
			}
		}
	}
	for _, id := range journal.Again {
		if !r.repeated[id] {
			r.t.Errorf("the server has sent the command %s once more, although the edge program had it", r.short(id))
		}
	}
	for id, result := range journal.Results {
		if result.Error != nil && result.Error.Code == protocol.ErrorCodeTurnInProgress {
			r.t.Errorf("the server has sent a prompt during another turn: command %s", r.short(id))
		}
	}
	rows, err := r.server.pool.Query(context.Background(), `SELECT id, kind, status, coalesce(error->>'code', '') FROM command`)
	if err != nil {
		r.t.Fatal(err)
	}
	var id, kind, status string
	var code protocol.ErrorCode
	stored := map[string]bool{}
	_, err = pgx.ForEachRow(rows, []any{&id, &kind, &status, (*string)(&code)}, func() error {
		stored[id] = true
		result, truth := journal.Results[id], ""
		switch protocol.CommandStatus(status) {
		case protocol.CommandStatusDone:
			truth = missing(result != nil && result.OK && done[id] == 1, "it was not")
		case protocol.CommandStatusUndelivered:
			truth = missing(result == nil && done[id] == 0, "the edge program has had it")
		case protocol.CommandStatusFailed:
			if code != protocol.ErrorCodeCommandResultUnknown && !r.gaveUp[id] {
				truth = missing(done[id] == 0, "it was carried out")
			}
			if result == nil || result.Error == nil || result.Error.Code != code {
				truth += " the edge program does not say that"
			}
		default:
			truth = "it has not ended"
		}
		if truth != "" {
			r.t.Errorf("the server says that the command %s (%s) is %s %s, but %s", r.short(id), kind, status, code, truth)
		}
		if told, ok := r.outcomes[id]; ok && (string(told.Status) != status || codeOfState(told) != code) {
			r.t.Errorf("a page was told that the command %s (%s) is %s, and not %s %s", r.short(id), kind, told.Status, status, code)
		}
		return nil
	})
	if err != nil {
		r.t.Fatal(err)
	}
	for _, d := range journal.Done {
		var about struct{ SessionID string }
		_ = json.Unmarshal(d.Params, &about)
		if !stored[d.CommandID] && !r.removed[about.SessionID] { // with which its commands go
			r.t.Errorf("the edge program has carried out the command %s (%s), which the server does not have", r.short(d.CommandID), d.Kind)
		}
	}
}

func codeOfState(c protocol.CommandState) protocol.ErrorCode {
	if c.Error == nil {
		return ""
	}
	return c.Error.Code
}

// told notes what a page was told about a command. An end is final.
func (r *round) told(page string, c protocol.CommandState) {
	switch c.Status {
	case protocol.CommandStatusPending, protocol.CommandStatusSent, protocol.CommandStatusUnknown:
		return
	}
	r.mu.Lock()
	before, again := r.outcomes[c.ID]
	r.outcomes[c.ID] = c
	r.mu.Unlock()
	switch {
	case again:
	case c.Status == protocol.CommandStatusUndelivered:
		r.happened(commandLate)
	case codeOfState(c) == protocol.ErrorCodeCommandResultUnknown:
		r.happened(commandUnknown)
	}
	if again && (before.Status != c.Status || codeOfState(before) != codeOfState(c)) {
		r.wrong(fmt.Sprintf("%s is told that the command %s is %s, after %s", page, r.short(c.ID), c.Status, before.Status))
	}
}

// checkOperations compares what the user was told with what has happened: a success has
// happened once, a refusal not at all, and only what nobody knows may be either.
func (r *round) checkOperations(journal testutil.SimJournal) {
	type effect struct {
		kind          protocol.CommandKind
		session, what string
	}
	done := map[effect]int{}
	for _, d := range journal.Done {
		var about struct{ SessionID, Text, Path, Option, Value string }
		_ = json.Unmarshal(d.Params, &about)
		what := about.Text + about.Path
		if about.Option != "" {
			what = about.Option + "=" + about.Value
		}
		done[effect{d.Kind, about.SessionID, what}]++
	}
	type bounds struct{ least, most int }
	wanted := map[effect]bool{}
	changes := map[effect]bounds{} // an option can be changed to the same value again
	created := bounds{}
	for _, o := range r.operations {
		least, most := 0, 0
		if o.succeeded() {
			least, most = 1, 1
		} else if o.open() {
			most = 1
		}
		switch o.kind {
		case doPrompt, doAsk:
			r.expect(o, "the message is there", r.server.number(`SELECT count(*) FROM record WHERE kind = 'user_message' AND body->>'text' = $1`, o.what), least, most)
			r.expect(o, "it is in another session",
				r.server.number(`SELECT count(*) FROM record WHERE body->>'text' = $1 AND session_id <> $2`, o.what, o.session), 0, 0)
			e := effect{protocol.CommandKindPrompt, o.session, o.what}
			wanted[e] = true
			r.expect(o, "the message has reached the agent", done[e], 0, most) // see checkCommands
		case doProject:
			r.expect(o, "the project is there", r.server.number(`SELECT count(*) FROM project WHERE path = $1`, o.what), least, most)
			e := effect{protocol.CommandKindCheckDir, "", o.what}
			wanted[e] = true
			// After a 500 the server has forgotten the request, so that it looks again. That
			// changes nothing on the machine. Whatever does so is not carried out again.
			r.expect(o, "the directory was checked", done[e], least, most+o.failed)
		case doCreate:
			created.least += least
			created.most += most
		case doAnswer:
			answered := `SELECT count(*) FROM command c JOIN approval a ON a.answer_command_id = c.id
				WHERE c.id = $1 AND c.status = 'done' AND (a.status <> 'answered' OR a.option_id <> c.params->>'optionId')`
			r.expect(o, "the approval has another answer", r.server.number(answered, o.command), 0, 0)
		case doOption:
			key := effect{protocol.CommandKindSetOption, o.session, o.what}
			wanted[key] = true
			c := changes[key]
			if o.known { // otherwise it is only stored
				c.least += least
			}
			c.most += most
			changes[key] = c
		}
		if o.command != "" && !r.removed[o.session] {
			r.expect(o, "its command is there", r.server.number(`SELECT count(*) FROM command WHERE id = $1`, o.command), 1, 1)
		}
	}
	r.checkOrigins()
	for key, c := range changes {
		if n := done[key]; n < c.least || n > c.most {
			r.t.Errorf("%s was set %d times in %s, and the user was told of %d to %d", key.what, n, r.short(key.session), c.least, c.most)
		}
	}
	for e, n := range done {
		switch e.kind {
		case protocol.CommandKindPrompt, protocol.CommandKindSetOption, protocol.CommandKindCheckDir:
			if !wanted[e] && e.what != "/secret/place" { // which prepare has added
				r.t.Errorf("the edge program has carried out something %d times that no user wanted: %s, %s in %s", n, e.kind, e.what, r.short(e.session))
			}
		}
	}
	if n := r.server.number(`SELECT count(*) FROM session`) + len(r.removed); n < created.least || n > created.most {
		r.t.Errorf("there are %d sessions with the deleted ones, and the user was told of %d to %d", n, created.least, created.most)
	}
}

// checkOrigins sees to it that no operation has led to two commands: each command is that
// of an operation that has succeeded, or belongs to one of which nobody knows.
func (r *round) checkOrigins() {
	kinds := map[string]protocol.CommandKind{
		doPrompt: protocol.CommandKindPrompt, doAsk: protocol.CommandKindPrompt,
		doCancel: protocol.CommandKindCancel, doAnswer: protocol.CommandKindAnswerApproval,
	}
	type place struct{ session, kind string }
	told, open := map[string]bool{}, map[place]int{}
	for _, o := range r.operations {
		told[o.command] = true
		if o.open() {
			open[place{o.session, string(kinds[o.kind])}]++
		}
	}
	rows, err := r.server.pool.Query(context.Background(),
		`SELECT id, session_id, kind FROM command WHERE kind IN ('prompt', 'cancel', 'answer_approval')`)
	if err != nil {
		r.t.Fatal(err)
	}
	var id string
	var from place
	_, err = pgx.ForEachRow(rows, []any{&id, &from.session, &from.kind}, func() error {
		if told[id] {
			return nil
		}
		if open[from]--; open[from] < 0 {
			r.t.Errorf("the command %s (%s) in %s is not that of any operation", r.short(id), from.kind, r.short(from.session))
		}
		return nil
	})
	if err != nil {
		r.t.Fatal(err)
	}
}

func (r *round) expect(o *operation, what string, n, least, most int) {
	if r.removed[o.session] {
		least = 0
	}
	if n < least || n > most {
		r.t.Errorf("%s: the user was told: %d %s, but %s %d times", o, o.status, o.code, what, n)
	}
}

// optionDifferences compares the options that the server shows with those that the edge
// program has reported last. What the agent has is also what counts as chosen, once it has
// the session.
func (r *round) optionDifferences(journal testutil.SimJournal) (list []string) {
	stored := map[string]string{}
	r.each(`SELECT id, CASE WHEN native_session_id IS NULL THEN '' ELSE chosen_options::text END, coalesce(options, 'null') FROM session`,
		func(id, chosen string, options json.RawMessage) {
			stored[id] = canonical(options)
			if chosen != "" {
				stored[id] += " chosen " + canonical(json.RawMessage(chosen))
			}
		})
	for _, id := range slices.Sorted(maps.Keys(stored)) {
		reported, ok := journal.Options[id]
		if !ok || reported.Uncertain {
			continue
		}
		expected := canonical(reported.SessionOptions)
		if strings.Contains(stored[id], " chosen ") {
			expected += " chosen " + canonical(selected(reported.SessionOptions))
		}
		if stored[id] != expected {
			list = append(list, fmt.Sprintf("the options of %s are\n    %s\n  and not\n    %s", r.short(id), stored[id], expected))
		}
	}
	return list
}

// checkDeleted looks for what is left of the deleted sessions. The pages know that they
// are gone, see tab.differences.
func (r *round) checkDeleted() {
	edge := r.edge.State()
	for _, id := range slices.Sorted(maps.Keys(r.removed)) {
		if r.server.has(`SELECT true FROM session WHERE id = $1`, id) {
			r.t.Errorf("%s is deleted, but it is still there", r.short(id))
		}
		for _, table := range []string{"turn", "record", "approval", "command", "idempotency_key", "session_tombstone",
			"record_receipt", "tool_segment", "tool_call", "tool_scope", "tool_scope_turn"} {
			if n := r.server.number(`SELECT count(*) FROM `+table+` WHERE session_id = $1`, id); n > 0 {
				r.t.Errorf("%s is deleted, but there are %d rows in %s", r.short(id), n, table)
			}
		}
		if slices.Contains(edge.Sessions, id) {
			r.t.Errorf("%s is deleted, but the edge program still has it", r.short(id))
		}
	}
	for _, o := range r.operations {
		if !r.removed[o.session] || o.kind != doPrompt && o.kind != doAsk && o.kind != doRename {
			continue
		}
		for table, text := range map[string]string{
			"command": "params::text || coalesce(result::text, '')", "record": "body::text", "session": "coalesce(title, '')",
			"idempotency_key": "coalesce(encode(body, 'escape'), '')",
		} {
			if n := r.server.number(`SELECT count(*) FROM `+table+` WHERE position($1 IN `+text+`) > 0`, o.what); n > 0 {
				r.t.Errorf("%s: the session is deleted, but the text is still in %s", o, table)
			}
		}
	}
}

// askAgain sends all requests once more: whoever has lost an answer gets the same one. The
// answers about a deleted session are gone with it. But a request that has come while the
// session was being deleted is not remembered as one about it, as nothing can become of it.
// If the server has stopped at that very moment, its answer stays: that nobody knows.
//
// A server that is stopped while its database is away gives its answers, but cannot keep
// them. Then nobody knows either. The request must not be carried out again, which the other
// checks would find.
func (r *round) askAgain() {
	for _, o := range r.operations {
		if o.key == "" || o.status == 0 {
			continue
		}
		res := r.users[0].b.Send("POST", o.path, o.body, testutil.WithKey(o.key))
		if r.removed[o.session] {
			stays := o.code == protocol.ErrorCodeCommandResultUnknown && res.Body.String() == o.answer
			if res.Code != http.StatusNotFound && !stays {
				r.t.Errorf("%s: the session is deleted, but the answer is now %d %s", o, res.Code, res.Body)
			}
		} else if (res.Code != o.status || res.Body.String() != o.answer) && !r.server.couldNotKeep(o, res) {
			r.t.Errorf("%s: the answer was\n    %d %s\n  and is now\n    %d %s", o, o.status, o.answer, res.Code, res.Body)
		}
	}
}

// couldNotKeep reports whether the answer to o is not stored, as the server had to stop
// without a database.
func (s *restless) couldNotKeep(o *operation, res *httptest.ResponseRecorder) bool {
	return codeOf(res) == protocol.ErrorCodeCommandResultUnknown &&
		slices.ContainsFunc(s.all, (*life).stoppedWithoutDatabase) &&
		s.has(`SELECT status IS NULL FROM idempotency_key WHERE key = $1`, o.key)
}

// living returns the sessions that are there.
func (r *round) living() []string {
	rows, err := r.server.pool.Query(context.Background(), `SELECT id FROM session ORDER BY id`)
	if err != nil {
		r.t.Fatal(err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		r.t.Fatal(err)
	}
	return ids
}

// compare shows where two lists begin to differ.
func compare(expected, found []string) string {
	i := 0
	for i < len(expected) && i < len(found) && expected[i] == found[i] {
		i++
	}
	rest := func(list []string) string {
		var lines []string
		for _, line := range list[i:min(len(list), i+3)] {
			lines = append(lines, "\n    "+cut(line))
		}
		return strings.Join(lines, "")
	}
	return fmt.Sprintf("\n  the first %d are, then should come%s\n  and there is%s", i, rest(expected), rest(found))
}

func idOf(answer string) string {
	var body struct{ ID string }
	_ = json.Unmarshal([]byte(answer), &body)
	return body.ID
}
