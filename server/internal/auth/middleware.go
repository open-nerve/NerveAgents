package auth

import (
	"context"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const loginCookieName = "nerveagents_session"

// cookieScope is which requests browsers send our cookies with.
type cookieScope struct {
	path   string
	secure bool // only over https
}

// setLogin gives the browser the token of its login. An empty token takes the
// cookie away.
func (s *Service) setLogin(w http.ResponseWriter, token string) {
	s.setCookie(w, loginCookieName, token, loginLifetime)
}

// setCookie sets a cookie, or removes it if value is empty.
func (s *Service) setCookie(w http.ResponseWriter, name, value string, lifetime time.Duration) {
	cookie := http.Cookie{ //nolint:gosec // Secure depends on the public URL, see below
		Name:     name,
		Value:    value,
		Path:     s.cookie.path,
		MaxAge:   int(lifetime.Seconds()),
		HttpOnly: true,
		// Without https, browsers would refuse a cookie that is marked as secure,
		// and nobody could sign in on a local network.
		Secure:   s.cookie.secure,
		SameSite: http.SameSiteStrictMode,
	}
	if value == "" {
		cookie.MaxAge = -1
	}
	// In place of the one that RequireLogin may have set.
	const header = "Set-Cookie"
	w.Header()[header] = slices.DeleteFunc(w.Header()[header], func(set string) bool {
		return strings.HasPrefix(set, name+"=")
	})
	http.SetCookie(w, &cookie)
}

// tokenOf returns the token in the cookie of the request, or "".
func tokenOf(r *http.Request) string {
	cookie, err := r.Cookie(loginCookieName)
	if err != nil {
		return ""
	}
	return cookie.Value
}

type webSessionKey struct{}

// WithWebSession returns a context for a request that belongs to the login with this
// id. Only RequireLogin knows that, and tests that do without it.
func WithWebSession(ctx context.Context, id string) context.Context {
	return context.WithValue(ctx, webSessionKey{}, id)
}

// WebSessionID returns the id of the login that the request belongs to, or ""
// outside RequireLogin.
func WebSessionID(ctx context.Context) string {
	id, _ := ctx.Value(webSessionKey{}).(string)
	return id
}

// RequireLogin only lets requests through that have the cookie of a valid login.
// Using a login keeps it from expiring.
func (s *Service) RequireLogin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		token := tokenOf(r)
		id, renewed, err := s.findLogin(r.Context(), token)
		if err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		if id == "" {
			httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeUnauthorized, "sign in first"))
			return
		}
		if renewed {
			s.setLogin(w, token)
		}
		next.ServeHTTP(w, r.WithContext(WithWebSession(r.Context(), id)))
	})
}

// RequireSameOrigin only lets requests through that cannot change anything, or
// that come from our own web page. Browsers send the cookie along with whatever
// makes the request, but they do not let other websites choose the origin.
func (s *Service) RequireSameOrigin(next http.Handler) http.Handler {
	checked := s.RequireSameOriginForWebSocket(next)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodGet || r.Method == http.MethodHead {
			next.ServeHTTP(w, r)
			return
		}
		checked.ServeHTTP(w, r)
	})
}

// RequireSameOriginForWebSocket is RequireSameOrigin for whatever the method is. A
// web socket begins with a GET request, but the website that opens it can read all
// that comes.
func (s *Service) RequireSameOriginForWebSocket(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !s.SameOrigin(r) {
			httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeOriginMismatch,
				"the request does not come from the address in NA_PUBLIC_URL"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// SameOrigin reports whether the request comes from our own web page, whatever
// its method.
func (s *Service) SameOrigin(r *http.Request) bool {
	values := r.Header.Values("Origin")
	if len(values) != 1 {
		return false
	}
	// An origin ends with the host or the port.
	if _, host, _ := strings.Cut(values[0], "://"); strings.Contains(host, "/") {
		return false
	}
	origin, ok := config.Origin(values[0])
	return ok && origin == s.origin
}
