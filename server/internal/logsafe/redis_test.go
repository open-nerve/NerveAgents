package logsafe_test

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

type refusal string

func (r refusal) Error() string { return string(r) }
func (refusal) RedisError()     {}

func TestRedis_KeepsWhatHappened_NotTheContent(t *testing.T) {
	_, notANumber := strconv.Atoi("secret")
	dial := &net.OpError{Op: "dial", Net: "tcp", Addr: &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: 1}, Err: syscall.ECONNREFUSED}
	for _, tc := range []struct {
		err      error
		expected string
	}{
		{nil, ""},
		{refusal("ERR unknown command 'publish', with args beginning with: 'a secret'"), "refused by redis: ERR"},
		{fmt.Errorf("a secret: %w", refusal("NOPERM no permissions for a secret")), "refused by redis: NOPERM"},
		{refusal("OOM"), "refused by redis: OOM"},
		// The library takes text for a refusal if it begins with "-".
		{refusal("secret text"), "refused by redis"},
		{refusal("SECRET text"), "refused by redis"},
		{refusal(""), "refused by redis"},
		{dial, "dial tcp 127.0.0.1:1: connection refused"},
		{fmt.Errorf("a secret: %w", dial), "dial tcp 127.0.0.1:1: connection refused"},
		{os.ErrDeadlineExceeded, "i/o timeout"},
		{fmt.Errorf("a secret: %w", io.EOF), "EOF"},
		{io.ErrUnexpectedEOF, "unexpected EOF"},
		{net.ErrClosed, "use of closed network connection"},
		{context.Canceled, "context canceled"},
		{fmt.Errorf("a secret: %w", context.DeadlineExceeded), "context deadline exceeded"},
		{errors.New("redis: can't parse \"secret\""), "an error of type *errors.errorString, whose text could be content"},
		{fmt.Errorf("a secret: %w", notANumber), "an error of type *errors.errorString, whose text could be content"},
		{&strconv.NumError{Num: "secret"}, "an error of type *strconv.NumError, whose text could be content"},
	} {
		assert.Equal(t, tc.expected, logsafe.Redis(tc.err))
	}
}

func TestRedisLogger_LeavesOutWhatCouldBeContent(t *testing.T) {
	log := testutil.CaptureLog(t)
	printf := func(format string, args ...any) {
		var logger logsafe.RedisLogger // a new one, as each is limited
		logger.Printf(t.Context(), format, args...)
	}
	printf("conn[%d] after %s, %d attempts, %v: %v",
		uint64(7), 2*time.Second, 5, true, errors.New("can't parse \"secret\""))
	printf("%s and %q and %+v", "secret", []byte("secret"), struct{ Text string }{"secret"})
	printf("failed: %v", fmt.Errorf("a secret: %w", io.EOF))
	printf("nothing: %v", nil)
	assert.NotContains(t, log.String(), "secret")
	for _, expected := range []string{
		`conn[7] after 2s, 5 attempts, true: an error of type *errors.errorString, whose text could be content`,
		`(string left out) and \"([]uint8 left out)\" and (struct { Text string } left out)`,
		`failed: EOF`, `nothing: <nil>`, `"msg":"redis client"`, `"level":"WARN"`,
	} {
		assert.Contains(t, log.String(), expected)
	}
}
