package auth

import (
	"context"
	"net/http"
	"strings"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const cookieName = "nerveagents_session"

// cookieScope is which requests browsers send the cookie with.
type cookieScope struct {
	path   string
	secure bool // only over https
}

// setCookie gives the browser the token of its login. An empty token takes the
// cookie away.
func (s *Service) setCookie(w http.ResponseWriter, token string) {
	cookie := http.Cookie{ //nolint:gosec // Secure depends on the public URL, see below
		Name:     cookieName,
		Value:    token,
		Path:     s.cookie.path,
		MaxAge:   int(loginLifetime.Seconds()),
		HttpOnly: true,
		// Without https, browsers would refuse a cookie that is marked as secure,
		// and nobody could sign in on a local network.
		Secure:   s.cookie.secure,
		SameSite: http.SameSiteStrictMode,
	}
	if token == "" {
		cookie.MaxAge = -1
	}
	// In place of the one that RequireLogin may have set.
	w.Header().Set("Set-Cookie", cookie.String())
}

// tokenOf returns the token in the cookie of the request, or "".
func tokenOf(r *http.Request) string {
	cookie, err := r.Cookie(cookieName)
	if err != nil {
		return ""
	}
	return cookie.Value
}

type webSessionKey struct{}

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
			s.setCookie(w, token)
		}
		next.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), webSessionKey{}, id)))
	})
}

// RequireSameOrigin only lets requests through that cannot change anything, or
// that come from our own web page. Browsers send the cookie along with whatever
// makes the request, but they do not let other websites choose the origin.
func (s *Service) RequireSameOrigin(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead && !s.SameOrigin(r) {
			httpx.WriteError(w, r, apierr.New(protocol.ErrorCodeOriginMismatch,
				"the request does not come from the address in NA_PUBLIC_URL"))
			return
		}
		next.ServeHTTP(w, r)
	})
}

// SameOrigin reports whether the request comes from our own web page, whatever
// its method. Web sockets need it, as they start with a GET request.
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
