package auth

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"golang.org/x/crypto/argon2"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

const password = "correct horse battery"

func TestHasher_UsesArgon2idWithTheAgreedCost(t *testing.T) {
	ctx, h := t.Context(), newHasher()
	encoded, err := h.hash(ctx, password)
	require.NoError(t, err)

	parts := strings.Split(encoded, "$")
	require.Len(t, parts, 6, encoded)
	assert.Equal(t, []string{"", "argon2id", "v=19", "m=65536,t=3,p=4"}, parts[:4])
	salt, err := base64.RawStdEncoding.DecodeString(parts[4])
	require.NoError(t, err)
	assert.Len(t, salt, 16)
	key, err := base64.RawStdEncoding.DecodeString(parts[5])
	require.NoError(t, err)
	assert.Equal(t, argon2.IDKey([]byte(password), salt, 3, 64*1024, 4, 32), key)

	right, err := h.matches(ctx, encoded, password, false)
	require.NoError(t, err)
	assert.True(t, right)
	right, err = h.matches(ctx, encoded, password+"x", false)
	require.NoError(t, err)
	assert.False(t, right)
}

func cheapHasher() *hasher {
	h := newHasher()
	h.cost = cost{memory: 8, rounds: 1, lanes: 1}
	return h
}

func TestHasher_SamePassword_AnotherHash(t *testing.T) {
	h := cheapHasher()
	first, err := h.hash(t.Context(), password)
	require.NoError(t, err)
	second, err := h.hash(t.Context(), password)
	require.NoError(t, err)
	assert.NotEqual(t, first, second)
}

// The cost may change some day, and the passwords set before have to go on
// working.
func TestHasher_TakesTheCostFromTheHash(t *testing.T) {
	encoded, err := cheapHasher().hash(t.Context(), password)
	require.NoError(t, err)
	right, err := newHasher().matches(t.Context(), encoded, password, true)
	require.NoError(t, err)
	assert.True(t, right)
}

func TestHasher_DamagedHash_LetsNobodyIn(t *testing.T) {
	h := cheapHasher()
	valid, err := h.hash(t.Context(), password)
	require.NoError(t, err)
	parts := strings.Split(valid, "$")
	with := func(i int, part string) string {
		changed := append([]string{}, parts...)
		changed[i] = part
		return strings.Join(changed, "$")
	}
	for name, encoded := range map[string]string{
		"empty":           "",
		"other algorithm": with(1, "argon2i"),
		"other version":   with(2, "v=16"),
		"no cost":         with(3, ""),
		"no rounds":       with(3, "m=8,t=0,p=1"),
		"no lanes":        with(3, "m=8,t=1,p=0"),
		"negative":        with(3, "m=8,t=-1,p=1"),
		"more behind it":  with(3, "m=8,t=1,p=1,x=1"),
		"no salt":         with(4, ""),
		"no key":          with(5, ""),
		"short key":       with(5, "AAAA"),
		"not base64":      with(5, "!"+parts[5][1:]),
		"part missing":    strings.Join(parts[:5], "$"),
		"part too many":   valid + "$",
	} {
		t.Run(name, func(t *testing.T) {
			right, err := h.matches(t.Context(), encoded, password, true)
			require.Error(t, err)
			assert.False(t, right)
			if encoded != "" {
				assert.NotContains(t, err.Error(), parts[5][1:])
			}
		})
	}
}

func TestHasher_WaitsForItsTurnOnlyAsLongAsTheRequest(t *testing.T) {
	h := cheapHasher()
	encoded, err := h.hash(t.Context(), password)
	require.NoError(t, err)
	started, release := make(chan struct{}, 4), make(chan struct{})
	compute := h.compute
	h.compute = func(password, salt []byte, c cost) []byte {
		started <- struct{}{}
		<-release
		return compute(password, salt, c)
	}
	check := func(ctx context.Context, known bool) <-chan error {
		done := make(chan error, 1)
		go func() { _, err := h.matches(ctx, encoded, password, known); done <- err }()
		return done
	}
	var begun []<-chan error
	for _, known := range []bool{false, true} {
		begun = append(begun, check(context.Background(), known))
		<-started
	}

	for _, known := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		waiting := check(ctx, known)
		cancel()
		select {
		case err := <-waiting:
			require.ErrorIs(t, err, context.Canceled)
		case <-started:
			t.Fatal("a third hash is being computed")
		case <-time.After(20 * time.Second):
			t.Fatal("still waiting")
		}
	}

	close(release)
	for i, known := range []bool{false, true} {
		require.NoError(t, <-begun[i])
		require.NoError(t, <-check(t.Context(), known), "the place is free again")
	}
	assert.Empty(t, h.waiting)
}

func TestCheckStrength(t *testing.T) {
	for name, tc := range map[string]struct {
		password string
		ok       bool
	}{
		"12 characters":            {"abcdefghijkl", true},
		"11 characters":            {"abcdefghijk", false},
		"12 characters, 36 bytes":  {"一二三四五六七八九十百千", true},
		"11 characters, 33 bytes":  {"一二三四五六七八九十百", false},
		"empty":                    {"", false},
		"one character repeated":   {strings.Repeat("a", 50), false},
		"one wide character":       {strings.Repeat("好", 12), false},
		"all but one the same":     {strings.Repeat("a", 11) + "b", true},
		"another one in the front": {"b" + strings.Repeat("a", 11), true},
		"1,024 bytes":              {strings.Repeat("ab", 512), true},
		"1,025 bytes":              {strings.Repeat("ab", 512) + "a", false},
		"not UTF-8":                {"abcdefghijkl\xff", false},
	} {
		t.Run(name, func(t *testing.T) {
			err := checkStrength(tc.password)
			if tc.ok {
				require.NoError(t, err)
				return
			}
			var weak *apierr.Error
			require.ErrorAs(t, err, &weak)
			assert.Equal(t, protocol.ErrorCodePasswordTooWeak, weak.Code)
		})
	}
}
