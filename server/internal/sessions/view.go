package sessions

import (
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
	kindUserMessage       = string(protocol.UserMessageTimelineRecordKindUserMessage)
)

// sessionView is a session with the turn that is in progress, which is nil if
// there is none.
func sessionView(row dbgen.Session, active *dbgen.Turn) (protocol.Session, error) {
	chosen, err := chosenOptions(row.ChosenOptions)
	if err != nil {
		return protocol.Session{}, err
	}
	view := protocol.Session{
		ID: row.ID, ProjectID: row.ProjectID, Agent: protocol.AgentKind(row.Agent), Title: row.Title, ChosenOptions: chosen,
		CreatedAt: protocol.Timestamp(protocol.FormatTime(row.CreatedAt)),
		UpdatedAt: protocol.Timestamp(protocol.FormatTime(row.UpdatedAt)),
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

func chosenOptions(stored json.RawMessage) (protocol.ChosenOptions, error) {
	var chosen protocol.ChosenOptions
	if err := json.Unmarshal(stored, &chosen); err != nil {
		return chosen, fmt.Errorf("decode the chosen options of a session: %T", err)
	}
	return chosen, nil
}

// sessionWithTurnView is sessionView for a row that has both.
func sessionWithTurnView(row dbgen.GetSessionWithTurnRow) (protocol.Session, error) {
	var active *dbgen.Turn
	if row.TurnID != nil {
		active = &dbgen.Turn{
			ID: *row.TurnID, SessionID: row.Session.ID, Number: *row.TurnNumber, Status: *row.TurnStatus, StartedAt: *row.TurnStartedAt,
		}
	}
	return sessionView(row.Session, active)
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
		ID: row.ID, TurnID: row.TurnID, At: protocol.FormatTime(row.At), Kind: row.Kind,
	}
	// Rebuild the public shape. Never forward stored JSON or a private
	// identifier just because the record's kind is visible.
	var body any
	switch row.Kind {
	case kindUserMessage:
		body = new(protocol.UserMessageBody)
	case "agent_message":
		view.MessageID = row.NativeID
		body = new(protocol.AgentMessageBody)
	case kindNotice:
		body = new(protocol.NoticeBody)
	case kindTurnEnd:
		body = new(protocol.TurnEndBody)
	case kindApprovalRequested:
		if row.ApprovalStatus == nil {
			return protocol.TimelineRecord{}, fmt.Errorf("missing approval state")
		}
		view.Kind = string(protocol.ApprovalTimelineRecordKindApproval)
		body = new(protocol.ApprovalBody)
	default:
		return protocol.TimelineRecord{}, fmt.Errorf("not a visible timeline record")
	}
	if err := json.Unmarshal(row.Body, body); err != nil {
		return protocol.TimelineRecord{}, fmt.Errorf("decode timeline body: %T", err)
	}
	if approval, ok := body.(*protocol.ApprovalBody); ok {
		approval.State = approvalState(*row.ApprovalStatus, row.ApprovalOptionID)
	}
	var err error
	view.Body, err = protocol.Marshal(body)
	return view, err
}

func approvalState(status string, optionID *string) protocol.ApprovalState {
	return protocol.ApprovalState{Status: protocol.ApprovalStateStatus(status), OptionID: optionID}
}
