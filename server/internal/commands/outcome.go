package commands

import (
	"encoding/json"
	"errors"
	"log/slog"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Outcome is how a command has ended.
type Outcome struct {
	Status protocol.CommandStatus // done, failed or undelivered
	Result json.RawMessage        // only when done, and not for every kind
	Err    *apierr.Error          // unless done
	// Private hand-off for a prompt whose delivery was uncertain. The session
	// hook sees it in this transaction. It is not a result or an API error.
	PromptBinding string `json:"-"`
}

// failure is the outcome of a command for which the user could do nothing.
func failure(message string) Outcome {
	return Outcome{Status: protocol.CommandStatusFailed, Err: apierr.New(protocol.ErrorCodeInternal, message)}
}

func undelivered() Outcome {
	return Outcome{Status: protocol.CommandStatusUndelivered, Err: apierr.New(protocol.ErrorCodeCommandUndelivered,
		"the command has not reached the machine, and was not carried out")}
}

// outcomeOf turns what a machine reports about a command into its outcome. The
// protocol leaves the form of the result open, as it depends on the kind.
func outcomeOf(c dbgen.Command, r protocol.SeenCommand) Outcome {
	if r.Error != nil {
		outcome := Outcome{Status: protocol.CommandStatusFailed, Err: apierr.FromDetail(*r.Error)}
		if !r.OK && r.PromptBinding != nil && r.Error.Code == protocol.ErrorCodeCommandResultUnknown && c.Kind == string(protocol.CommandKindPrompt) {
			outcome.PromptBinding = string(*r.PromptBinding)
		}
		return outcome
	}
	if err := checkResult(protocol.CommandKind(c.Kind), r.Result); err != nil {
		slog.Error("the result of a command is not valid", "command", c.ID, "machine", c.MachineID, "kind", c.Kind, "reason", err)
		return failure("the machine sent a result that is not valid")
	}
	outcome := Outcome{Status: protocol.CommandStatusDone}
	if r.Result != nil {
		outcome.Result = *r.Result
	}
	return outcome
}

// The definition of the result of each kind that has one.
var resultDefinitions = map[protocol.CommandKind]string{
	protocol.CommandKindCheckDir:    "CheckDirResult",
	protocol.CommandKindListOptions: "ListOptionsResult",
	protocol.CommandKindPrompt:      "PromptResult",
	protocol.CommandKindSetOption:   "SetOptionResult",
}

// checkResult returns errors that quote nothing.
func checkResult(kind protocol.CommandKind, result *json.RawMessage) error {
	definition, wanted := resultDefinitions[kind]
	switch {
	case wanted && result == nil:
		return errors.New("missing")
	case wanted:
		return protocol.Validate(definition, *result)
	case result == nil:
		return nil
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(*result, &fields); err != nil || len(fields) > 0 {
		return errors.New("not empty")
	}
	return nil
}

// errorOf returns why a command has not been done, or nil.
func errorOf(c dbgen.Command) *apierr.Error {
	if c.Error == nil {
		return nil
	}
	var detail protocol.ErrorDetail
	if err := json.Unmarshal(*c.Error, &detail); err != nil {
		return failure("the error of the command cannot be read").Err // the server has written it itself
	}
	return apierr.FromDetail(detail)
}
