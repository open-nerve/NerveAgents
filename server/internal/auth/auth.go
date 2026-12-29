// Package auth decides who may use the server. There is one account. Its
// password is kept as an argon2id hash, and each login as the hash of the random
// token in the cookie of that browser.
package auth

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/db/dbgen"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

const (
	loginLifetime = 30 * 24 * time.Hour // without use
	renewAfter    = time.Hour           // so that not every request writes to the database
)

// Service is the account and its logins.
type Service struct {
	store     *store.Store
	version   string
	now       func() time.Time
	origin    string // where the web page is, as config.Origin writes it
	cookie    cookieScope
	passwords *hasher
	failures  *limiter
	onRevoked []func(webSessionIDs []string)

	refusedSignIns, refusedChanges refusals

	readTimeout  time.Duration // for looking for a login, or the password
	writeTimeout time.Duration // see endLogins
}

// New returns a Service for the server that browsers reach at publicURL, a valid
// NA_PUBLIC_URL.
func New(st *store.Store, publicURL, version string, now func() time.Time) *Service {
	origin, _ := config.Origin(publicURL) // if it is not valid, no origin matches
	path := config.BasePath(publicURL)
	if path == "" {
		path = "/"
	}
	return &Service{
		store:     st,
		version:   version,
		now:       now,
		origin:    origin,
		cookie:    cookieScope{path: path, secure: strings.HasPrefix(origin, "https:")},
		passwords: newHasher(),
		failures:  newLimiter(now),

		readTimeout: 10 * time.Second, writeTimeout: 10 * time.Second,
	}
}

// OnRevoked has fn called with the ids of logins that have just ended before
// their time or were found to be over, so that what they have open can be
// closed. If the database does not say whether it has ended them, fn is called
// all the same: a page whose login goes on only has to connect again. It is not
// safe to call OnRevoked once requests are being served.
func (s *Service) OnRevoked(fn func(webSessionIDs []string)) {
	s.onRevoked = append(s.onRevoked, fn)
}

func (s *Service) revoked(webSessionIDs []string) {
	if len(webSessionIDs) == 0 {
		return
	}
	for _, fn := range s.onRevoked {
		fn(webSessionIDs)
	}
}

// EnsureInitialAccount creates the account with initialPassword if there is none
// yet. Otherwise it does not even look at the password. A password that is not
// good enough is reported as password_too_weak.
func (s *Service) EnsureInitialAccount(ctx context.Context, initialPassword string) error {
	_, err := s.store.Read().GetPasswordHash(ctx)
	if err == nil {
		return nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return fmt.Errorf("look for the account: %w", err)
	}
	if err := checkStrength(initialPassword); err != nil {
		return fmt.Errorf("check the initial password: %w", err)
	}
	hash, err := s.passwords.hash(ctx, initialPassword)
	if err != nil {
		return err
	}
	// Another server may have been faster; then its password counts.
	err = s.store.Read().CreateAccount(ctx, dbgen.CreateAccountParams{PasswordHash: hash, Now: s.now()})
	if err != nil {
		return fmt.Errorf("create the account: %w", err)
	}
	return nil
}

// endLogins runs change in a transaction and reports the logins that it has
// ended. Once it has begun, it does not stop when the client goes away, see
// store.TxToEnd.
func (s *Service) endLogins(ctx context.Context, change func(context.Context, *store.Tx) (ended []string, err error)) error {
	var ended []string
	err := s.store.TxToEnd(ctx, s.writeTimeout, func(ctx context.Context, tx *store.Tx) (err error) {
		ended, err = change(ctx, tx)
		return err
	})
	// Also after an error, as it can be store.ErrOutcomeUnknown.
	s.revoked(ended)
	return err
}

func passwordIncorrect() error {
	return apierr.New(protocol.ErrorCodePasswordIncorrect, "the password is wrong")
}

// signIn starts a login for somebody whose password matched passwordHash, and
// returns its token. It ends the login of previousToken, which the same browser
// had until now, and clears away those that have expired.
func (s *Service) signIn(ctx context.Context, passwordHash, previousToken string) (token string, err error) {
	token, tokenHash := ids.Secret()
	now := s.now()
	err = s.endLogins(ctx, func(ctx context.Context, tx *store.Tx) (ended []string, err error) {
		// The password may have been changed since it was checked. From here on
		// a change waits for this login, and then ends it.
		current, err := tx.LockPasswordHash(ctx)
		if err != nil {
			return nil, fmt.Errorf("read the account: %w", err)
		}
		if current != passwordHash {
			return nil, passwordIncorrect()
		}
		ended, err = tx.DeletePreviousWebSessions(ctx, dbgen.DeletePreviousWebSessionsParams{
			TokenHash: ids.Hash(previousToken), Now: now,
		})
		if err != nil {
			return nil, fmt.Errorf("remove previous logins: %w", err)
		}
		id := ids.New()
		err = tx.CreateWebSession(ctx, dbgen.CreateWebSessionParams{
			ID: id, TokenHash: tokenHash, CreatedAt: now, ExpiresAt: now.Add(loginLifetime),
		})
		if err != nil {
			return nil, fmt.Errorf("store the login: %w", err)
		}
		tx.AfterCommit(func() { slog.Info("a browser has signed in", "login", id) })
		return ended, nil
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

// signOut ends one login.
func (s *Service) signOut(ctx context.Context, webSessionID string) error {
	return s.endLogins(ctx, func(ctx context.Context, tx *store.Tx) (ended []string, err error) {
		n, err := tx.DeleteWebSession(ctx, webSessionID)
		if err != nil {
			return nil, fmt.Errorf("remove the login: %w", err)
		}
		if n > 0 {
			tx.AfterCommit(func() { slog.Info("a browser has signed out", "login", webSessionID) })
			ended = []string{webSessionID}
		}
		return ended, nil
	})
}

// replacePassword makes password the new one, provided that oldHash is still the
// hash of the current one, and ends all logins except keepWebSessionID. It
// returns the new hash.
func (s *Service) replacePassword(ctx context.Context, oldHash, password, keepWebSessionID string) (newHash string, err error) {
	newHash, err = s.passwords.hash(ctx, password)
	if err != nil {
		return "", err
	}
	err = s.endLogins(ctx, func(ctx context.Context, tx *store.Tx) (ended []string, err error) {
		n, err := tx.ReplacePasswordHash(ctx, dbgen.ReplacePasswordHashParams{NewHash: newHash, OldHash: oldHash, Now: s.now()})
		if err != nil {
			return nil, fmt.Errorf("store the password: %w", err)
		}
		if n == 0 {
			return nil, passwordIncorrect() // changed since it was checked
		}
		if ended, err = tx.DeleteOtherWebSessions(ctx, keepWebSessionID); err != nil {
			return nil, fmt.Errorf("remove the other logins: %w", err)
		}
		tx.AfterCommit(func() {
			slog.Info("the password has been changed", "login", keepWebSessionID, "logins_ended", len(ended))
		})
		return ended, nil
	})
	if err != nil {
		return "", err
	}
	return newHash, nil
}

// findLogin returns the id of the login with this token, or "" if there is none
// or it has expired. If renewed is true, it has 30 days from now on again.
func (s *Service) findLogin(ctx context.Context, token string) (webSessionID string, renewed bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, s.readTimeout)
	defer cancel()
	now := s.now()
	login, err := s.store.Read().FindWebSession(ctx, dbgen.FindWebSessionParams{TokenHash: ids.Hash(token), Now: now})
	if errors.Is(err, pgx.ErrNoRows) {
		return "", false, nil
	}
	if err != nil {
		return "", false, fmt.Errorf("look for the login: %w", err)
	}
	lastRenewed := login.ExpiresAt.Add(-loginLifetime)
	if now.Sub(lastRenewed) <= renewAfter {
		return login.ID, false, nil
	}
	n, err := s.store.Read().RenewWebSession(ctx, dbgen.RenewWebSessionParams{ID: login.ID, ExpiresAt: now.Add(loginLifetime)})
	if err != nil {
		return "", false, fmt.Errorf("renew the login: %w", err)
	}
	if n == 0 {
		return "", false, nil // ended in the meantime
	}
	return login.ID, true, nil
}

// SessionValid reports whether the login with this id is still there. Something that
// stays open, such as a web socket, has to ask again once OnRevoked could find it:
// the login may have ended after RequireLogin had let the request through, with
// nobody to tell yet.
func (s *Service) SessionValid(ctx context.Context, id string) (bool, error) {
	valid, err := s.store.Read().IsWebSession(ctx, dbgen.IsWebSessionParams{ID: id, Now: s.now()})
	if err != nil {
		return false, fmt.Errorf("look for the login: %w", err)
	}
	return valid, nil
}
