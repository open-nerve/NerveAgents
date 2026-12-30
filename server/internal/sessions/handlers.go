package sessions

import (
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/idempotency"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
)

type handler = func(w http.ResponseWriter, r *http.Request, id string) (any, error)

// Routes adds the routes of the web page to r, which has to see to the login. once
// is idempotency.Service.Wrap, for those that must not be carried out twice; what it
// keeps of the requests about a session goes with the session.
func (s *Service) Routes(r chi.Router, once func(http.Handler) http.Handler) {
	project := func(status int, fn handler) http.HandlerFunc {
		return httpx.WithID(status, protocol.ErrorCodeProjectNotFound, fn)
	}
	session := func(status int, fn handler) http.HandlerFunc {
		return httpx.WithID(status, protocol.ErrorCodeSessionNotFound, fn)
	}
	r.Get("/projects/{id}/sessions", project(http.StatusOK, s.handleList))
	r.With(once).Post("/projects/{id}/sessions", project(http.StatusCreated, s.handleCreate))
	r.Get("/sessions/{id}", session(http.StatusOK, s.handleGet))
	r.Patch("/sessions/{id}", session(http.StatusOK, s.handleRename))
	r.Delete("/sessions/{id}", session(http.StatusNoContent, s.handleRemove))
	r.Get("/sessions/{id}/records", session(http.StatusOK, s.handleRecords))
	r.Get("/sessions/{id}/segments/{segmentId}/records", session(http.StatusOK, s.historyHandler(historyMembers)))
	r.Get("/sessions/{id}/approvals/pending", session(http.StatusOK, s.historyHandler(historyPending)))
	r.Get("/sessions/{id}/timeline/changes", session(http.StatusOK, s.historyHandler(historyChanges)))

	r.Post("/sessions/{id}/tools/{callKey}/detail", s.handleToolDetail)

	r = r.With(idempotency.OfSession)
	r.With(checkView(s, "PromptRequestV2", func(v protocol.PromptRequestV2) protocol.ToolIdentifier { return v.Epoch }), once).
		Post("/sessions/{id}/prompt", session(http.StatusAccepted, s.handlePrompt))
	r.With(checkView(s, "CancelRequestV2", func(v protocol.CancelRequestV2) protocol.ToolIdentifier { return v.Epoch }), once).
		Post("/sessions/{id}/cancel", session(http.StatusAccepted, s.handleCancel))
	r.With(checkView(s, "AnswerApprovalRequestV2", func(v protocol.AnswerApprovalRequestV2) protocol.ToolIdentifier { return v.Epoch }), once).
		Post("/sessions/{id}/approvals/{approvalId}/answer", session(http.StatusAccepted, s.handleAnswer))
	r.With(checkView(s, "SetOptionRequestV2", func(v protocol.SetOptionRequestV2) protocol.ToolIdentifier { return v.Epoch }), once).
		Post("/sessions/{id}/options", session(http.StatusOK, s.handleOption))
}

func (s *Service) handleList(_ http.ResponseWriter, r *http.Request, projectID string) (any, error) {
	return s.List(r.Context(), projectID)
}

func (s *Service) handleCreate(w http.ResponseWriter, r *http.Request, projectID string) (any, error) {
	req, err := httpx.ReadBody[protocol.CreateSessionRequest](w, r, "CreateSessionRequest")
	if err != nil {
		return nil, err
	}
	return s.Create(r.Context(), projectID, req.Agent, req.Options)
}

func (s *Service) handleGet(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
	return s.Get(r.Context(), id)
}

func (s *Service) handleRename(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	req, err := httpx.ReadBody[protocol.UpdateSessionRequest](w, r, "UpdateSessionRequest")
	if err != nil {
		return nil, err
	}
	return s.rename(r.Context(), id, req.Title)
}

func (s *Service) handleRemove(_ http.ResponseWriter, r *http.Request, id string) (any, error) {
	return nil, s.Remove(r.Context(), id)
}

func (s *Service) handleRecords(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	view, ok := push.RequestedView(r.URL.RawQuery)
	if ok && view == push.Timeline {
		return s.historyHandler(historyMain)(w, r, id)
	}
	if !ok || r.URL.Query().Has("epoch") || r.URL.Query().Has("around") {
		// Never fall back to numeric ids when a page requested the new format.
		return nil, apierr.New(protocol.ErrorCodeInvalidRequest, "unsupported timeline view")
	}
	before, after, err := positionOf(r)
	if err != nil {
		return nil, err
	}
	return s.page(r.Context(), id, before, after)
}

// positionOf returns the parameters of the request for a page of the timeline, 0 for
// one that is not there.
func positionOf(r *http.Request) (before, after int64, err error) {
	invalid := apierr.New(protocol.ErrorCodeInvalidRequest, "a page has either before or after, a positive integer, or neither")
	query, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil || query.Has("before") && query.Has("after") {
		return 0, 0, invalid
	}
	for name, value := range map[string]*int64{"before": &before, "after": &after} {
		if !query.Has(name) {
			continue
		}
		*value, err = strconv.ParseInt(query.Get(name), 10, 64)
		if err != nil || *value < 1 || len(query[name]) > 1 {
			return 0, 0, invalid
		}
	}
	return before, after, nil
}

func (s *Service) handlePrompt(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	if v, ok := r.Context().Value(checkedCommand{}).(protocol.PromptRequestV2); ok {
		return s.prompt(r.Context(), id, protocol.PromptRequest{Text: v.Text, ExpectedOptions: &v.ExpectedOptions})
	}
	req, err := httpx.ReadBody[protocol.PromptRequest](w, r, "PromptRequest")
	if err != nil {
		return nil, err
	}
	return s.prompt(r.Context(), id, req)
}

func (s *Service) handleCancel(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	if v, ok := r.Context().Value(checkedCommand{}).(protocol.CancelRequestV2); ok {
		return s.cancel(r.Context(), id, &v.ExpectedTurnID)
	}
	data, err := httpx.ReadBytes(w, r)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 { // Older clients sent no body at all.
		return s.cancel(r.Context(), id, nil)
	}
	req, err := httpx.DecodeBody[protocol.CancelRequest]("CancelRequest", data)
	if err != nil {
		return nil, err
	}
	// The protocol strips U+0000. Never let that turn a different id into a match.
	var original protocol.CancelRequest
	if err := json.Unmarshal(data, &original); err != nil {
		return nil, err
	}
	if req.ExpectedTurnID != original.ExpectedTurnID {
		return nil, apierr.New(protocol.ErrorCodeInvalidRequest, "a turn id cannot contain U+0000")
	}
	return s.cancel(r.Context(), id, &req.ExpectedTurnID)
}

func (s *Service) handleAnswer(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	if v, ok := r.Context().Value(checkedCommand{}).(protocol.AnswerApprovalRequestV2); ok {
		return s.answer(r.Context(), id, approvalID(r), v.OptionID, &v.ExpectedTurnID)
	}
	req, err := httpx.ReadBody[protocol.AnswerApprovalRequest](w, r, "AnswerApprovalRequest")
	if err != nil {
		return nil, err
	}
	return s.answer(r.Context(), id, approvalID(r), req.OptionID, nil)
}

// approvalID returns the id of the approval in the path. The machine has made it up,
// so it can contain anything. If that has to be escaped in a path, chi returns it as
// it was sent.
func approvalID(r *http.Request) string {
	id := chi.URLParam(r, "approvalId")
	if r.URL.RawPath == "" {
		return id
	}
	plain, err := url.PathUnescape(id)
	if err != nil {
		return id
	}
	return plain
}

func (s *Service) handleOption(w http.ResponseWriter, r *http.Request, id string) (any, error) {
	if v, ok := r.Context().Value(checkedCommand{}).(protocol.SetOptionRequestV2); ok {
		return s.changeOption(r.Context(), id, v.Option, v.Value)
	}
	req, err := httpx.ReadBody[protocol.SetOptionRequest](w, r, "SetOptionRequest")
	if err != nil {
		return nil, err
	}
	return s.changeOption(r.Context(), id, req.Option, req.Value)
}
