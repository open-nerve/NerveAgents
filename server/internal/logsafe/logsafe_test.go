package logsafe_test

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/logsafe"
)

const secret = "my secret"

// encode returns the error of pgx for an argument that does not fit the type of
// its parameter.
func encode(t *testing.T, oid uint32, arg any) error {
	t.Helper()
	err := new(pgx.ExtendedQueryBuilder).Build(pgtype.NewMap(), &pgconn.StatementDescription{ParamOIDs: []uint32{oid}}, []any{arg})
	require.ErrorContains(t, err, "secret")
	return err
}

func encodeAlone(t *testing.T, oid uint32, value any) error {
	t.Helper()
	_, err := pgtype.NewMap().Encode(oid, pgtype.BinaryFormatCode, value, nil)
	require.ErrorContains(t, err, "secret")
	return err
}

// appendTo returns the error of pgx for a value that does not fit into a row.
// Other than those above, it repeats the value as it is.
func appendTo(t *testing.T, value any) error {
	t.Helper()
	row := pgtype.NewCompositeBinaryBuilder(pgtype.NewMap(), nil)
	row.AppendValue(pgtype.TimestamptzOID, value)
	_, err := row.Finish()
	require.ErrorContains(t, err, "secret")
	return err
}

// shouting is an error that repeats another one in its own way.
type shouting struct{ err error }

func (s shouting) Error() string { return strings.ToUpper(s.err.Error()) }

func (s shouting) Unwrap() error { return s.err }

// scan returns the error of pgx for a value that does not fit the Go type.
func scan(t *testing.T, oid uint32, value string, target any) error {
	t.Helper()
	err := pgx.ScanRow(pgtype.NewMap(), []pgconn.FieldDescription{{Name: "title", DataTypeOID: oid}}, [][]byte{[]byte(value)}, target)
	require.ErrorContains(t, err, "secret")
	return err
}

func TestError_KeepsWhatHappened_NotTheContent(t *testing.T) {
	refused := &pgconn.PgError{Severity: "ERROR", Code: "22P02", Message: `invalid input syntax for type json: "my secret"`, Detail: secret}
	for name, tc := range map[string]struct {
		err  error
		want []string
	}{
		"value refused by the database": {refused, []string{"SQLSTATE 22P02"}},
		"two of them": {
			errors.Join(refused, &pgconn.PgError{Severity: "ERROR", Code: "22001", Message: "too long: " + secret}),
			[]string{"SQLSTATE 22P02", "SQLSTATE 22001"},
		},
		"list for a time":           {encode(t, pgtype.TimestamptzOID, []string{secret}), []string{"args[0]"}},
		"struct for a text":         {encode(t, pgtype.TextOID, struct{ Title string }{secret}), []string{"args[0]"}},
		"JSON that is none":         {encode(t, pgtype.JSONBOID, map[string]any{secret + "\n": func() {}}), []string{"args[0]"}},
		"not from a query":          {encodeAlone(t, pgtype.UUIDOID, secret), []string{"unable to encode"}},
		"beside another error":      {errors.Join(refused, encodeAlone(t, pgtype.UUIDOID, secret)), []string{"SQLSTATE 22P02", "unable to encode"}},
		"text changed by a wrapper": {shouting{refused}, []string{"SQLSTATE 22P02"}},
		"with a line break":         {appendTo(t, []string{"my\nsecret"}), []string{"unable to encode"}},
		"JSON read as a time":       {scan(t, pgtype.JSONBOID, `"`+secret+`"`, new(time.Time)), []string{"dest[0]", "title"}},
		"text read as a number":     {scan(t, pgtype.Int8OID, secret, new(int)), []string{"dest[0]", "title"}},
	} {
		t.Run(name, func(t *testing.T) {
			got := logsafe.Error(fmt.Errorf("store the title: %w", fmt.Errorf("in between: %w", tc.err)))
			if name != "text changed by a wrapper" {
				assert.Contains(t, got, "store the title: in between: ")
			}
			for _, want := range tc.want {
				assert.Contains(t, got, want)
			}
			for _, part := range []string{"secret", "0x73, 0x65"} { // Go writes bytes like this
				assert.NotContains(t, strings.ToLower(got), part)
			}
		})
	}
}

func TestError_OtherErrors_StayAsTheyAre(t *testing.T) {
	assert.Equal(t, "commit: closed pool", logsafe.Error(fmt.Errorf("commit: %w", errors.New("closed pool"))))
	assert.Empty(t, logsafe.Error(nil))
}

func TestPanic_NamesOnlyFaultsOfTheRuntime(t *testing.T) {
	assert.Equal(t, "string", logsafe.Panic(secret))
	assert.Equal(t, "*errors.errorString", logsafe.Panic(errors.New(secret)))
	defer func() { assert.Contains(t, logsafe.Panic(recover()), "is string, not int") }()
	var value any = secret
	_ = value.(int)
}
