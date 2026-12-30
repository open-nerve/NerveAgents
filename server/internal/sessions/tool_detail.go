package sessions

import (
	"context"
	"errors"
	"net/http"
	"reflect"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// DetailReadTimeout includes access checks, queueing, waiting, and revalidation.
const DetailReadTimeout = 10 * time.Second

func (s *Service) handleToolDetail(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), DetailReadTimeout)
	defer cancel()
	w.Header().Set("Cache-Control", "no-store")
	session, err := httpx.PathID(r, "id", protocol.ErrorCodeSessionNotFound)
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	login := auth.WebSessionID(ctx)
	if login == "" {
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeUnauthorized, "sign in first"))
		return
	}
	key := chi.URLParam(r, "callKey")
	if !toolID.MatchString(key) {
		httpx.WriteError(w, r, apierr.SessionNotFound())
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, 1024)
	req, err := httpx.ReadUniqueBody[protocol.ToolDetailReadRequest](w, r, "ToolDetailReadRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if req.Epoch != s.epoch || r.URL.RawQuery != "" {
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeInvalidRequest, "invalid tool detail request"))
		return
	}
	answer := protocol.ToolDetailResponse{View: req.View, Epoch: req.Epoch, SessionID: protocol.ToolIdentifier(session), CallKey: protocol.ToolIdentifier(key)}
	fail := func(reason protocol.ToolReadFailure) {
		answer.OK, answer.Detail, answer.Reason = false, nil, &reason
		httpx.WriteJSON(w, http.StatusOK, answer)
	}
	d := s.details
	if d == nil {
		fail("unavailable")
		return
	}
	q, why := d.begin(ctx, login, session)
	if why != "" {
		fail(why)
		return
	}
	defer d.end(q)

	// Register before asking again about the login. Revocation before
	// registration is found by the lookup, revocation after it by Revoke.
	if !d.authorize(q, w, r, fail) {
		return
	}
	target, why := s.detailTarget(q, key)
	if cause := q.interrupted(); cause != "" {
		fail(cause)
		return
	}
	if why == "deleted" {
		httpx.WriteError(w, r, apierr.SessionNotFound())
		return
	}
	if why != "" {
		fail(why)
		return
	}
	d.bind(q, string(target.read.ProjectID), target.record)
	// Close the gap between reading a row and being cancellable by its id.
	if why := s.recheck(q, target); why != "" {
		fail(why)
		return
	}
	target.read.RequestID = protocol.ToolIdentifier(ids.New())
	pending, why := d.gateway.BeginDetail(q.ctx, target.read)
	if why != "" {
		fail(why)
		return
	}
	defer pending.Close()
	result, why := pending.Wait()
	if cause := q.interrupted(); cause != "" {
		fail(cause)
		return
	}
	if why != "" {
		fail(why)
		return
	}

	if result.Detail != nil && result.Detail.Source == "history" {
		switch target.history {
		case "unsupported":
			fail("unsupported")
			return
		case "unknown":
			fail("unavailable")
			return
		}
	}
	answer.OK, answer.Detail, answer.Reason = result.OK, result.Detail, result.Reason
	// Re-encoding can expand the text. Validate again against the browser
	// envelope, which omits all native identifiers and internal routing keys.
	encoded, err := protocol.Marshal(answer)
	if err != nil || protocol.Validate("ToolDetailResponse", encoded) != nil {
		fail("unavailable")
		return
	}
	if !d.authorize(q, w, r, fail) {
		return
	}
	if why := s.recheck(q, target); why != "" {
		fail(why)
		return
	}
	if req.Epoch != s.epoch || !pending.Current() {
		fail("stale")
		return
	}
	if cause := q.interrupted(); cause != "" {
		fail(cause)
		return
	}
	httpx.WriteEncoded(w, http.StatusOK, encoded)
}

func (d *Details) authorize(q *detailRequest, w http.ResponseWriter, r *http.Request, fail func(protocol.ToolReadFailure)) bool {
	valid, err := d.valid(q.ctx, q.login)
	if why := q.interrupted(); why != "" {
		fail(why)
		return false
	}
	if err != nil {
		fail("unavailable")
		return false
	}
	if !valid {
		httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeUnauthorized, "sign in first"))
		return false
	}
	return true
}

type detailTarget struct {
	record  int64
	history protocol.ToolCapability
	read    protocol.ToolDetailRead
}

// This single SELECT checks membership, deletion and machine removal in one
// snapshot. The compound foreign keys bind each confirmed reference to the
// original session, turn, thread and native turn in the given scope.
func (s *Service) detailTarget(q *detailRequest, key string) (detailTarget, protocol.ToolReadFailure) {
	var none detailTarget
	row, err := s.store.Read().GetToolDetailTarget(q.ctx, dbgen.GetToolDetailTargetParams{SessionID: q.session, CallKey: key})
	if errors.Is(err, pgx.ErrNoRows) {
		return none, "deleted"
	}
	if err != nil {
		return none, "unavailable"
	}
	if s.isClosed(row.ProjectID) {
		return none, "deleted"
	}
	if row.ProtocolVersion == nil {
		return none, "offline"
	}
	if int(*row.ProtocolVersion) != protocol.Version {
		// A rejected hello can update the last authenticated version. Only
		// a matching protocol can have a live connection. BeginDetail binds
		// to that connection and checks its actual reader under lock.
		if _, active := s.details.gateway.ActiveVersion(row.MachineID); !active {
			return none, "upgrade_required"
		}
	}

	c := row.ToolCall
	summary := protocol.ToolSummary{Status: protocol.ToolStatus(c.Status), Runtime: protocol.ToolCapability(c.Runtime), History: protocol.ToolCapability(c.History)}
	availability := detailAvailability(c.RefState, summary)
	switch availability {
	case "ambiguous":
		return none, "ambiguous"
	case "available":
	case "unsupported":
		return none, "unsupported"
	default:
		return none, "unavailable"
	}
	if c.Driver == nil || *c.Driver != row.Agent || c.Format == nil || c.BindingVersion == nil || c.ScopeID == nil || c.ItemID == nil || c.ItemType == nil || c.ThreadID == nil {
		return none, "unavailable"
	}
	phase := protocol.ToolDetailReadPhaseHistory
	if c.Status == "running" || c.Status == "pending" {
		if row.Ended {
			return none, "finished"
		}
		phase = protocol.ToolDetailReadPhaseRuntime
	}
	ref := protocol.ToolRef{
		Driver: protocol.ToolRefDriver(*c.Driver), Format: protocol.ToolRefFormat(*c.Format),
		ScopeID: protocol.ToolIdentifier(*c.ScopeID), State: protocol.ToolRefState(*c.RefState),
		ThreadID: (*protocol.ToolIdentifier)(c.ThreadID), NativeTurnID: (*protocol.ToolIdentifier)(c.NativeTurnID),
		ItemID: (*protocol.ToolIdentifier)(c.ItemID), ItemType: (*protocol.ToolItemType)(c.ItemType),
		BindingVersion: int(*c.BindingVersion),
	}
	read := protocol.ToolDetailRead{
		Type: "tool_detail_read", MachineID: protocol.ToolIdentifier(row.MachineID), ProjectID: protocol.ToolIdentifier(row.ProjectID), Cwd: row.Path,
		SessionID: protocol.ToolIdentifier(c.SessionID), TurnID: protocol.ToolIdentifier(c.TurnID), CallKey: protocol.ToolIdentifier(c.CallKey),
		BindingVersion: ref.BindingVersion, Ref: ref, Phase: phase,
	}
	return detailTarget{record: c.RecordID, history: summary.History, read: read}, ""
}

func (s *Service) recheck(q *detailRequest, original detailTarget) protocol.ToolReadFailure {
	current, why := s.detailTarget(q, string(original.read.CallKey))
	if cause := q.interrupted(); cause != "" {
		return cause
	}
	if why != "" {
		return why
	}
	if current.read.Phase != original.read.Phase {
		return "finished"
	}
	original.read.RequestID = ""
	if !reflect.DeepEqual(current, original) {
		return "stale"
	}
	return ""
}
