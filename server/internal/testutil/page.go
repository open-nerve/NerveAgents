package testutil

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// Page makes requests as the web page does.
type Page struct {
	t       testing.TB
	handler http.Handler
}

// NewPage returns a Page for the server behind handler.
func NewPage(t testing.TB, handler http.Handler) *Page { return &Page{t: t, handler: handler} }

// RequestOption changes a request before it is sent.
type RequestOption func(*http.Request)

// Until has the client go away when ctx ends.
func Until(ctx context.Context) RequestOption {
	return func(r *http.Request) { *r = *r.WithContext(ctx) }
}

// WithKey replaces the key that the request would have.
func WithKey(key string) RequestOption {
	return func(r *http.Request) { r.Header.Set("Idempotency-Key", key) }
}

// answers is what each route says when it succeeds.
var answers = []struct {
	route      *regexp.Regexp
	status     int
	definition string
}{
	{route(`POST /login`), http.StatusOK, "Me"},
	{route(`GET /me`), http.StatusOK, "Me"},
	{route(`POST /logout`), http.StatusNoContent, ""},
	{route(`POST /password`), http.StatusNoContent, ""},
	{route(`GET /enroll-codes`), http.StatusOK, "EnrollCodeList"},
	{route(`POST /enroll-codes`), http.StatusCreated, "CreatedEnrollCode"},
	{route(`DELETE /enroll-codes/[^/]+`), http.StatusNoContent, ""},
	{route(`POST /edge/enroll`), http.StatusCreated, "EnrollResponse"},
	{route(`GET /machines(\?view=2)?`), http.StatusOK, "MachineList"},
	{route(`GET /machines/[^/]+`), http.StatusOK, "Machine"},
	{route(`PATCH /machines/[^/]+`), http.StatusOK, "Machine"},
	{route(`DELETE /machines/[^/]+`), http.StatusNoContent, ""},
	{route(`GET /machines/[^/]+/projects`), http.StatusOK, "ProjectList"},
	{route(`POST /machines/[^/]+/projects`), http.StatusCreated, "Project"},
	{route(`GET /projects/[^/]+`), http.StatusOK, "Project"},
	{route(`PATCH /projects/[^/]+`), http.StatusOK, "Project"},
	{route(`DELETE /projects/[^/]+`), http.StatusNoContent, ""},
	{route(`GET /projects/[^/]+/options\?.*`), http.StatusOK, "SessionOptions"},
	{route(`GET /projects/[^/]+/sessions`), http.StatusOK, "SessionList"},
	{route(`POST /projects/[^/]+/sessions`), http.StatusCreated, "Session"},
	{route(`GET /sessions/[^/]+`), http.StatusOK, "Session"},
	{route(`PATCH /sessions/[^/]+`), http.StatusOK, "Session"},
	{route(`DELETE /sessions/[^/]+`), http.StatusNoContent, ""},
	{route(`GET /sessions/[^/]+/records(\?.*)?`), http.StatusOK, "RecordPage"},
	{route(`GET /sessions/[^/]+/segments/[^/]+/records\?.*`), http.StatusOK, "SegmentPage"},
	{route(`GET /sessions/[^/]+/approvals/pending\?.*`), http.StatusOK, "PendingPage"},
	{route(`GET /sessions/[^/]+/timeline/changes\?.*`), http.StatusOK, "ChangesPage"},
	{route(`POST /sessions/[^/]+/tools/[^/]+/detail`), http.StatusOK, "ToolDetailResponse"},
	{route(`POST /sessions/[^/]+/prompt`), http.StatusAccepted, "PromptResponse"},
	{route(`POST /sessions/[^/]+/prompt\?view=2`), http.StatusAccepted, "PromptResponse"},
	{route(`POST /sessions/[^/]+/cancel\?view=2`), http.StatusAccepted, "CommandAccepted"},
	{route(`POST /sessions/[^/]+/options\?view=2`), http.StatusOK, "Session"},
	{route(`POST /sessions/[^/]+/approvals/[^/]+/answer\?view=2`), http.StatusAccepted, "AnswerApprovalResponseV2"},
	{route(`POST /sessions/[^/]+/cancel`), http.StatusAccepted, "CommandAccepted"},
	{route(`POST /sessions/[^/]+/approvals/[^/]+/answer`), http.StatusAccepted, "CommandAccepted"},
	{route(`POST /sessions/[^/]+/options`), http.StatusOK, "Session"},
}

func route(pattern string) *regexp.Regexp { return regexp.MustCompile("^" + pattern + "$") }

// Send makes a request, a POST with a new key, and checks that the answer has the
// format of the protocol. It can be called from any goroutine.
func (p *Page) Send(method, path, body string, options ...RequestOption) *httptest.ResponseRecorder {
	p.t.Helper()
	r := httptest.NewRequest(method, path, strings.NewReader(body))
	if method == http.MethodPost {
		WithKey(ids.New())(r)
	}
	for _, o := range options {
		o(r)
	}
	res := httptest.NewRecorder()
	p.handler.ServeHTTP(res, r)

	definition := "ErrorBody"
	if res.Code < 400 {
		for _, a := range answers {
			if a.route.MatchString(method + " " + path) {
				assert.Equal(p.t, a.status, res.Code, "%s %s", method, path)
				definition = a.definition
				if definition == "RecordPage" && r.URL.Query().Get("view") == "2" {
					definition = "HistoryPage"
				}
			}
		}
	}
	if definition == "" {
		assert.Empty(p.t, res.Body.String())
	} else {
		assert.NoError(p.t, protocol.Validate(definition, res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	}
	return res
}

// Sending is Send for a request that has to wait.
func (p *Page) Sending(method, path, body string, options ...RequestOption) <-chan *httptest.ResponseRecorder {
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() { done <- p.Send(method, path, body, options...) }()
	return done
}

// Decode returns the body of an answer that has to be a success.
func Decode[T any](t testing.TB, res *httptest.ResponseRecorder) T {
	t.Helper()
	require.Less(t, res.Code, 400, res.Body.String())
	var body T
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	return body
}

// RequireError checks the status and the code of an answer that has to be an error.
func RequireError(t testing.TB, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	require.Equal(t, code, body.Error.Code)
}
