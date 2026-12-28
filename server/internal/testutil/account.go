//go:build integration

package testutil

import (
	"encoding/base64"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/crypto/argon2"
)

// Password is that of the account that NewAccount makes.
const Password = "correct horse battery"

// NewAccount puts the account into a new database, before the first server does. How
// much work it takes to check a password is part of what is stored; here it is next to
// none, so that signing in costs a test no time.
func NewAccount(t testing.TB, pool *pgxpool.Pool) {
	t.Helper()
	salt := []byte("the same salt...")
	encoded := base64.RawStdEncoding.EncodeToString
	hash := fmt.Sprintf("$argon2id$v=%d$m=8,t=1,p=1$%s$%s", argon2.Version,
		encoded(salt), encoded(argon2.IDKey([]byte(Password), salt, 1, 8, 1, 32)))
	NewConsole(t, pool).Execute(`INSERT INTO account (id, password_hash, updated_at) VALUES (1, $1, now())`, hash)
}
