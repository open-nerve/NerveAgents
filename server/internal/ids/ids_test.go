package ids_test

import (
	"crypto/sha256"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/ids"
)

func TestNew_IsAVersion7UUID_AndLaterOnesSortLater(t *testing.T) {
	previous := ""
	for range 1000 {
		id := ids.New()
		parsed, err := uuid.Parse(id)
		require.NoError(t, err)
		require.Equal(t, uuid.Version(7), parsed.Version())
		require.True(t, ids.Valid(id), id)
		require.Greater(t, id, previous)
		previous = id
	}
}

func TestValid_RejectsWhatNewNeverReturns(t *testing.T) {
	id := ids.New()
	for name, s := range map[string]string{
		"empty":              "",
		"too long":           id + "0",
		"far too long":       strings.Repeat("0", 1<<20),
		"too short":          id[:35],
		"escaped NUL":        id[:33] + "%00",
		"escaped NUL behind": id + "%00",
		"NUL":                id[:35] + "\x00",
		"NUL behind":         id + "\x00",
		"not hexadecimal":    id[:35] + "g",
		"path":               "../../../../../../../../etc/passwd..",
		// Other ways to write a UUID, which would miss the row in the database.
		"upper case":     "019B0000-0000-7000-8000-00000000000A",
		"braces":         "{" + id + "}",
		"URN":            "urn:uuid:" + id,
		"no hyphens":     strings.ReplaceAll(id, "-", ""),
		"space in front": " " + id[:35],
	} {
		assert.False(t, ids.Valid(s), name)
	}
}

func TestSecret_Is32RandomBytesInBase64URL_WithTheHashOfItsText(t *testing.T) {
	seen := map[string]bool{}
	for range 100 {
		text, hash := ids.Secret()
		random, err := base64.RawURLEncoding.DecodeString(text)
		require.NoError(t, err)
		require.Len(t, random, 32)
		require.False(t, seen[text])
		seen[text] = true

		want := sha256.Sum256([]byte(text))
		require.Equal(t, want[:], hash)
		require.Equal(t, hash, ids.Hash(text))
	}
}
