//go:build integration

package sessions_test

import (
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
)

func (s *site) bindingPrompt() (string, string) {
	turn, cmd := s.prompt()
	s.Execute("UPDATE turn SET tool_mode='pending' WHERE id=$1", turn)
	s.Execute(`UPDATE command SET params=params || '{"trackTools":true}' WHERE id=$1`, cmd)
	return turn, cmd
}

func (s *site) unknownPrompt(cmd, native string) error {
	return s.commands.HandleResult(s.t.Context(), s.machine.id, &protocol.CommandResult{
		Type: protocol.CommandResultTypeCommandResult, CommandID: cmd,
		Error: ptr(because(protocol.ErrorCodeCommandResultUnknown)), PromptBinding: ptr(protocol.ToolIdentifier(native)),
	})
}

func TestPrompt_UnknownDeliveryKeepsOnlyThePrivateBinding(t *testing.T) {
	for _, test := range []string{"result", "after reconnect"} {
		t.Run(test, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn, cmd := s.bindingPrompt()
			const thread = "thread_resume"
			if test == "after reconnect" {
				s.report(tracked(ended(1, turn, "interrupted")))
				s.reconnect()
				require.NoError(t, s.commands.HandleState(t.Context(), s.machine.id, &protocol.CommandsState{
					Type: protocol.CommandsStateTypeCommandsState,
					Seen: []protocol.SeenCommand{{CommandID: cmd, Error: ptr(because(protocol.ErrorCodeCommandResultUnknown)), PromptBinding: ptr(protocol.ToolIdentifier(thread))}},
				}))
			} else {
				require.NoError(t, s.unknownPrompt(cmd, thread))
			}
			require.Equal(t, ptr(thread), s.row().NativeSessionID)
			require.Equal(t, "failed", s.commandStatus(cmd))
			require.True(t, s.turn(turn).ToolIncomplete)
			require.Equal(t, 1, s.Number("SELECT count(*) FROM record WHERE kind='turn_end'"))
			require.Zero(t, s.Number("SELECT count(*) FROM record WHERE body::text LIKE '%thread_resume%'"))
			require.Zero(t, s.Number("SELECT count(*) FROM command WHERE result IS NOT NULL OR error::text LIKE '%thread_resume%'"))
			for _, path := range []string{"", "/records"} {
				view := s.Send("GET", s.path(path), "")
				require.Equal(t, 200, view.Code)
				assert.NotContains(t, view.Body.String(), thread)
				assert.NotContains(t, view.Body.String(), "promptBinding")
			}
			for _, push := range s.recorder.Events() {
				data, err := protocol.Marshal(push.Message)
				require.NoError(t, err)
				assert.NotContains(t, string(data), thread)
				assert.NotContains(t, string(data), "promptBinding")
			}
			assert.NotContains(t, s.log.String(), thread)
			require.NoError(t, s.unknownPrompt(cmd, "other"))
			_, params := s.said("next")
			assert.Equal(t, ptr(thread), params.NativeSessionID)
		})
	}
}

func TestPrompt_UnknownDeliveryRejectsUnrelatedBindings(t *testing.T) {
	for _, test := range []string{"old mode", "other error", "resume mismatch", "invalid id", "wrong command", "other machine", "newer prompt"} {
		t.Run(test, func(t *testing.T) {
			s := newSite(t, sessions.Options{})
			turn, cmd := s.bindingPrompt()
			const prior = "thread_original"
			s.Execute("UPDATE session SET native_session_id=$1", prior)
			var err error
			switch test {
			case "old mode":
				s.Execute(`UPDATE command SET params=params-'trackTools' WHERE id=$1`, cmd)
				err = s.unknownPrompt(cmd, "replacement")
			case "other error":
				err = s.commands.HandleResult(t.Context(), s.machine.id, &protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: cmd, Error: ptr(because(protocol.ErrorCodeAdapterExited)), PromptBinding: ptr(protocol.ToolIdentifier("replacement"))})
			case "resume mismatch":
				s.Execute(`UPDATE command SET params=params || '{"nativeSessionId":"thread_original"}' WHERE id=$1`, cmd)
				err = s.unknownPrompt(cmd, "replacement")
			case "invalid id":
				err = s.unknownPrompt(cmd, "/work/thread")
			case "wrong command":
				err = s.unknownPrompt(s.setOption(protocol.OptionIDModel, "small"), "replacement")
			case "other machine":
				err = s.commands.HandleResult(t.Context(), "different", &protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: cmd, Error: ptr(because(protocol.ErrorCodeCommandResultUnknown)), PromptBinding: ptr(protocol.ToolIdentifier("replacement"))})
			case "newer prompt":
				s.report(tracked(ended(1, turn, "interrupted")))
				_, newer := s.bindingPrompt()
				s.done(newer, `{"nativeSessionId":"thread_original"}`)
				err = s.unknownPrompt(cmd, "replacement")
			}
			require.NoError(t, err)
			require.Equal(t, ptr(prior), s.row().NativeSessionID)
		})
	}
}

func TestPrompt_UnknownBindingRollsBackWithTheCommand(t *testing.T) {
	s := newSite(t, sessions.Options{})
	turn, cmd := s.bindingPrompt()
	s.cut("turn", "NEW.ended_at IS NOT NULL")
	require.Error(t, s.unknownPrompt(cmd, "thread_retry"))
	require.Nil(t, s.row().NativeSessionID)
	require.NotEqual(t, "failed", s.commandStatus(cmd))
	s.heal("turn")
	require.NoError(t, s.unknownPrompt(cmd, "thread_retry"))
	assert.Equal(t, ptr("thread_retry"), s.row().NativeSessionID)
	assert.NotNil(t, s.turn(turn).EndedAt)
}
