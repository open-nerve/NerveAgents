//go:build integration

package sessions_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func (s *site) sendWithOptions(expected protocol.ChosenOptions) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.Send("POST", s.path("/prompt"), encoded(protocol.PromptRequest{Text: "hello", ExpectedOptions: &expected}))
}

func (s *site) requireConflict(res *httptest.ResponseRecorder, want protocol.OptionID) {
	s.t.Helper()
	testutil.RequireError(s.t, res, http.StatusUnprocessableEntity, protocol.ErrorCodeOptionInvalid)
	var body protocol.ErrorBody
	require.NoError(s.t, json.Unmarshal(res.Body.Bytes(), &body))
	require.Equal(s.t, &want, body.Error.Option)
}

func TestPrompt_ExpectedOptions_ComparedAgainstTheActualCommand(t *testing.T) {
	for _, tt := range []struct {
		name     string
		arrange  func(*site)
		expected protocol.ChosenOptions
		conflict protocol.OptionID
	}{
		{"no choices", func(*site) {}, protocol.ChosenOptions{}, ""},
		{"same choices", (*site).begun, protocol.ChosenOptions{Model: ptr("a"), Mode: ptr("m")}, ""},
		{"mode now specified", func(s *site) { require.Equal(s.t, 200, s.choose("mode", "wide").Code) }, protocol.ChosenOptions{}, "mode"},
		{"mode no longer specified", func(*site) {}, protocol.ChosenOptions{Mode: ptr("ask")}, "mode"},
		{"mode first", (*site).begun, protocol.ChosenOptions{Mode: ptr("other"), Model: ptr("b"), Effort: ptr("high")}, "mode"},
		{"model changed", (*site).begun, protocol.ChosenOptions{Mode: ptr("m"), Model: ptr("b")}, "model"},
		{"effort changed", func(s *site) { require.Equal(s.t, 200, s.choose("effort", "low").Code) }, protocol.ChosenOptions{Effort: ptr("high")}, "effort"},
		{"mode still being applied", func(s *site) { s.begun(); s.setOption("mode", "wide") }, protocol.ChosenOptions{Mode: ptr("m"), Model: ptr("a")}, "mode"},
		{"pending change matches", func(s *site) { s.begun(); s.setOption("model", "b") }, protocol.ChosenOptions{Mode: ptr("m"), Model: ptr("b")}, ""},
	} {
		t.Run(tt.name, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			tt.arrange(s)
			if tt.conflict != "" {
				s.changesNothing(func() { s.requireConflict(s.sendWithOptions(tt.expected), tt.conflict) })
				return
			}
			response := testutil.Decode[protocol.PromptResponse](t, s.sendWithOptions(tt.expected))
			assert.Equal(t, tt.expected, paramsOf[protocol.PromptParams](s, response.CommandID).Options)
		})
	}
}

func TestPrompt_ExpectedOptions_ConcurrentModeChangeCannotWidenThePrompt(t *testing.T) {
	s := newSite(t, sessions.Options{})
	expected := testutil.Decode[protocol.Session](t, s.choose("mode", "ask")).ChosenOptions
	var prompt, change *httptest.ResponseRecorder
	atOnce(2, func(i int) {
		if i == 0 {
			prompt = s.sendWithOptions(expected)
		} else {
			change = s.choose("mode", "wide")
		}
	})
	if change.Code == http.StatusOK {
		s.requireConflict(prompt, "mode")
		assert.Nil(t, s.get().CurrentTurn)
		assert.Empty(t, s.stored())
		assert.Empty(t, s.machine.commands(protocol.CommandKindPrompt))
		assert.Zero(t, s.Number("SELECT count(*) FROM command"))
	} else {
		testutil.RequireError(t, change, http.StatusConflict, protocol.ErrorCodeTurnInProgress)
		response := testutil.Decode[protocol.PromptResponse](t, prompt)
		assert.Equal(t, expected, paramsOf[protocol.PromptParams](s, response.CommandID).Options)
	}
}

func TestPrompt_ExpectedOptions_OptionalForOldClientsButValidated(t *testing.T) {
	s := newSite(t, sessions.Options{})
	s.begun()
	for _, value := range []string{"null", `{"mode":""}`, `{"other":true}`, `{"model":4}`} {
		s.changesNothing(func() {
			res := s.Send("POST", s.path("/prompt"), `{"text":"hello","expectedOptions":`+value+`}`)
			testutil.RequireError(t, res, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
		})
	}
	_, params := s.said("hello")
	assert.Equal(t, protocol.ChosenOptions{Mode: ptr("m"), Model: ptr("a")}, params.Options)
}
