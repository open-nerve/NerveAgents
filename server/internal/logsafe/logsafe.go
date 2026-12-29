// Package logsafe keeps the log harmless. It turns errors into texts for it: the log
// must not contain what people write, but the texts of database errors quote it. And
// it limits the lines that anybody can cause.
package logsafe

import (
	"fmt"
	"regexp"
	"runtime"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// notEncoded finds where pgx begins to describe a value that it could not send.
// These errors have no type of their own, and the value can contain anything,
// so it cannot be told where it ends.
var notEncoded = regexp.MustCompile(`(?s)(failed to encode args\[\d+\]|to encode\b).*`)

// Error returns the text of err without the values that PostgreSQL and pgx quote
// in their errors. Every error that may come from the database has to go through
// here before it is logged. It can only find what was wrapped with %w; other
// errors keep their text, so do not put content into those.
func Error(err error) string {
	if err == nil {
		return ""
	}
	text := err.Error()
	for _, found := range quoting(err) {
		quote := found.err.Error()
		if !strings.Contains(text, quote) {
			// Something has changed the text on the way, and what is left of the
			// quote cannot be found.
			return fmt.Sprintf("%T: %s", err, found.instead)
		}
		text = strings.ReplaceAll(text, quote, found.instead)
	}
	return notEncoded.ReplaceAllString(text, "$1 (value left out)")
}

type quotation struct {
	err     error
	instead string
}

// quoting returns the errors in the tree of err whose texts can quote a value.
func quoting(err error) []quotation {
	switch err := err.(type) { //nolint:errorlint // looks at each error of the tree by itself
	case *pgconn.ConnectError:
		return []quotation{{err, DatabaseConnection(err).Error()}}
	case *pgconn.PgError:
		return []quotation{{err, "refused by the database (SQLSTATE " + err.Code + ")"}}
	case pgx.ScanArgError:
		return []quotation{{err, fmt.Sprintf("can't scan into dest[%d] (col: %s, value left out)", err.ColumnIndex, err.FieldName)}}
	case interface{ Unwrap() error }:
		if inner := err.Unwrap(); inner != nil {
			return quoting(inner)
		}
	case interface{ Unwrap() []error }:
		var found []quotation
		for _, inner := range err.Unwrap() {
			found = append(found, quoting(inner)...)
		}
		return found
	}
	return nil
}

// Panic describes the value of a panic. It may be content, so only its type is
// given, unless the fault was found by the Go runtime.
func Panic(value any) string {
	if found, ok := value.(runtime.Error); ok {
		return found.Error()
	}
	return fmt.Sprintf("%T", value)
}
