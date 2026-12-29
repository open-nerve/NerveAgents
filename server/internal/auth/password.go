package auth

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const (
	minPasswordCharacters = 12
	maxPasswordBytes      = 1024

	saltBytes = 16
	keyBytes  = 32

	maxWaiting = 16 // strangers who wait for a hash
)

// errBusy means that too many strangers wait for a hash already.
var errBusy = errors.New("too many passwords wait to be checked")

// cost is how much work a hash takes. It is part of the text of the hash, so
// changing it here does not make existing hashes useless.
type cost struct {
	memory uint32 // in KiB
	rounds uint32
	lanes  uint8 // computed in parallel
}

// hasher computes argon2id hashes of passwords. Each computation takes 64 MiB, and
// anybody can ask for one, so there are only two at the same time: one for strangers,
// and one for those whom the server knows. So these never wait for a stranger.
type hasher struct {
	cost    cost
	compute func(password, salt []byte, c cost) []byte

	// Each holds an item for everybody who is there.
	known     chan struct{}
	strangers chan struct{}
	waiting   chan struct{} // strangers only
}

func newHasher() *hasher {
	return &hasher{
		cost: cost{memory: 64 * 1024, rounds: 3, lanes: 4},
		compute: func(password, salt []byte, c cost) []byte {
			return argon2.IDKey(password, salt, c.rounds, c.memory, c.lanes, keyBytes)
		},
		known: make(chan struct{}, 1), strangers: make(chan struct{}, 1), waiting: make(chan struct{}, maxWaiting),
	}
}

// hash returns the text to store for password, with a new salt. Nobody can ask for
// it whom the server does not know.
func (h *hasher) hash(ctx context.Context, password string) (string, error) {
	salt := make([]byte, saltBytes)
	_, _ = rand.Read(salt) // never fails, by its documentation
	key, err := h.key(ctx, password, salt, h.cost, true)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, h.cost.memory, h.cost.rounds, h.cost.lanes,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// matches reports whether encoded is a hash of password. An error means that
// this was not found out; it is errBusy if somebody who is not known should come
// back later.
func (h *hasher) matches(ctx context.Context, encoded, password string, known bool) (bool, error) {
	c, salt, want, err := parseHash(encoded)
	if err != nil {
		return false, err
	}
	key, err := h.key(ctx, password, salt, c, known)
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(key, want) == 1, nil
}

func (h *hasher) key(ctx context.Context, password string, salt []byte, c cost, known bool) ([]byte, error) {
	leave, err := h.enter(ctx, known)
	if err != nil {
		return nil, err
	}
	defer leave()
	return h.compute([]byte(password), salt, c), nil
}

// enter waits until a hash may be computed or ctx ends. The caller has to call leave
// after that. For a stranger, it returns errBusy at once if too many wait.
func (h *hasher) enter(ctx context.Context, known bool) (leave func(), err error) {
	place := h.known
	if !known {
		place = h.strangers
	}
	leave = func() { <-place }
	select {
	case place <- struct{}{}: // never while others wait for it
		return leave, nil
	default:
	}
	if !known {
		select {
		case h.waiting <- struct{}{}:
			defer func() { <-h.waiting }()
		default:
			return nil, errBusy
		}
	}
	select {
	case place <- struct{}{}:
		return leave, nil
	case <-ctx.Done():
		return nil, fmt.Errorf("wait to hash the password: %w", ctx.Err())
	}
}

// parseHash reads what hash has written. It is strict: with an empty key, for
// example, every password would match.
func parseHash(encoded string) (c cost, salt, key []byte, err error) {
	damaged := errors.New("the stored password hash is damaged")
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "" || parts[1] != "argon2id" || parts[2] != fmt.Sprintf("v=%d", argon2.Version) {
		return cost{}, nil, nil, damaged
	}
	_, err = fmt.Sscanf(parts[3], "m=%d,t=%d,p=%d", &c.memory, &c.rounds, &c.lanes)
	if err != nil || c.rounds == 0 || c.lanes == 0 || parts[3] != fmt.Sprintf("m=%d,t=%d,p=%d", c.memory, c.rounds, c.lanes) {
		return cost{}, nil, nil, damaged
	}
	salt, err = base64.RawStdEncoding.DecodeString(parts[4])
	if err != nil || len(salt) != saltBytes {
		return cost{}, nil, nil, damaged
	}
	key, err = base64.RawStdEncoding.DecodeString(parts[5])
	if err != nil || len(key) != keyBytes {
		return cost{}, nil, nil, damaged
	}
	return c, salt, key, nil
}

// checkStrength returns a password_too_weak error unless password may be used.
func checkStrength(password string) error {
	weak := func(message string) error { return apierr.New(protocol.ErrorCodePasswordTooWeak, message) }
	first, _ := utf8.DecodeRuneInString(password)
	characters := utf8.RuneCountInString(password)
	switch {
	case !utf8.ValidString(password):
		// Requests are always UTF-8, so nobody could sign in with it.
		return weak("the password must be UTF-8 text")
	case characters < minPasswordCharacters:
		return weak(fmt.Sprintf("the password must have at least %d characters", minPasswordCharacters))
	case len(password) > maxPasswordBytes:
		return weak(fmt.Sprintf("the password must have at most %d bytes", maxPasswordBytes))
	case strings.Count(password, string(first)) == characters:
		return weak("the password must not be one character repeated")
	}
	return nil
}
