//go:build integration

package sessions_test

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
)

func titled(session, title string) protocol.SessionInfo {
	return protocol.SessionInfo{SessionID: session, Title: &title}
}

// options offers two values of each option whose current one is not empty.
func options(model, effort, mode string) protocol.SessionOptions {
	choice := func(current string) *protocol.OptionChoice {
		if current == "" {
			return nil
		}
		return &protocol.OptionChoice{Current: current, Choices: []protocol.Choice{{Value: current, Label: "A"}, {Value: "other", Label: "B"}}}
	}
	return protocol.SessionOptions{Model: choice(model), Effort: choice(effort), Mode: choice(mode)}
}

func encoded(value any) string {
	data, err := json.Marshal(value)
	if err != nil {
		panic(err)
	}
	return string(data)
}

func TestInfo_Title_IsStoredAsANameIs(t *testing.T) {
	s := newSite(t, sessions.Options{})
	before := s.row().UpdatedAt
	s.pass(time.Minute)
	for given, want := range map[string]string{
		" a secret\ttitle\n":                   "a secrettitle",
		"a secret " + strings.Repeat("机", 300): "a secret " + strings.Repeat("机", 191),
	} {
		assert.Equal(t, []string{"session idle"}, s.pushes(func() { require.NoError(t, s.info(titled(s.session, given))) }))
		assert.Equal(t, want, *s.row().Title)
		assert.Equal(t, want, *last[protocol.SessionPush](s).Session.Title)
	}
	kept := *s.row().Title
	assert.Empty(t, s.pushes(func() { require.NoError(t, s.info(titled(s.session, " \n\t"))) }), "nothing is left of it")
	assert.Equal(t, kept, *s.row().Title)
	assert.True(t, before.Equal(s.row().UpdatedAt))
}

func TestInfo_TitleOfTheUser_IsKept(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.execute(`UPDATE session SET title = 'mine', title_by_user = true`)
	both := titled(s.session, "a secret title")
	chosen := options("m1", "", "")
	both.Options = &chosen
	assert.Equal(t, []string{"session idle"}, s.pushes(func() { require.NoError(t, s.info(both)) }))
	assert.Equal(t, "mine", *s.row().Title)
	assert.JSONEq(t, `{"model":"m1"}`, string(s.row().ChosenOptions))
}

func TestInfo_Options_ReplaceWhatIsChosen(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.execute(`UPDATE session SET chosen_options = '{"model":"m0","effort":"high"}'`)
	report := func(o protocol.SessionOptions) []string {
		return s.pushes(func() { require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session, Options: &o})) })
	}
	assert.Equal(t, []string{"session idle"}, report(options("m1", "low", "agent")))
	assert.JSONEq(t, `{"model":"m1","effort":"low","mode":"agent"}`, string(s.row().ChosenOptions))
	assert.JSONEq(t, encoded(options("m1", "low", "agent")), string(*s.row().Options))

	assert.Equal(t, []string{"session idle"}, report(options("m2", "", "agent")), "the model has no effort")
	assert.JSONEq(t, `{"model":"m2","mode":"agent"}`, string(s.row().ChosenOptions))
	pushed := last[protocol.SessionPush](s).Session
	assert.JSONEq(t, encoded(options("m2", "", "agent")), encoded(pushed.Options))
	assert.JSONEq(t, `{"model":"m2","mode":"agent"}`, encoded(pushed.ChosenOptions))
	assert.Nil(t, pushed.Title)

	// The user has chosen something else since.
	s.execute(`UPDATE session SET chosen_options = '{"model":"m3"}'`)
	assert.Equal(t, []string{"session idle"}, report(options("m2", "", "agent")))
	assert.JSONEq(t, `{"model":"m2","mode":"agent"}`, string(s.row().ChosenOptions))

	assert.Equal(t, []string{"session idle"}, report(options("", "", "")))
	assert.JSONEq(t, `{}`, string(s.row().ChosenOptions))
}

func TestInfo_NothingNew_ChangesAndPushesNothing(t *testing.T) {
	s := newSite(t, sessions.Options{})
	m := titled(s.session, "a secret title")
	o := options("m1", "low", "")
	m.Options = &o
	require.NoError(t, s.info(m))
	version := s.text(`SELECT xmin::text FROM session`) // changes with every UPDATE
	assert.Empty(t, s.pushes(func() {
		require.NoError(t, s.info(m))
		require.NoError(t, s.info(protocol.SessionInfo{SessionID: s.session}))
	}))
	assert.Equal(t, version, s.text(`SELECT xmin::text FROM session`))
}

func TestInfo_OfASessionThatTheMachineDoesNotHave_IsIgnored(t *testing.T) {
	s := newSite(t, sessions.Options{})
	other := ids.New()
	s.addMachine(other)
	for _, id := range []string{s.addSession(other), ids.New(), "no secret id"} {
		assert.NoError(t, s.info(titled(id, "a secret title")))
	}
	assert.Zero(t, s.number(`SELECT count(*) FROM session WHERE title IS NOT NULL`))
	assert.Empty(t, s.recorder.Events())
	assert.Equal(t, 3, strings.Count(s.log.String(), "a machine reports something about a session"), s.log)
}

func TestInfo_TheDatabaseFails(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.refuse("session", `NEW.title IS NOT NULL`)
	assert.NoError(t, s.info(titled(s.session, "a secret title")), "it would be refused again")
	assert.Contains(t, s.log.String(), "SQLSTATE 22000")
	s.heal("session")
	s.cut("session", `NEW.title IS NOT NULL`)
	assert.Error(t, s.info(titled(s.session, "a secret title")))
	s.heal("session")
	assert.Nil(t, s.row().Title)
	assert.Empty(t, s.recorder.Events())
	assert.NoError(t, s.info(titled(s.session, "a secret title")))
	assert.NotNil(t, s.row().Title)
}
