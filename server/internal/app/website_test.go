package app

import (
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/httpapi"
	"github.com/open-nerve/nerveagents/server/internal/webui"
)

// Only the generated web directory belongs next to the executable. A fresh
// checkout can run this test before building any JavaScript.
func TestWebsite_Routing(t *testing.T) {
	dir := t.TempDir()
	require.NoError(t, os.Mkdir(filepath.Join(dir, "assets"), 0700))
	const head = "<head>"
	const resources = "<script type=\"module\" src=\"./assets/app-a.js\"></script><link href=\"./assets/app-b.css\" rel=\"stylesheet\">"
	const index = "<!doctype html><html>" + head + resources + "</head><body></body></html>"
	for file, body := range map[string]string{
		"index.html": index, "assets/app-a.js": "main", "assets/app-b.css": "style", "assets/Session-c.js": "lazy",
		"assets/app-a.js.map": "private", "private.txt": "private",
	} {
		require.NoError(t, os.WriteFile(filepath.Join(dir, file), []byte(body), 0600))
	}
	for _, base := range []string{"", "/office/lab"} {
		t.Run("base"+base, func(t *testing.T) {
			website, err := webui.Load(dir, base, true)
			require.NoError(t, err)
			ok := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }
			router := newRouter(routing{
				base: base, website: website,
				around:  func(h http.Handler) http.Handler { return h },
				account: auth.New(nil, "https://na.example"+base, "test", time.Now),
				health:  httpapi.Health("test", nil, nil), pages: http.NotFoundHandler(),
				webRoutes:  func(chi.Router) {},
				edgeRoutes: func(r chi.Router) { r.Get("/edge/ws", ok) },
				downloads:  func(r chi.Router) { r.Get("/install.sh", ok) },
			})
			send := func(method, path string, code int) *httptest.ResponseRecorder {
				t.Helper()
				w := httptest.NewRecorder()
				router.ServeHTTP(w, httptest.NewRequest(method, path, nil))
				require.Equal(t, code, w.Code, "%s %s", method, path)
				return w
			}
			read := func(path, kind, body string) {
				t.Helper()
				w := send("GET", path, 200)
				assert.Equal(t, body, w.Body.String())
				assert.Equal(t, kind, w.Header().Get("Content-Type"))
				assert.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
				assert.Equal(t, strconv.Itoa(len(body)), w.Header().Get("Content-Length"))
				h := send("HEAD", path, 200)
				assert.Equal(t, w.Header(), h.Header())
				assert.Empty(t, h.Body.Bytes())
			}
			expected := strings.Replace(index, head, head+"<base href=\""+base+"/\">", 1)
			pages := []string{"/", "/index.html", "/settings", "/machines/m", "/projects/p", "/sessions/s?last=5"}
			if base != "" {
				pages = append(pages, "")
				for _, path := range []string{"/", "/assets/app-a.js", "/sessions/s", base + "more", "/api/ws", "/edge/install.sh"} {
					send("GET", path, 404)
				}
			}
			for _, path := range pages {
				read(base+path, "text/html; charset=utf-8", expected)
				assert.Equal(t, "no-store", send("GET", base+path, 200).Header().Get("Cache-Control"))
			}
			page, err := url.Parse("https://na.example" + base + "/sessions/s")
			require.NoError(t, err)
			root, err := page.Parse(base + "/")
			require.NoError(t, err)
			script, err := root.Parse("./assets/app-a.js")
			require.NoError(t, err)
			read(script.Path, "text/javascript; charset=utf-8", "main")
			read(base+"/assets/app-b.css", "text/css; charset=utf-8", "style")
			read(base+"/assets/Session-c.js", "text/javascript; charset=utf-8", "lazy")
			assert.Contains(t, send("GET", script.Path, 200).Header().Get("Cache-Control"), "immutable")
			for _, path := range []string{
				"/api", "/api/", "/api/other", "/edge", "/edge/missing", "/healthz/missing",
				"/assets", "/assets/", "/assets/noextension", "/assets/app-a.js.map", "/assets/missing.js",
				"/assets/../private.txt", "/%2e%2e/sessions/s", "/private.txt", "/favicon.ico",
			} {
				w := send("GET", base+path, 404)
				assert.NotContains(t, w.Body.String(), "<html>")
				assert.NotContains(t, w.Body.String(), "private")
			}
			assert.Equal(t, "POST", send("GET", base+"/api/login", 405).Header().Get("Allow"))
			send("HEAD", base+"/api/ws", 405)
			send("HEAD", base+"/api/edge/ws", 405)
			send("POST", base+"/api/other", 404)
			send("GET", base+"/api/ws", 403)
			send("GET", base+"/api/edge/ws", 204)
			send("POST", base+"/api/edge/ws", 405)
			send("GET", base+"/edge/install.sh", 204)
			send("POST", base+"/edge/install.sh", 405)
			send("POST", base+"/settings", 405)
			for _, path := range []string{"/healthz", base + "/healthz"} {
				assert.JSONEq(t, "{\"status\":\"ok\",\"version\":\"test\",\"components\":{}}", send("GET", path, 200).Body.String())
				assert.Empty(t, send("HEAD", path, 200).Body.Bytes())
				assert.Equal(t, "GET, HEAD", send("POST", path, 405).Header().Get("Allow"))
			}
		})
	}
}
