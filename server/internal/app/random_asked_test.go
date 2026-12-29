//go:build integration

package app

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"path"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// This file compares what is stored, and what the machine was told, with what the user has
// asked for. The pages cannot show that: if the server says yes and does nothing, they
// agree with it.

// choice is a value that something was to get. It got it between two moments, see
// round.moment, if at all.
type choice struct {
	value    string // or nothing, if it was to have none
	from, to int
	sure     bool // that it got it
	again    bool // it can also get it later, whatever comes in between
}

const never = math.MaxInt

// current returns the values that something can have had between two moments, if it has
// what was chosen last: all but those that had certainly been replaced by then. known
// means that it was one of them, and not what it was before.
func current(choices []choice, from, to int) (values []string, known bool) {
	replaced := func(old choice) bool {
		return !old.again && slices.ContainsFunc(choices, func(c choice) bool { return c.sure && old.to < c.from && c.to < from })
	}
	for _, c := range choices {
		if c.from < to && !replaced(c) {
			values = append(values, c.value)
		}
		known = known || c.sure && c.to < from
	}
	return values, known
}

func TestCurrent(t *testing.T) {
	a, b := choice{value: "a", from: 1, to: 2, sure: true}, choice{value: "b", from: 3, to: 4, sure: true}
	atOnce, unsure, again := b, b, a
	atOnce.from = 2
	unsure.sure = false
	again.again = true
	for name, c := range map[string]struct {
		choices  []choice
		from, to int
		values   []string
		known    bool
	}{
		"nothing":                      {nil, never, never, nil, false},
		"the later one":                {[]choice{a, b}, never, never, []string{"b"}, true},
		"in any order":                 {[]choice{b, a}, never, never, []string{"b"}, true},
		"both at once":                 {[]choice{a, atOnce}, never, never, []string{"a", "b"}, true},
		"nobody knows about the later": {[]choice{a, unsure}, never, never, []string{"a", "b"}, true},
		"nobody knows about it":        {[]choice{unsure}, never, never, []string{"b"}, false},
		"the first one is repeated":    {[]choice{again, b}, never, never, []string{"a", "b"}, true},
		"before the later one":         {[]choice{a, b}, 3, 3, []string{"a"}, true},
		"during the later one":         {[]choice{a, b}, 3, 5, []string{"a", "b"}, true},
		"during the first one":         {[]choice{a, b}, 1, 2, []string{"a"}, false},
	} {
		values, known := current(c.choices, c.from, c.to)
		assert.Equal(t, c.values, values, name)
		assert.Equal(t, c.known, known, name)
	}
}

// chosen is what an operation has chosen, if it was not refused.
func (o *operation) chosen(value string) choice {
	// Without a key, an attempt that had no answer can still be on its way when the next one
	// has succeeded.
	return choice{value: value, from: o.from, to: o.to, sure: o.succeeded(), again: o.key == "" && o.unanswered+o.failed > 0}
}

// of returns the operations of these kinds in a session that were not refused.
func (r *round) of(session string, kinds ...string) (list []*operation) {
	for _, o := range r.operations {
		if o.session == session && slices.Contains(kinds, o.kind) && !o.refused() {
			list = append(list, o)
		}
	}
	return list
}

// checkAsked goes through all operations and all sessions that are still there.
func (r *round) checkAsked(journal testutil.SimJournal) {
	for _, o := range r.operations {
		if o.succeeded() && !r.removed[o.session] {
			r.checkCommandOf(o)
			r.checkMade(o)
		}
	}
	r.checkSent(journal)
	living := r.living()
	for _, id := range living {
		r.checkTitle(id)
	}
	r.checkFirstChoices(journal, living)
}

// ofTurn is the message with which the turn of a command has begun. A command itself loses
// its text when it ends.
const ofTurn = `(SELECT body->>'text' FROM record WHERE kind = 'user_message' AND turn_id = params->>'turnId')`

// checkCommandOf compares the command that the server says it has created with the
// operation.
func (r *round) checkCommandOf(o *operation) {
	about, asked := ofTurn, []string{o.what}
	var kind protocol.CommandKind
	switch o.kind {
	case doPrompt, doAsk:
		kind = protocol.CommandKindPrompt
	case doAnswer:
		kind = protocol.CommandKindAnswerApproval
		about, asked = `params->>'approvalId' || '=' || (params->>'optionId')`, []string{o.what + "=" + o.option}
	case doCancel: // the turn that was in progress
		kind = protocol.CommandKindCancel
		var prompts []choice
		for _, p := range r.of(o.session, doPrompt, doAsk) {
			prompts = append(prompts, p.chosen(p.what))
		}
		asked, _ = current(prompts, o.from, o.to)
	default:
		return
	}
	n := r.server.number(`SELECT count(*) FROM command WHERE id = $1 AND kind = $2 AND session_id = $3 AND params->>'sessionId' = $3 AND `+about+` = ANY($4)`,
		o.command, string(kind), o.session, asked)
	r.expect(o, "the command for that is there", n, 1, 1)
}

// checkMade compares what a user was shown as the result with the operation.
func (r *round) checkMade(o *operation) {
	switch o.kind {
	case doCreate:
		if id := idOf(o.answer); !r.removed[id] {
			n := r.server.number(`SELECT count(*) FROM session WHERE id = $1 AND project_id = $2 AND agent = 'codex'`, id, r.project)
			r.expect(o, "the session is there", n, 1, 1)
		}
	case doProject:
		n := r.server.number(`SELECT count(*) FROM project WHERE id = $1 AND machine_id = $2 AND path = $3 AND name = $4`,
			idOf(o.answer), r.machine, o.what, path.Base(o.what))
		r.expect(o, "the project is as it was wanted", n, 1, 1)
	case doList:
		if offered := canonical(testutil.Offered(protocol.ChosenOptions{})); canonical(json.RawMessage(o.answer)) != offered {
			r.t.Errorf("%s: the agent offers\n    %s\n  and not\n    %s", o, offered, o.answer)
		}
	}
}

// checkSent compares what the edge program was told with what is stored.
func (r *round) checkSent(journal testutil.SimJournal) {
	stored := map[string]string{}
	r.each(`SELECT id, kind, CASE kind WHEN 'prompt' THEN params || jsonb_build_object('text', `+ofTurn+`) ELSE params END FROM command`, func(id, kind string, params json.RawMessage) {
		stored[id] = kind + " " + canonical(params)
	})
	for _, d := range journal.Done {
		if s, sent := stored[d.CommandID], string(d.Kind)+" "+canonical(d.Params); s != "" && s != sent {
			r.t.Errorf("the edge program has carried out\n    %s\n  and stored is\n    %s", sent, s)
		}
	}
}

// each calls fn for all rows of a query, which has two texts and something in JSON.
func (r *round) each(query string, fn func(a, b string, data json.RawMessage), args ...any) {
	rows, err := r.server.pool.Query(context.Background(), query, args...)
	if err != nil {
		r.t.Fatal(err)
	}
	var a, b string
	var data json.RawMessage
	if _, err = pgx.ForEachRow(rows, []any{&a, &b, &data}, func() error { fn(a, b, data); return nil }); err != nil {
		r.t.Fatal(err)
	}
}

// checkTitle expects the title that the user has chosen last. Before that, the agent may
// have reported one.
func (r *round) checkTitle(session string) {
	var titles []choice
	for _, o := range r.of(session, doRename) {
		titles = append(titles, o.chosen(o.what))
	}
	expected, known := current(titles, never, never)
	if !known {
		expected = append(expected, "", "a secret title")
	}
	if title := r.server.text(`SELECT coalesce(title, '') FROM session WHERE id = $1`, session); !slices.Contains(expected, title) {
		r.t.Errorf("the title of %s is %q, but the user has chosen last: %q", r.short(session), title, expected)
	}
}

// checkFirstChoices is about the options that were chosen before the agent had the session.
// They are only stored, and every prompt without a native id has to take them along.
func (r *round) checkFirstChoices(journal testutil.SimJournal, living []string) {
	type first struct {
		o       *operation
		options protocol.ChosenOptions
		reports bool // the edge program has told the server which options the agent has then
	}
	prompts := map[string][]first{}
	r.each(`SELECT id, session_id, params || jsonb_build_object('text', `+ofTurn+`) FROM command WHERE kind = 'prompt' AND params->>'nativeSessionId' IS NULL`,
		func(id, session string, data json.RawMessage) {
			var params protocol.PromptParams
			_ = json.Unmarshal(data, &params)
			for _, o := range r.of(session, doPrompt, doAsk) {
				if result := journal.Results[id]; o.what == params.Text {
					reports := slices.ContainsFunc(journal.Done, func(d testutil.SimDone) bool { return d.CommandID == id }) ||
						result != nil && result.Error != nil &&
							(result.Error.Code == protocol.ErrorCodeOptionInvalid || result.Error.Code == protocol.ErrorCodeNoTurnInProgress)
					prompts[session] = append(prompts[session], first{o, params.Options, reports})
				}
			}
		})
	for _, session := range living {
		for _, option := range []protocol.OptionID{protocol.OptionIDModel, protocol.OptionIDEffort, protocol.OptionIDMode} {
			chosen := r.firstChoices(session, option)
			// The choices, and what the agent has in place of one that it does not know: that
			// counts from then on. Not for the message itself, though: what the agent has is
			// what that message has said, whether it is right or not.
			choicesFor := func(message *operation) []choice {
				choices := slices.Clone(chosen)
				for _, p := range prompts[session] {
					if p.reports && p.o != message {
						choices = append(choices, choice{value: valueOf(selected(testutil.Offered(p.options)), option), from: p.o.from, to: p.o.to})
					}
				}
				return choices
			}
			check := func(what string, options protocol.ChosenOptions, choices []choice, from, to int) {
				expected, _ := current(choices, from, to)
				if value := valueOf(options, option); !slices.Contains(expected, value) {
					r.t.Errorf("%s has %s=%q, but the user has chosen last: %q", what, option, value, expected)
				}
			}
			for _, p := range prompts[session] {
				check(fmt.Sprintf("the message %s in %s", p.o, r.short(session)), p.options, choicesFor(p.o), p.o.from, p.o.to)
			}
			if r.server.has(`SELECT native_session_id IS NULL FROM session WHERE id = $1`, session) {
				check(r.short(session), r.chosenOptions(session), choicesFor(nil), never, never)
			}
		}
	}
}

// firstChoices returns the values of an option that the user has chosen for a session,
// beginning with how it was created.
func (r *round) firstChoices(session string, option protocol.OptionID) (choices []choice) {
	for _, o := range r.operations {
		if o.kind == doCreate && (o.succeeded() && idOf(o.answer) == session || o.open()) {
			c := o.chosen(valueOf(o.options, option))
			c.sure = o.succeeded()
			choices = append(choices, c)
		}
	}
	for _, o := range r.of(session, doOption) {
		if value, ok := strings.CutPrefix(o.what, string(option)+"="); ok {
			choices = append(choices, o.chosen(value))
		}
	}
	return choices
}

func (r *round) chosenOptions(session string) (chosen protocol.ChosenOptions) {
	r.noError(json.Unmarshal([]byte(r.server.text(`SELECT chosen_options FROM session WHERE id = $1`, session)), &chosen), "read the chosen options")
	return chosen
}

func valueOf(chosen protocol.ChosenOptions, option protocol.OptionID) string {
	value := map[protocol.OptionID]*string{
		protocol.OptionIDModel: chosen.Model, protocol.OptionIDEffort: chosen.Effort, protocol.OptionIDMode: chosen.Mode,
	}[option]
	if value == nil {
		return ""
	}
	return *value
}

// selected returns the choice that is the same as what an agent has now.
func selected(options protocol.SessionOptions) protocol.ChosenOptions {
	current := func(o *protocol.OptionChoice) *string {
		if o == nil {
			return nil
		}
		return &o.Current
	}
	return protocol.ChosenOptions{Model: current(options.Model), Effort: current(options.Effort), Mode: current(options.Mode)}
}
