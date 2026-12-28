package store_test

import (
	"context"
	"errors"
	"fmt"
	"testing"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/store"
)

func TestIsContentError(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{&pgconn.PgError{Code: "22021"}, true}, // U+0000 in a text
		{&pgconn.PgError{Code: "23505"}, true}, // unique violation
		{&pgconn.PgError{Code: "54000"}, true}, // an index entry that is too large
		{fmt.Errorf("add a record: %w", &pgconn.PgError{Code: "22P02"}), true},

		{&pgconn.PgError{Code: "53300"}, false}, // too many connections
		{&pgconn.PgError{Code: "57014"}, false}, // cancelled
		{&pgconn.PgError{Code: "40P01"}, false}, // deadlock
		{&pgconn.PgError{Code: "08006"}, false},
		{&pgconn.PgError{}, false},
		{pgx.ErrTxCommitRollback, false},
		{context.DeadlineExceeded, false},
		{errors.New("22021"), false},
		{nil, false},
	} {
		assert.Equal(t, tc.want, store.IsContentError(tc.err), "%v", tc.err)
	}
}
