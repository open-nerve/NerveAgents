package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"strconv"
	"time"

	"github.com/go-chi/chi/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// busyFor is when to come back if too many passwords wait to be checked. By then most
// of them are.
const busyFor = 5 * time.Second

// Routes adds the routes of the account to r, which has to be behind
// RequireSameOrigin. Where a login is needed, they see to that themselves.
func (s *Service) Routes(r chi.Router) {
	r.Post("/login", s.handleLogin)
	r.Group(func(r chi.Router) {
		r.Use(s.RequireLogin)
		r.Post("/logout", s.handleLogout)
		r.Get("/me", s.handleMe)
		r.Post("/password", s.handleChangePassword)
	})
}

func (s *Service) handleLogin(w http.ResponseWriter, r *http.Request) {
	req, err := httpx.ReadOpenBody[protocol.LoginRequest](w, r, "LoginRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	passwordHash, err := s.checkPassword(w, r, req.Password)
	if err != nil {
		s.refusedSignIns.log("a sign-in is refused", err)
		httpx.WriteError(w, r, err)
		return
	}
	token, err := s.signIn(r.Context(), passwordHash, tokenOf(r))
	if err != nil {
		s.refusedSignIns.log("a sign-in is refused", err)
		httpx.WriteError(w, r, err)
		return
	}
	s.setLogin(w, token)
	if deviceOf(r, passwordHash) == "" {
		s.newDevice(w, passwordHash)
	}
	httpx.WriteJSON(w, http.StatusOK, s.me())
}

func (s *Service) handleLogout(w http.ResponseWriter, r *http.Request) {
	if err := s.signOut(r.Context(), WebSessionID(r.Context())); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	s.setLogin(w, "")
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) handleMe(w http.ResponseWriter, _ *http.Request) {
	httpx.WriteJSON(w, http.StatusOK, s.me())
}

func (s *Service) handleChangePassword(w http.ResponseWriter, r *http.Request) {
	req, err := httpx.ReadBody[protocol.ChangePasswordRequest](w, r, "ChangePasswordRequest")
	if err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	if err := checkStrength(req.NewPassword); err != nil {
		httpx.WriteError(w, r, err)
		return
	}
	login := WebSessionID(r.Context())
	oldHash, err := s.checkPassword(w, r, req.CurrentPassword)
	if err != nil {
		s.refusedChanges.log("a change of the password is refused", err, "login", login)
		httpx.WriteError(w, r, err)
		return
	}
	newHash, err := s.replacePassword(r.Context(), oldHash, req.NewPassword, login)
	if err != nil {
		s.refusedChanges.log("a change of the password is refused", err, "login", login)
		httpx.WriteError(w, r, err)
		return
	}
	s.newDevice(w, newHash)
	w.WriteHeader(http.StatusNoContent)
}

func (s *Service) me() protocol.Me {
	// The edge program comes with the server and has the same version.
	return protocol.Me{ServerVersion: s.version, EdgeVersion: s.version}
}

// checkPassword returns the stored hash if it is the one of password. Every way
// to try a password has to go through here, as it limits the guessing.
func (s *Service) checkPassword(w http.ResponseWriter, r *http.Request, password string) (hash string, err error) {
	// Needed first: it is the key that tells valid device cookies from made up ones.
	reading, cancel := context.WithTimeout(r.Context(), s.readTimeout)
	defer cancel()
	hash, err = s.store.Read().GetPasswordHash(reading)
	if err != nil {
		return "", fmt.Errorf("read the account: %w", err)
	}
	sources := sourcesOf(r)
	device := deviceOf(r, hash)
	if device != "" {
		sources = []source{{device: device}}
	}
	takeBack, retryAfter := s.failures.count(sources)
	if retryAfter > 0 {
		return "", rateLimited(w, retryAfter, "too many wrong passwords; try again later")
	}
	if len(password) > maxPasswordBytes {
		return "", passwordIncorrect() // no need to wait for a hash, holding all of it
	}
	known := device != "" || WebSessionID(r.Context()) != ""
	right, err := s.passwords.matches(r.Context(), hash, password, known)
	if err != nil {
		takeBack() // it was not checked, so nobody has learned anything
		if errors.Is(err, errBusy) {
			return "", rateLimited(w, busyFor, "too many people are signing in; try again in a moment")
		}
		return "", err
	}
	if !right {
		return "", passwordIncorrect()
	}
	takeBack()
	return hash, nil
}

// refusals limits the lines about passwords that are not accepted, as somebody can try
// them all day. A wrong password and one that is not looked at have a limit each, so
// that neither hides the other.
type refusals struct{ wrong, notChecked logsafe.Limit }

// log says that something is refused, if err is about the password. Nothing in the line
// comes from the request: who it was is in the log of the reverse proxy.
func (r *refusals) log(what string, err error, about ...any) {
	var refused *apierr.Error
	if !errors.As(err, &refused) {
		return
	}
	limit := &r.wrong
	if refused.Code == protocol.ErrorCodeRateLimited {
		limit = &r.notChecked
	}
	if skipped, ok := limit.Allow(); ok {
		slog.Warn(what, append(about, "reason", refused.Code, "not_logged", skipped)...)
	}
}

// rateLimited returns the error for somebody who should try again after wait, and
// tells the browser how long that is.
func rateLimited(w http.ResponseWriter, wait time.Duration, message string) error {
	seconds := (wait + time.Second - 1) / time.Second // rounded up
	w.Header().Set("Retry-After", strconv.Itoa(int(seconds)))
	return apierr.New(protocol.ErrorCodeRateLimited, message)
}
