// Package ids makes the ids and the secrets that the server gives out.
package ids

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"

	"github.com/google/uuid"
)

const secretBytes = 32

// New returns a new id: a UUID of version 7, so later ids sort after earlier
// ones.
func New() string {
	// It only fails without a source of randomness, and crypto/rand ends the
	// program in that case.
	return uuid.Must(uuid.NewV7()).String()
}

// Valid reports whether s is written the way New writes an id. Ids from outside
// that are not cannot exist, and must not get into a query: PostgreSQL refuses
// some texts, which would look like a fault of the database.
func Valid(s string) bool {
	// Parse accepts other ways to write a UUID too.
	id, err := uuid.Parse(s)
	return err == nil && id.String() == s
}

// Secret returns the text of a new secret, which only its owner gets, and the
// hash to store.
func Secret() (text string, hash []byte) {
	random := make([]byte, secretBytes)
	_, _ = rand.Read(random) // never fails, by its documentation
	text = base64.RawURLEncoding.EncodeToString(random)
	return text, Hash(text)
}

// Hash returns the SHA-256 of the text of a secret. A fast hash is enough for
// secrets that are random; passwords need another one.
func Hash(text string) []byte {
	sum := sha256.Sum256([]byte(text))
	return sum[:]
}
