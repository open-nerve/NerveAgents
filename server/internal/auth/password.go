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

	// Each computation takes 64 MiB, and anybody can ask for one.
	maxComputations = 2
)

// cost is how much work a hash takes. It is part of the text of the hash, so
// changing it here does not make existing hashes useless.
type cost struct {
	memory uint32 // in KiB
	rounds uint32
	lanes  uint8 // computed in parallel
}

// hasher computes argon2id hashes of passwords, only a few at the same time.
type hasher struct {
	cost    cost
	compute func(password, salt []byte, c cost) []byte
	places  chan struct{} // holds one item for each computation in progress
}

func newHasher() *hasher {
	return &hasher{
		cost: cost{memory: 64 * 1024, rounds: 3, lanes: 4},
		compute: func(password, salt []byte, c cost) []byte {
			return argon2.IDKey(password, salt, c.rounds, c.memory, c.lanes, keyBytes)
		},
		places: make(chan struct{}, maxComputations),
	}
}

// hash returns the text to store for password, with a new salt.
func (h *hasher) hash(ctx context.Context, password string) (string, error) {
	salt := make([]byte, saltBytes)
	_, _ = rand.Read(salt) // never fails, by its documentation
	key, err := h.key(ctx, password, salt, h.cost)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("$argon2id$v=%d$m=%d,t=%d,p=%d$%s$%s", argon2.Version, h.cost.memory, h.cost.rounds, h.cost.lanes,
		base64.RawStdEncoding.EncodeToString(salt), base64.RawStdEncoding.EncodeToString(key)), nil
}

// matches reports whether encoded is a hash of password. An error means that
// this was not found out.
func (h *hasher) matches(ctx context.Context, encoded, password string) (bool, error) {
	c, salt, want, err := parseHash(encoded)
	if err != nil {
		return false, err
	}
	key, err := h.key(ctx, password, salt, c)
	if err != nil {
		return false, err
	}
	return subtle.ConstantTimeCompare(key, want) == 1, nil
}

// key waits until there is a place for the computation or ctx ends.
func (h *hasher) key(ctx context.Context, password string, salt []byte, c cost) ([]byte, error) {
	select {
	case h.places <- struct{}{}:
	case <-ctx.Done():
		return nil, fmt.Errorf("wait to hash the password: %w", ctx.Err())
	}
	defer func() { <-h.places }()
	return h.compute([]byte(password), salt, c), nil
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
