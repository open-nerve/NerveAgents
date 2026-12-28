package sessions

import (
	"bytes"
	"encoding/json"
	"fmt"

	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// This file turns rows into what the pages get. The errors of encoding/json may
// quote the content, so only their types are passed on.

// The kinds of records whose names in the database matter to the server. The
// timeline shows an approval_requested as approval, together with its state.
const (
	kindApprovalRequested = string(protocol.ApprovalRequestedRecordKindApprovalRequested)
	kindApprovalResolved  = string(protocol.ApprovalResolvedRecordKindApprovalResolved)
	kindTurnEnd           = string(protocol.TurnEndRecordKindTurnEnd)
	kindNotice            = string(protocol.NoticeRecordKindNotice)
)

// sessionView is a session with the turn that is in progress, which is nil if
// there is none.
func sessionView(row dbgen.Session, active *dbgen.Turn) (protocol.Session, error) {
	view := protocol.Session{
		ID: row.ID, ProjectID: row.ProjectID, Agent: protocol.AgentKind(row.Agent), Title: row.Title,
		CreatedAt: protocol.Timestamp(protocol.FormatTime(row.CreatedAt)),
		UpdatedAt: protocol.Timestamp(protocol.FormatTime(row.UpdatedAt)),
	}
	if err := json.Unmarshal(row.ChosenOptions, &view.ChosenOptions); err != nil {
		return protocol.Session{}, fmt.Errorf("decode the chosen options of a session: %T", err)
	}
	if row.Options != nil {
		if err := json.Unmarshal(*row.Options, &view.Options); err != nil {
			return protocol.Session{}, fmt.Errorf("decode the options of a session: %T", err)
		}
	}
	if active != nil {
		current, err := turnView(*active)
		if err != nil {
			return protocol.Session{}, err
		}
		view.CurrentTurn = &current
	}
	return view, nil
}

func turnView(row dbgen.Turn) (protocol.Turn, error) {
	view := protocol.Turn{
		ID: row.ID, Index: int(row.Number), Status: protocol.TurnStatus(row.Status),
		StartedAt: protocol.Timestamp(protocol.FormatTime(row.StartedAt)),
	}
	if row.EndedAt != nil {
		ended := protocol.FormatTime(*row.EndedAt)
		view.EndedAt = &ended
	}
	if row.Usage != nil {
		if err := json.Unmarshal(*row.Usage, &view.Usage); err != nil {
			return protocol.Turn{}, fmt.Errorf("decode the usage of a turn: %T", err)
		}
	}
	return view, nil
}

// timelineRecord is a record with the state of its approval, if it has one. Other
// queries for the timeline should select the same columns, so that their rows can
// be converted. An approval_resolved has no place in the timeline.
func timelineRecord(row dbgen.ListTimelineRecordsRow) (protocol.TimelineRecord, error) {
	view := protocol.TimelineRecord{
		ID: row.ID, TurnID: row.TurnID, At: protocol.FormatTime(row.At), Kind: row.Kind, MessageID: row.NativeID, Body: row.Body,
	}
	if row.ApprovalStatus == nil {
		return view, nil
	}
	view.Kind = string(protocol.ApprovalTimelineRecordKindApproval)
	fields := map[string]json.RawMessage{}
	if err := json.Unmarshal(row.Body, &fields); err != nil {
		return protocol.TimelineRecord{}, fmt.Errorf("decode the body of an approval: %T", err)
	}
	state, err := encode(approvalState(*row.ApprovalStatus, row.ApprovalOptionID))
	if err != nil {
		return protocol.TimelineRecord{}, err
	}
	fields["state"] = state
	view.Body, err = encode(fields)
	return view, err
}

func approvalState(status string, optionID *string) protocol.ApprovalState {
	return protocol.ApprovalState{Status: protocol.ApprovalStateStatus(status), OptionID: optionID}
}

// encode writes JSON without escaping <, > and &, which would make a text up to
// six times as long.
func encode(value any) (json.RawMessage, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, fmt.Errorf("encode a %T: %T", value, err)
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), nil
}
