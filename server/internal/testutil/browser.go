package testutil

import (
	"bytes"
	"io"
	"net/http"
	"sync"
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// NoAnswer is the status of a request of a Browser that got no answer: the server was
// not there, or the connection broke. The server itself never says this.
const NoAnswer = http.StatusBadGateway

// Browser is a Page that talks to a server over real HTTP, and that has cookies and web
// sockets. The server may be another one after a restart.
type Browser struct {
	*Page
	t      *testing.T
	origin string
	api    func() string
	client *http.Client

	mu      sync.Mutex
	cookies map[string]string
}

// NewBrowser returns a Browser that shows a page from origin. api returns the URL of
// the API as it is just then, or nothing while there is no server.
func NewBrowser(t *testing.T, origin string, api func() string) *Browser {
	b := &Browser{
		t: t, origin: origin, api: api, cookies: map[string]string{},
		// On a connection that it has used before, Go repeats a request with an
		// Idempotency-Key by itself. So each request gets a new connection.
		client: &http.Client{Transport: &http.Transport{DisableKeepAlives: true}},
	}
	b.Page = NewPage(t, b)
	return b
}

// Use has all requests and web sockets from now on go through this network.
func (b *Browser) Use(n *BreakingNetwork) { b.client = n.Client() }

// SignIn has to succeed. The login stays valid when the server starts again.
func (b *Browser) SignIn(password string) {
	b.t.Helper()
	Decode[protocol.Me](b.t, b.Send("POST", "/login", `{"password":"`+password+`"}`))
}

// Enroll adds a machine, and returns what its edge program has to say in its hello.
func (b *Browser) Enroll(hostname string) (machineID, credential string) {
	b.t.Helper()
	code := Decode[protocol.CreatedEnrollCode](b.t, b.Send("POST", "/enroll-codes", "")).Code
	enrolled := Decode[protocol.EnrollResponse](b.t, b.Send("POST", "/edge/enroll",
		`{"code":"`+code+`","hostname":"`+hostname+`","platform":"linux","arch":"x64"}`))
	return enrolled.MachineID, enrolled.Credential
}

// Connect opens a web socket.
func (b *Browser) Connect() *WebClient {
	b.t.Helper()
	return DialWeb(b.t, b.api()+"/ws", b.Header())
}

// TryConnect is Connect for when the server may not be there, or refuse it.
func (b *Browser) TryConnect() (*WebClient, error) {
	b.t.Helper()
	return b.tryConnect("/ws")
}

// TryConnectV2 connects the current view over the browser's own network.
func (b *Browser) TryConnectV2() (*WebClient, error) {
	b.t.Helper()
	return b.tryConnect("/ws?view=2")
}

func (b *Browser) tryConnect(path string) (*WebClient, error) {
	b.t.Helper()
	api := b.api()
	if api == "" {
		return nil, http.ErrServerClosed
	}
	c, _, err := tryDialWeb(b.t, b.client, api+path, b.Header()) //nolint:bodyclose // see dial
	return c, err
}

// Header returns what the browser adds to every request.
func (b *Browser) Header() http.Header {
	b.mu.Lock()
	defer b.mu.Unlock()
	header := http.Header{"Origin": {b.origin}}
	for name, value := range b.cookies {
		header.Add("Cookie", name+"="+value)
	}
	return header
}

// ServeHTTP passes a request of the Page on.
func (b *Browser) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	status, body, err := b.fetch(r)
	if err != nil {
		status, body = NoAnswer, []byte(`{"error":{"code":"internal","message":"no answer"}}`)
	}
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

func (b *Browser) fetch(r *http.Request) (status int, body []byte, err error) {
	sent, err := io.ReadAll(r.Body)
	if err != nil {
		return 0, nil, err
	}
	api := b.api()
	if api == "" {
		return 0, nil, http.ErrServerClosed
	}
	out, err := http.NewRequestWithContext(r.Context(), r.Method, api+r.URL.String(), bytes.NewReader(sent)) //nolint:gosec // the test decides where to
	if err != nil {
		return 0, nil, err
	}
	out.Header = b.Header()
	for name, values := range r.Header {
		out.Header[name] = values
	}
	res, err := b.client.Do(out) //nolint:gosec // the same
	if err != nil {
		return 0, nil, err
	}
	defer func() { _ = res.Body.Close() }()
	b.mu.Lock()
	for _, cookie := range res.Cookies() {
		b.cookies[cookie.Name] = cookie.Value
	}
	b.mu.Unlock()
	body, err = io.ReadAll(res.Body)
	return res.StatusCode, body, err
}
