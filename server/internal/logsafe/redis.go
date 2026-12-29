package logsafe

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"reflect"
	"slices"
	"strings"
)

// The kinds of refusals that Redis has. Any other word in their place can be content,
// see Redis.
var refusals = []string{
	"ERR", "NOPERM", "NOAUTH", "WRONGPASS", "DENIED", "NOPROTO", "WRONGTYPE", "LOADING", "BUSY", "OOM", "MISCONF",
	"READONLY", "MASTERDOWN", "NOREPLICAS", "EXECABORT", "MOVED", "ASK", "TRYAGAIN", "CLUSTERDOWN", "CROSSSLOT",
}

// Redis returns the text for an error of the Redis client. Every error of sending or
// receiving content has to go through here before it is logged.
//
// Redis quotes the command that it refuses. And the client quotes what it cannot
// understand, which can be anything that has gone through Redis: if the line falls
// silent for too long in the middle of an answer, the client takes the second part for
// another answer. Its errors have no types of their own. So only the text of errors
// that are known to be harmless is kept.
func Redis(err error) string {
	if err == nil {
		return ""
	}
	var refused interface {
		error
		RedisError()
	}
	if errors.As(err, &refused) {
		if kind, _, _ := strings.Cut(refused.Error(), " "); slices.Contains(refusals, kind) {
			return "refused by redis: " + kind
		}
		return "refused by redis"
	}
	var network net.Error
	if errors.As(err, &network) {
		return network.Error() // without what is around it
	}
	for _, known := range []error{io.EOF, io.ErrUnexpectedEOF, net.ErrClosed, context.Canceled} {
		if errors.Is(err, known) {
			return known.Error()
		}
	}
	for inner := errors.Unwrap(err); inner != nil; inner = errors.Unwrap(err) {
		err = inner
	}
	return fmt.Sprintf("an error of type %T, whose text could be content", err)
}

// RedisLogger is for redis.SetLogger. Without it the client prints its messages as
// plain text, with errors in them, see Redis. The zero value is ready to use.
type RedisLogger struct{ limit Limit }

// Printf logs the message. Of its arguments only numbers and errors are known, and what
// they can contain; for the others there is just the type.
func (l *RedisLogger) Printf(ctx context.Context, format string, args ...any) {
	skipped, ok := l.limit.Allow()
	if !ok {
		return
	}
	safe := make([]any, len(args))
	for i, arg := range args {
		safe[i] = harmless(arg)
	}
	slog.WarnContext(ctx, "redis client", "detail", fmt.Sprintf(format, safe...), "not_logged", skipped)
}

func harmless(arg any) any {
	if err, ok := arg.(error); ok {
		return Redis(err)
	}
	switch kind := reflect.ValueOf(arg).Kind(); {
	case kind == reflect.Invalid, kind == reflect.Bool, reflect.Int <= kind && kind <= reflect.Float64:
		return arg // nil, true or a number
	}
	return fmt.Sprintf("(%T left out)", arg)
}
