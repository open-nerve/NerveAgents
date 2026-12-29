package app

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/config"
)

func TestDownloads_OnlyBelowPublicURL(t *testing.T) {
	for _, base := range []string{"", "/team/lab"} {
		publicURL := "https://na.example" + base
		router := newRouter(routing{
			base:    config.BasePath(publicURL),
			around:  func(h http.Handler) http.Handler { return h },
			account: auth.New(nil, publicURL, "test", time.Now),
			health:  http.NotFound, pages: http.NotFoundHandler(),
			webRoutes: func(chi.Router) {}, edgeRoutes: func(chi.Router) {},
			downloads: func(r chi.Router) {
				r.Get("/version", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) })
			},
		})
		check := func(method, path string, status int) {
			t.Helper()
			w := httptest.NewRecorder()
			router.ServeHTTP(w, httptest.NewRequest(method, path, nil))
			assert.Equal(t, status, w.Code, "%s %s", method, path)
		}
		check("GET", base+"/edge/version", 204)
		check("POST", base+"/edge/version", 405)
		check("GET", base+"/edge/unrelated", 404)
		check("GET", base+"/api/edge/version", 404)
		if base != "" {
			check("GET", "/edge/version", 404)
		}
	}
}
