package httpx_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// requireError checks that the response is an error in the common format, and
// returns it.
func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) protocol.ErrorDetail {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	assert.Equal(t, "application/json", res.Header().Get("Content-Type"))
	body, err := protocol.Decode[protocol.ErrorBody]("ErrorBody", res.Body.Bytes())
	require.NoError(t, err, res.Body.String())
	assert.Equal(t, code, body.Error.Code)
	return body.Error
}

func serve(h http.Handler, method, path, body string) *httptest.ResponseRecorder {
	res := httptest.NewRecorder()
	h.ServeHTTP(res, httptest.NewRequest(method, path, strings.NewReader(body)))
	return res
}

func failWith(err error) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) { httpx.WriteError(w, r, err) }
}

func TestWriteError_EveryCodeHasItsStatus(t *testing.T) {
	want := map[protocol.ErrorCode]int{
		protocol.ErrorCodeUnauthorized:           401,
		protocol.ErrorCodePasswordIncorrect:      403,
		protocol.ErrorCodeOriginMismatch:         403,
		protocol.ErrorCodeMachineNotFound:        404,
		protocol.ErrorCodeProjectNotFound:        404,
		protocol.ErrorCodeSessionNotFound:        404,
		protocol.ErrorCodeMachineOffline:         409,
		protocol.ErrorCodeTurnInProgress:         409,
		protocol.ErrorCodeNoTurnInProgress:       409,
		protocol.ErrorCodeApprovalNotPending:     409,
		protocol.ErrorCodeDirDuplicate:           409,
		protocol.ErrorCodeEnrollCodeInvalid:      409,
		protocol.ErrorCodeEnrollCodeExpired:      409,
		protocol.ErrorCodeEnrollCodeUsed:         409,
		protocol.ErrorCodeEnrollCodeRevoked:      409,
		protocol.ErrorCodeRateLimited:            429,
		protocol.ErrorCodeInvalidRequest:         400,
		protocol.ErrorCodeCommandUndelivered:     504,
		protocol.ErrorCodeCommandResultUnknown:   504,
		protocol.ErrorCodeInternal:               500,
		protocol.ErrorCodeStorageError:           500,
		protocol.ErrorCodeAdapterExited:          422,
		protocol.ErrorCodeAgentCommandNotAllowed: 422,
		protocol.ErrorCodeAgentNotInstalled:      422,
		protocol.ErrorCodeAgentNotSignedIn:       422,
		protocol.ErrorCodeAgentVersionTooOld:     422,
		protocol.ErrorCodeDirNotADirectory:       422,
		protocol.ErrorCodeDirNotAllowed:          422,
		protocol.ErrorCodeDirNotFound:            422,
		protocol.ErrorCodeDirNotResponding:       422,
		protocol.ErrorCodeNativeSessionLost:      422,
		protocol.ErrorCodeOptionInvalid:          422,
		protocol.ErrorCodePasswordTooWeak:        422,
		protocol.ErrorCodeSessionInUse:           422,
		protocol.ErrorCodeSpoolFull:              422,
	}

	// Whoever adds a code has to decide about its status.
	var schema struct {
		Defs struct {
			ErrorCode struct{ Enum []protocol.ErrorCode }
		} `json:"$defs"`
	}
	data, err := os.ReadFile("../protocol/schema/errors.schema.json")
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(data, &schema))
	require.NotEmpty(t, schema.Defs.ErrorCode.Enum)
	for _, code := range schema.Defs.ErrorCode.Enum {
		assert.Contains(t, want, code)
	}

	for code, status := range want {
		err := fmt.Errorf("wrapped: %w", apierr.New(code, "what happened"))
		detail := requireError(t, serve(failWith(err), "GET", "/", ""), status, code)
		assert.Equal(t, "what happened", detail.Message)
	}
}

func TestWriteError_PassesTheOptionOn(t *testing.T) {
	option := protocol.OptionIDEffort
	err := apierr.FromDetail(protocol.ErrorDetail{Code: protocol.ErrorCodeOptionInvalid, Message: "no", Option: &option})
	detail := requireError(t, serve(failWith(err), "GET", "/", ""), 422, protocol.ErrorCodeOptionInvalid)
	assert.Equal(t, &option, detail.Option)
}

func TestWriteError_AnyOtherError_IsLoggedAndNotShown(t *testing.T) {
	logged := testutil.CaptureLog(t)
	r := chi.NewRouter()
	r.Get("/things/{id}", failWith(errors.New("dial tcp 10.0.0.5:5432: connection refused")))

	res := serve(r, "GET", "/things/some-content", "")

	requireError(t, res, 500, protocol.ErrorCodeInternal)
	assert.NotContains(t, res.Body.String(), "10.0.0.5")
	assert.Contains(t, logged.String(), `"level":"ERROR"`)
	assert.Contains(t, logged.String(), "connection refused")
	assert.Contains(t, logged.String(), "/things/{id}")
	assert.NotContains(t, logged.String(), "some-content")
}

// A 500 says that nothing has changed, which nobody knows here. Whatever else the error
// says does not count.
func TestWriteError_OutcomeUnknown_IsNoFailure(t *testing.T) {
	logged := testutil.CaptureLog(t)
	unknown := fmt.Errorf("commit: %w: %s", store.ErrOutcomeUnknown, "connection refused")
	for _, err := range []error{unknown, errors.Join(apierr.New(protocol.ErrorCodeSessionNotFound, "no"), unknown)} {
		res := serve(failWith(err), "GET", "/", "")
		requireError(t, res, 504, protocol.ErrorCodeCommandResultUnknown)
		assert.NotContains(t, res.Body.String(), "refused")
	}
	assert.Contains(t, logged.String(), `"level":"ERROR"`)
	assert.Contains(t, logged.String(), "connection refused")
}

// PostgreSQL quotes the value that it does not like.
func TestWriteError_RefusalByTheDatabase_IsLoggedWithoutItsMessage(t *testing.T) {
	logged := testutil.CaptureLog(t)
	err := fmt.Errorf("store the title: %w", &pgconn.PgError{
		Severity: "ERROR", Code: "22P02", Message: `invalid input syntax for type json: "my secret"`, Detail: "my secret",
	})
	requireError(t, serve(failWith(err), "GET", "/", ""), 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), "store the title")
	assert.Contains(t, logged.String(), "22P02")
	assert.NotContains(t, logged.String(), "my secret")
}

func TestWriteError_ValueThatCannotBeEncoded_IsNotLogged(t *testing.T) {
	logged := testutil.CaptureLog(t)
	_, err := pgtype.NewMap().Encode(pgtype.UUIDOID, pgtype.BinaryFormatCode, "my secret", nil)
	require.ErrorContains(t, err, "my secret")
	requireError(t, serve(failWith(fmt.Errorf("find it: %w", err)), "GET", "/", ""), 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), "find it")
	assert.NotContains(t, logged.String(), "my secret")
}

func TestWriteError_ClientIsGone_IsNoFaultOfTheServer(t *testing.T) {
	logged := testutil.CaptureLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := httptest.NewRequest("GET", "/", nil)

	httpx.WriteError(httptest.NewRecorder(), r.WithContext(ctx), fmt.Errorf("query: %w", context.Canceled))
	assert.NotContains(t, logged.String(), "ERROR")

	// Something else went wrong at the same time.
	httpx.WriteError(httptest.NewRecorder(), r.WithContext(ctx), errors.New("disk full"))
	assert.Contains(t, logged.String(), "ERROR")
}

func TestWriteJSON_BodyThatCannotBeWritten_IsAnInternalError(t *testing.T) {
	logged := testutil.CaptureLog(t)
	res := serve(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusOK, map[string]any{"a": make(chan int)})
	}), "GET", "/", "")
	requireError(t, res, 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), `"level":"ERROR"`)
}

func TestWriteJSON_IsNeitherCachedNorGuessedAt(t *testing.T) {
	res := serve(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		httpx.WriteJSON(w, http.StatusCreated, map[string]string{"text": "<b>&"})
	}), "GET", "/", "")
	assert.Equal(t, http.StatusCreated, res.Code)
	assert.JSONEq(t, `{"text":"<b>&"}`, res.Body.String())
	assert.Equal(t, "no-store", res.Header().Get("Cache-Control"))
	assert.Equal(t, "nosniff", res.Header().Get("X-Content-Type-Options"))
}

func readLogin(w http.ResponseWriter, r *http.Request) {
	req, err := httpx.ReadBody[protocol.LoginRequest](w, r, "LoginRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	httpx.WriteJSON(w, http.StatusOK, map[string]int{"length": len(req.Password)})
}

func TestReadBody_UpToOneMiB(t *testing.T) {
	const wrapping = len(`{"password":""}`)
	largest := `{"password":"` + strings.Repeat("x", 1<<20-wrapping) + `"}`
	require.Len(t, largest, 1<<20)

	res := serve(http.HandlerFunc(readLogin), "POST", "/", largest)
	assert.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, fmt.Sprintf(`{"length":%d}`, 1<<20-wrapping), res.Body.String())

	requireError(t, serve(http.HandlerFunc(readLogin), "POST", "/", largest+" "), 413, protocol.ErrorCodeInvalidRequest)
}

func TestReadBody_NotWhatTheDefinitionSays_IsRefusedWithoutQuotingIt(t *testing.T) {
	logged := testutil.CaptureLog(t)
	for name, body := range map[string]string{
		"empty":               ``,
		"not JSON":            `leaked`,
		"not an object":       `"leaked"`,
		"missing field":       `{}`,
		"empty password":      `{"password":""}`,
		"wrong type":          `{"password":["leaked"]}`,
		"unknown field":       `{"password":"leaked","leaked":1}`,
		"other case":          `{"Password":"leaked"}`,
		"repeated, last bad":  `{"password":"leaked","password":""}`,
		"something behind it": `{"password":"leaked"}{"password":"leaked"}`,
		"not UTF-8":           "{\"password\":\"leaked\xff\"}",
	} {
		t.Run(name, func(t *testing.T) {
			res := serve(http.HandlerFunc(readLogin), "POST", "/", body)
			requireError(t, res, 400, protocol.ErrorCodeInvalidRequest)
			assert.NotContains(t, res.Body.String(), "leaked")
		})
	}
	assert.NotContains(t, logged.String(), "leaked")
}

// The value that is used has to be the one that was checked.
func TestReadBody_RepeatedField_TheLastOneCounts(t *testing.T) {
	res := serve(http.HandlerFunc(readLogin), "POST", "/", `{"password":"","password":"12345"}`)
	assert.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, `{"length":5}`, res.Body.String())
}

func TestReadBody_NoSuchDefinition_IsAFaultOfTheServer(t *testing.T) {
	testutil.CaptureLog(t)
	res := serve(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, err := httpx.ReadBody[protocol.LoginRequest](w, r, "NoSuchDefinition")
		httpx.WriteError(w, r, err)
	}), "POST", "/", `{}`)
	requireError(t, res, 500, protocol.ErrorCodeInternal)
}

func TestPathID(t *testing.T) {
	r := chi.NewRouter()
	r.Get("/machines/{id}", func(w http.ResponseWriter, r *http.Request) {
		id, err := httpx.PathID(r, "id", protocol.ErrorCodeMachineNotFound)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		httpx.WriteJSON(w, http.StatusOK, id)
	})

	id := ids.New()
	res := serve(r, "GET", "/machines/"+id, "")
	assert.Equal(t, http.StatusOK, res.Code)
	assert.JSONEq(t, `"`+id+`"`, res.Body.String())

	for _, bad := range []string{"1", strings.ToUpper(id), "%00", id + "%20", "%ff"} {
		requireError(t, serve(r, "GET", "/machines/"+bad, ""), 404, protocol.ErrorCodeMachineNotFound)
	}
}

func TestWithID(t *testing.T) {
	testutil.CaptureLog(t)
	id := ids.New()
	handle := func(status int, body any, err error) http.Handler {
		r := chi.NewRouter()
		r.Get("/things/{id}", httpx.WithID(status, protocol.ErrorCodeMachineNotFound,
			func(_ http.ResponseWriter, _ *http.Request, got string) (any, error) {
				assert.Equal(t, id, got)
				return body, err
			}))
		return r
	}
	res := serve(handle(201, []int{1}, nil), "GET", "/things/"+id, "")
	assert.Equal(t, 201, res.Code)
	assert.JSONEq(t, `[1]`, res.Body.String())
	res = serve(handle(204, nil, nil), "GET", "/things/"+id, "")
	assert.Equal(t, 204, res.Code)
	assert.Empty(t, res.Body.String())
	refused := apierr.New(protocol.ErrorCodeDirDuplicate, "again")
	requireError(t, serve(handle(204, nil, refused), "GET", "/things/"+id, ""), 409, protocol.ErrorCodeDirDuplicate)
	requireError(t, serve(handle(200, nil, assert.AnError), "GET", "/things/"+id, ""), 500, protocol.ErrorCodeInternal)
	requireError(t, serve(handle(200, nil, nil), "GET", "/things/x", ""), 404, protocol.ErrorCodeMachineNotFound)
}

func TestNotFoundAndMethodNotAllowed_UseTheCommonFormat(t *testing.T) {
	r := chi.NewRouter()
	r.NotFound(httpx.NotFound)
	r.MethodNotAllowed(httpx.MethodNotAllowed)
	r.Route("/api", func(r chi.Router) {
		r.Group(func(r chi.Router) {
			r.Get("/things/{id}", readLogin)
			r.Delete("/things/{id}", readLogin)
		})
	})

	for _, path := range []string{"/", "/other", "/api", "/api/", "/api/other", "/api/things/1/2"} {
		requireError(t, serve(r, "GET", path, ""), 404, protocol.ErrorCodeInvalidRequest)
	}
	res := serve(r, "POST", "/api/things/1", "")
	requireError(t, res, 405, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, "GET, DELETE", res.Header().Get("Allow"))
	requireError(t, serve(r, "BREW", "/api/things/1", ""), 405, protocol.ErrorCodeInvalidRequest)
}

type secretValue struct{ text string }

func TestRecover_AnswersInTheCommonFormat_AndLogsWhereNotWhat(t *testing.T) {
	for name, tc := range map[string]struct {
		value  any
		logged string
	}{
		"text":  {"my secret", "string"},
		"value": {secretValue{"my secret"}, "httpx_test.secretValue"},
		"error": {errors.New("my secret"), "*errors.errorString"},
	} {
		t.Run(name, func(t *testing.T) {
			logged := testutil.CaptureLog(t)
			res := serve(httpx.Recover(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
				panic(tc.value)
			})), "POST", "/my-secret-path", "my secret body")

			requireError(t, res, 500, protocol.ErrorCodeInternal)
			assert.Contains(t, logged.String(), `"level":"ERROR"`)
			assert.Contains(t, logged.String(), tc.logged)
			assert.Contains(t, logged.String(), "httpx_test.go", "the stack")
			for _, content := range []string{"my secret", "my-secret"} {
				assert.NotContains(t, logged.String(), content)
				assert.NotContains(t, res.Body.String(), content)
			}
		})
	}
}

func TestRecover_FaultFoundByTheRuntime_IsNamed(t *testing.T) {
	logged := testutil.CaptureLog(t)
	res := serve(httpx.Recover(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader([]int{}[len(r.Header)])
	})), "GET", "/", "")
	requireError(t, res, 500, protocol.ErrorCodeInternal)
	assert.Contains(t, logged.String(), "index out of range [0] with length 0")
}

func TestRecover_AbortedByTheHandler_IsPassedOn(t *testing.T) {
	logged := testutil.CaptureLog(t)
	for _, value := range []error{http.ErrAbortHandler, fmt.Errorf("my secret: %w", http.ErrAbortHandler)} {
		h := httpx.Recover(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { panic(value) }))
		// net/http is silent about this very value only.
		assert.PanicsWithValue(t, http.ErrAbortHandler, func() { serve(h, "GET", "/", "") })
	}
	assert.Empty(t, logged.String())
}

// The client must not take half an answer, with an error behind it, for the
// whole one.
func TestRecover_AnswerHasBegun_BreaksTheConnection(t *testing.T) {
	logged := testutil.CaptureLog(t)
	h := httpx.Recover(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
		panic("broke")
	}))
	assert.PanicsWithValue(t, http.ErrAbortHandler, func() { serve(h, "GET", "/", "") })
	assert.Contains(t, logged.String(), `"level":"ERROR"`)
}

// Web sockets take over the connection.
func TestRecover_ConnectionCanStillBeTakenOver(t *testing.T) {
	server := httptest.NewServer(httpx.Recover(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		conn, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			_, _ = conn.Write([]byte("HTTP/1.1 418 I'm a teapot\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"))
			_ = conn.Close()
		}
	})))
	defer server.Close()
	res, err := http.Get(server.URL)
	require.NoError(t, err)
	require.NoError(t, res.Body.Close())
	assert.Equal(t, http.StatusTeapot, res.StatusCode)
}
