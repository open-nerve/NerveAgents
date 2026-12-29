package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// runServer is run, which replaces the default logger, without that lasting
// longer than the test.
func runServer(t *testing.T, getenv func(string) string, stderr io.Writer) int {
	t.Helper()
	testutil.RestoreLog(t)
	return run(context.Background(), getenv, stderr, defaults())
}

func TestRunServer_DoesNotAffectOtherTests(t *testing.T) {
	logger, output := slog.Default(), log.Writer()
	t.Run("run", func(t *testing.T) {
		runServer(t, func(string) string { return "" }, io.Discard)
		require.NotSame(t, logger, slog.Default())
	})
	assert.Same(t, logger, slog.Default())
	assert.Equal(t, output, log.Writer())
}

func TestRun_MissingConfig_Exits1AndNamesVariables(t *testing.T) {
	var stderr bytes.Buffer
	code := runServer(t, func(string) string { return "" }, &stderr)
	assert.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "NA_DATABASE_URL")
	assert.Contains(t, stderr.String(), "NA_PUBLIC_URL")
}

func TestRun_UnreachableDatabase_Exits1WithoutLeakingSecrets(t *testing.T) { // 重点检查 2
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://na:super-secret-pw@127.0.0.1:1/na?connect_timeout=1",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	var stderr bytes.Buffer
	code := runServer(t, func(k string) string { return env[k] }, &stderr)
	assert.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "connection refused")
	assert.NotContains(t, stderr.String(), "super-secret-pw")
	assert.NotContains(t, stderr.String(), "initial-secret")
}

func TestOpenRedis_ClientLibraryMessagesGoToTheStructuredLog(t *testing.T) {
	logged := testutil.CaptureLog(t)

	client, err := openRedis(context.Background(), "redis://127.0.0.1:1/0")
	require.NoError(t, err)
	defer func() { _ = client.Close() }()

	assert.Eventually(t, func() bool { // another test may have used up this second
		_ = client.Ping(t.Context()).Err()
		return len(logged.Lines(t, "redis client")) > 0
	}, 20*time.Second, time.Millisecond)
}

// The server goes on without it, but nobody should have to guess what is missing.
func TestOpenRedis_NobodyAnswers_SaysSoSoonAndWithoutTheURL(t *testing.T) {
	silent := listen(t) // takes connections, and that is all
	defer func() { _ = silent.Close() }()
	for name, tc := range map[string]struct{ address, reason string }{
		"refused": {"127.0.0.1:1", "connection refused"},
		"silent":  {silent.Addr().String(), "timeout"},
	} {
		t.Run(name, func(t *testing.T) {
			logged := testutil.CaptureLog(t)
			begun := time.Now()
			client, err := openRedis(context.Background(), "redis://leaked-user:super-secret@"+tc.address+"/7")
			require.NoError(t, err)
			defer func() { _ = client.Close() }()
			assert.Less(t, time.Since(begun), 5*time.Second)

			lines := strings.Split(strings.TrimSpace(logged.String()), "\n")
			var entry struct{ Level, Msg, Impact, Remedy, Error string }
			require.NoError(t, json.Unmarshal([]byte(lines[len(lines)-1]), &entry))
			assert.Equal(t, "WARN", entry.Level)
			assert.Equal(t, "cannot connect to redis", entry.Msg)
			assert.Contains(t, entry.Impact, "the server starts without it")
			assert.Contains(t, entry.Remedy, "NA_REDIS_URL")
			assert.Contains(t, entry.Error, tc.reason)
			for _, secret := range []string{"leaked-user", "super-secret", "redis://"} {
				assert.NotContains(t, logged.String(), secret)
			}
		})
	}
}

func TestOpenRedis_ToldToStop_IsNoReasonForAWarning(t *testing.T) {
	logged := testutil.CaptureLog(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	client, err := openRedis(ctx, "redis://127.0.0.1:1/0")
	require.NoError(t, err)
	defer func() { _ = client.Close() }()
	assert.NotContains(t, logged.String(), "cannot connect to redis")
}

// redisThatStops is a Redis that sends a message in two parts, the second one once
// proceed is closed, and then the message "whole". It returns its address.
func redisThatStops(t *testing.T, first, second string, proceed <-chan struct{}) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	t.Cleanup(func() { _ = listener.Close() })
	serve := func(conn net.Conn) {
		defer func() { _ = conn.Close() }()
		in := bufio.NewScanner(conn)
		for in.Scan() { // the client writes each word of a command on a line of its own
			answer := ""
			switch strings.ToLower(in.Text()) {
			case "hello":
				answer = "%1\r\n+proto\r\n:3\r\n"
			case "ping":
				answer = "+PONG\r\n"
			case "client":
				answer = "+OK\r\n"
			case "subscribe":
				answer = ">3\r\n+subscribe\r\n+channel\r\n:1\r\n" +
					fmt.Sprintf(">3\r\n+message\r\n+channel\r\n$%d\r\n%s", len(first+second), first)
			}
			if _, err := io.WriteString(conn, answer); err != nil {
				return
			}
			if answer != "" && strings.ToLower(in.Text()) == "subscribe" {
				select {
				case <-proceed:
				case <-t.Context().Done():
					return
				}
				_, _ = io.WriteString(conn, second+"\r\n>3\r\n+message\r\n+channel\r\n+whole\r\n")
			}
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go serve(conn)
		}
	}()
	return listener.Addr().String()
}

// After a break in the middle of a message, the client library takes the rest for
// something else, and logs what it cannot understand by itself.
func TestOpenRedis_AMessageIsCutInHalf_TheLibraryDoesNotLogIt(t *testing.T) {
	logged := testutil.CaptureLog(t)
	begun := time.Now()
	// Again if another test has used up this second of the log.
	for !strings.Contains(logged.String(), "push: error reading push notification") {
		require.Less(t, time.Since(begun), 20*time.Second, "the library has nothing to say")
		receiveCutInHalf(t)
	}
	assert.NotContains(t, logged.String(), "secret")
}

func receiveCutInHalf(t *testing.T) {
	t.Helper()
	proceed := make(chan struct{})
	client, err := openRedis(t.Context(), "redis://"+redisThatStops(t, "secret-1", ">secret-2", proceed))
	require.NoError(t, err)
	defer func() { assert.NoError(t, client.Close()) }()
	channel := client.Subscribe(t.Context(), "channel")
	defer func() { _ = channel.Close() }()
	_, err = channel.ReceiveTimeout(t.Context(), 10*time.Second) // that it is subscribed
	require.NoError(t, err)

	_, err = channel.ReceiveTimeout(t.Context(), 10*time.Millisecond)
	require.ErrorIs(t, err, os.ErrDeadlineExceeded)
	close(proceed)
	message, err := channel.ReceiveTimeout(t.Context(), 10*time.Second)
	require.NoError(t, err)
	assert.Equal(t, "whole", message.(*redis.Message).Payload, "the library has only logged that something is wrong")
}

func TestOpenRedis_InvalidURL_ErrorHidesPassword(t *testing.T) { // 重点检查 2
	_, err := openRedis(context.Background(), "redis://na:super-secret/pw@127.0.0.1:1/0")
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "super-secret")
}

// Without percent-encoding, the start of such a password is read as the port and
// the user name as the host, and the URL still parses.
func TestOpenRedis_MisreadURL_IsRejectedWithoutQuotingIt(t *testing.T) { // 重点检查 2
	for name, url := range map[string]string{
		"hash in password":          "redis://leaked-user:9973#rest@127.0.0.1:1/0",
		"question mark in password": "redis://leaked-user:9973?client_name=rest@127.0.0.1:1",
		"at sign before hash":       "redis://na:pw@leaked-user:9973#rest@127.0.0.1:1/0",
		"hash and no host":          "redis://leaked-user:9973#rest",
	} {
		t.Run(name, func(t *testing.T) {
			logged := testutil.CaptureLog(t)

			_, err := openRedis(context.Background(), url)

			require.ErrorContains(t, err, "invalid redis URL")
			for _, secret := range []string{"leaked-user", "9973"} {
				assert.NotContains(t, err.Error(), secret)
				assert.NotContains(t, logged.String(), secret)
			}
		})
	}
}

func TestOpenRedis_AtSignInThePassword_MustBePercentEncoded(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel() // only check the address
	logged := testutil.CaptureLog(t)
	marker := rand.Text()
	address := func(separator string) string {
		return "redis://:" + marker + separator + marker + "@127.0.0.1:1/0"
	}
	client, err := openRedis(ctx, address("@"))
	if client != nil {
		require.NoError(t, client.Close())
	}
	require.Error(t, err)
	require.False(t, strings.Contains(err.Error()+logged.String(), marker), "the error quotes the setting")
	assert.ErrorContains(t, err, "NA_REDIS_URL")
	assert.ErrorContains(t, err, "@ as %40")

	client, err = openRedis(ctx, address("%40"))
	require.NoError(t, err)
	require.NoError(t, client.Close())
	assert.True(t, client.Options().Password == marker+"@"+marker)
}

func TestRun_StopDuringDatabaseConnection_DoesNotReportAFailure(t *testing.T) {
	testutil.RestoreLog(t)
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	defer func() { _ = listener.Close() }()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://" + listener.Addr().String() + "/db?sslmode=disable",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": rand.Text(),
	}
	var logged testutil.Log
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, func(k string) string { return env[k] }, &logged, defaults()) }()
	require.NoError(t, listener.(*net.TCPListener).SetDeadline(time.Now().Add(5*time.Second)))
	conn, err := listener.Accept()
	require.NoError(t, err)
	defer func() { _ = conn.Close() }()
	cancel()
	require.Equal(t, 0, testutil.Receive(t, "the end of the program", exited))
	assert.Contains(t, logged.String(), "stopped before it had started")
	assert.NotContains(t, logged.String(), "cannot connect")
	assert.NotContains(t, logged.String(), "ERROR")
}

func TestRun_StartupFailure_SaysWhatHappenedAndWhatToDo(t *testing.T) {
	valid := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://na:na@127.0.0.1:1/na?connect_timeout=1",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	for name, tc := range map[string]struct {
		env             map[string]string
		problem, remedy string
	}{
		"missing configuration": {map[string]string{}, "invalid configuration", "environment variables"},
		"database unreachable":  {valid, "cannot connect to the database", "NA_DATABASE_URL"},
	} {
		t.Run(name, func(t *testing.T) {
			var stderr bytes.Buffer
			code := runServer(t, func(k string) string { return tc.env[k] }, &stderr)
			assert.Equal(t, 1, code)
			assertStartupFailure(t, stderr.String(), tc.problem, tc.remedy)
		})
	}
}

// assertStartupFailure checks the last log line of a server that did not start.
func assertStartupFailure(t *testing.T, log, problem, remedy string) {
	t.Helper()
	lines := strings.Split(strings.TrimSpace(log), "\n")
	var entry struct {
		Level, Msg, Impact, Remedy, Error string
	}
	require.NoError(t, json.Unmarshal([]byte(lines[len(lines)-1]), &entry))
	assert.Equal(t, "ERROR", entry.Level)
	assert.Equal(t, problem, entry.Msg)
	assert.Equal(t, "the server did not start", entry.Impact)
	assert.Contains(t, entry.Remedy, remedy)
	assert.NotEmpty(t, entry.Error)
}

func TestServe_Cancelled_FinishesRequestsInFlight(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	entered, release := make(chan struct{}), make(chan struct{})
	handler := http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		close(entered)
		<-release
		_, _ = io.WriteString(w, "done")
	})
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)

	served := make(chan error, 1)
	go func() { served <- serveOnly(ctx, listener, newServer(handler)) }()

	type reply struct {
		body string
		err  error
	}
	replies := make(chan reply, 1)
	go func() {
		res, err := http.Get("http://" + listener.Addr().String())
		if err != nil {
			replies <- reply{err: err}
			return
		}
		defer func() { _ = res.Body.Close() }()
		body, err := io.ReadAll(res.Body)
		replies <- reply{string(body), err}
	}()

	select {
	case <-entered:
	case got := <-replies:
		t.Fatalf("the request has not arrived: %v", got.err)
	case err := <-served:
		t.Fatalf("serve returned at once: %v", err)
	}
	cancel()
	// Shutting down starts by closing the listener; wait for that, then check
	// that serve is still waiting for the request.
	require.Eventually(t, func() bool {
		conn, err := net.Dial("tcp", listener.Addr().String())
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	}, 5*time.Second, 10*time.Millisecond)
	select {
	case err := <-served:
		t.Fatalf("serve returned before the request finished: %v", err)
	default:
	}
	close(release)

	got := testutil.Receive(t, "the answer", replies)
	require.NoError(t, got.err)
	assert.Equal(t, "done", got.body)
	require.NoError(t, testutil.Receive(t, "the end of the server", served))
}

// serveOnly is serve for a handler that leaves nothing to end.
func serveOnly(ctx context.Context, listener net.Listener, server *http.Server) error {
	return errors.Join(serve(ctx, context.Background(), time.Hour, listener, server, func() error { return nil }))
}

func listen(t *testing.T) net.Listener {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	return listener
}

// get makes a request, and returns the error once there is an answer or none.
func get(address string) <-chan error {
	done := make(chan error, 1)
	go func() {
		res, err := http.Get("http://" + address)
		if err == nil {
			err = res.Body.Close()
		}
		done <- err
	}()
	return done
}

// If one waited for the other, requests that only the application can end would use up
// all of the time.
func TestServe_Cancelled_EndsRequestsAndTheApplicationTogether(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	closing := make(chan struct{})
	listener := listen(t)
	served := make(chan error, 1)
	go func() {
		served <- errors.Join(serve(ctx, context.Background(), time.Hour, listener, newServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			cancel()
			<-closing
		})), func() error { close(closing); return assert.AnError }))
	}()
	require.NoError(t, testutil.Receive(t, "the answer", get(listener.Addr().String())))
	assert.ErrorIs(t, testutil.Receive(t, "the end of the server", served), assert.AnError)
}

type failingListener struct {
	net.Listener
	failed chan struct{}
}

func (l failingListener) Accept() (net.Conn, error) {
	accepted := make(chan net.Conn, 1)
	go func() {
		if conn, err := l.Listener.Accept(); err == nil {
			accepted <- conn
		}
	}()
	select {
	case conn := <-accepted:
		return conn, nil
	case <-l.failed:
		return nil, assert.AnError
	}
}

func TestServe_TheListenerFails_EndsInOrder(t *testing.T) {
	listener := failingListener{listen(t), make(chan struct{})}
	closing := make(chan struct{})
	served := make(chan error, 1)
	go func() {
		served <- errors.Join(serve(t.Context(), context.Background(), time.Hour, listener, newServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			close(listener.failed)
			<-closing
		})), func() error { close(closing); return nil }))
	}()
	require.NoError(t, testutil.Receive(t, "the answer", get(listener.Addr().String())), "a request in progress is answered")
	err := testutil.Receive(t, "the end of the server", served)
	require.ErrorIs(t, err, assert.AnError)
	assert.ErrorContains(t, err, "serve")
}

func TestServe_TimeIsOver_ClosesByForce(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	over, end := context.WithCancel(t.Context())
	release := make(chan struct{})
	defer close(release)
	listener := listen(t)
	served := make(chan error, 1)
	go func() {
		served <- errors.Join(serve(ctx, over, time.Hour, listener, newServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			cancel()
			<-release
		})), func() error { <-over.Done(); return assert.AnError }))
	}()
	answered := get(listener.Addr().String())
	<-ctx.Done()
	testutil.MustWait(t, served)
	end()
	assert.ErrorIs(t, testutil.Receive(t, "the end of the server", served), assert.AnError)
	assert.Error(t, testutil.Receive(t, "the end of the request", answered))
}

func TestServe_CancelledBeforeItBegins_EndsAtOnce(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	listener := listen(t)
	served := make(chan error, 1)
	go func() { served <- serveOnly(ctx, listener, newServer(http.NotFoundHandler())) }()
	require.NoError(t, testutil.Receive(t, "the end of the server", served))
	require.Eventually(t, func() bool {
		conn, err := net.Dial("tcp", listener.Addr().String())
		if err == nil {
			_ = conn.Close()
		}
		return err != nil
	}, 5*time.Second, time.Millisecond, "the listener is still open")
}

// The HTTP server would wait for them for five seconds, as a request could come.
func TestServe_ConnectionsWithoutARequest_DoNotDelayTheEnd(t *testing.T) {
	logged := testutil.CaptureLog(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	listener := listen(t)
	served := make(chan error, 1)
	go func() {
		served <- errors.Join(serve(ctx, context.Background(), 4*time.Second, listener, newServer(http.NotFoundHandler()), func() error { return nil }))
	}()
	send(t, listener.Addr().String(), "")
	require.NoError(t, testutil.Receive(t, "the answer", get(listener.Addr().String()))) // so the first one is accepted
	cancel()
	assert.NoError(t, testutil.Receive(t, "the end of the server", served))
	assert.NotContains(t, logged.String(), "connections are closed", "they are closed at once")
}

// Anybody can make such connections, without a login. The requests have been answered as
// far as the handler is concerned.
func TestServe_AClientNeitherSendsNorTakesAnything_IsNotWaitedForLong(t *testing.T) {
	for name, tc := range map[string]struct {
		request string
		held    bool
	}{
		"the rest of the request does not come": {"POST / HTTP/1.1\r\nHost: na.example\r\nContent-Length: 1000\r\n\r\nx", false},
		"it does not take the answer":           {"GET / HTTP/1.1\r\nHost: na.example\r\n\r\n", true},
	} {
		t.Run(name, func(t *testing.T) {
			logged := testutil.CaptureLog(t)
			network := &testutil.HeldNetwork{}
			if tc.held {
				network.Lock()
				defer network.Unlock()
			}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			listener := listen(t)
			served, handled, closed := make(chan error, 1), make(chan struct{}), make(chan struct{})
			go func() {
				served <- errors.Join(serve(ctx, context.Background(), 10*time.Millisecond, network.Listen(listener),
					newServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { close(handled) })),
					func() error { <-closed; return nil }))
			}()
			send(t, listener.Addr().String(), tc.request)
			testutil.Receive(t, "the request", handled)

			cancel()
			testutil.MustWait(t, served) // the application may still be answering others
			close(closed)
			assert.NoError(t, testutil.Receive(t, "the end of the server", served))
			assert.Contains(t, logged.String(), "connections are closed")
			assert.NotContains(t, logged.String(), "ERROR")
		})
	}
}

// send sends text to the address, and leaves the connection open until the test ends.
func send(t *testing.T, address, text string) {
	t.Helper()
	conn, err := net.Dial("tcp", address)
	require.NoError(t, err)
	t.Cleanup(func() { _ = conn.Close() })
	_, err = io.WriteString(conn, text)
	require.NoError(t, err)
}

func TestWithin(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	assert.NoError(t, within(ctx, time.Millisecond, "things", func() {}))
	release := make(chan struct{})
	defer close(release)
	ended := make(chan error, 1)
	go func() { ended <- within(ctx, time.Millisecond, "things", func() { <-release }) }()
	testutil.MustWait(t, ended)
	cancel()
	assert.ErrorContains(t, testutil.Receive(t, "the end", ended), "things have not ended")
}

// Something else may have used up the time.
func TestWithin_TimeIsOverAlready_GivesItAMomentAllTheSame(t *testing.T) {
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	assert.NoError(t, within(ctx, time.Minute, "things", func() { time.Sleep(10 * time.Millisecond) }))
}

func TestRun_ToldToStopBeforeItHasStarted_IsNoFailure(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_DATABASE_URL":     "postgres://na:na@127.0.0.1:1/na?connect_timeout=1",
		"NA_REDIS_URL":        "redis://127.0.0.1:1/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	var stderr bytes.Buffer
	assert.Equal(t, 0, run(ctx, func(k string) string { return env[k] }, &stderr, defaults()))
	assert.Contains(t, stderr.String(), "stopped before it had started")
	assert.NotContains(t, stderr.String(), "ERROR")
}

// The HTTP server reports a panic in a handler through its error log. That must
// not be filtered out together with the informational messages.
func TestServe_HandlerPanic_IsLoggedAsErrorAtWarnLevel(t *testing.T) {
	testutil.RestoreLog(t)
	var logged testutil.Log
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logged, &slog.HandlerOptions{Level: slog.LevelWarn})))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	served := make(chan error, 1)
	go func() {
		served <- serveOnly(ctx, listener, newServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
			panic("handler broke")
		})))
	}()

	// The server logs the panic before it closes the connection, so the record
	// is there once the request has failed.
	res, err := http.Get("http://" + listener.Addr().String())
	if err == nil {
		_ = res.Body.Close()
	}
	require.Error(t, err)

	var entry struct{ Level, Msg string }
	require.NoError(t, json.Unmarshal([]byte(logged.String()), &entry), "log: %q", logged.String())
	assert.Equal(t, "ERROR", entry.Level)
	assert.Contains(t, entry.Msg, "handler broke")

	cancel()
	require.NoError(t, <-served)
}

// timed runs the real server with another limit for sending a request, and returns
// its address.
func timed(t *testing.T, limit time.Duration, handler http.Handler) (address string) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	server := newServer(handler)
	require.Equal(t, time.Minute, server.ReadTimeout)
	server.ReadTimeout = limit
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- serveOnly(ctx, listener, server) }()
	t.Cleanup(func() {
		cancel()
		assert.NoError(t, testutil.Receive(t, "the end of the server", served))
	})
	return listener.Addr().String()
}

// The client sends a byte now and then, so that it is never quiet for long.
func TestServer_BodyThatTrickles_IsCutOff(t *testing.T) {
	for name, tc := range map[string]struct {
		handler http.HandlerFunc
		status  int
	}{
		"while it is read": {func(w http.ResponseWriter, r *http.Request) {
			_, err := httpx.ReadBytes(w, r)
			httpx.WriteError(w, r, err)
		}, http.StatusBadRequest},
		"although nobody reads":  {func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }, http.StatusNoContent},
		"although it is ignored": {func(http.ResponseWriter, *http.Request) {}, http.StatusOK},
	} {
		t.Run(name, func(t *testing.T) {
			conn, err := net.Dial("tcp", timed(t, 100*time.Millisecond, tc.handler))
			require.NoError(t, err)
			defer func() { _ = conn.Close() }()
			_, err = io.WriteString(conn, "POST / HTTP/1.1\r\nHost: na.example\r\nContent-Length: 100000\r\n\r\n")
			require.NoError(t, err)
			go func() {
				for {
					if _, err := io.WriteString(conn, "x"); err != nil {
						return
					}
					time.Sleep(5 * time.Millisecond)
				}
			}()

			require.NoError(t, conn.SetReadDeadline(time.Now().Add(10*time.Second)))
			in := bufio.NewReader(conn)
			res, err := http.ReadResponse(in, nil)
			require.NoError(t, err)
			body, err := io.ReadAll(res.Body)
			require.NoError(t, err)
			require.NoError(t, res.Body.Close())
			assert.Equal(t, tc.status, res.StatusCode)
			if tc.status == http.StatusBadRequest {
				answer, err := protocol.Decode[protocol.ErrorBody]("ErrorBody", body)
				require.NoError(t, err, "%s", body)
				assert.Equal(t, protocol.ErrorCodeInvalidRequest, answer.Error.Code)
			}
			_, err = io.Copy(io.Discard, in) // until the server closes the connection
			assert.NotErrorIs(t, err, os.ErrDeadlineExceeded, "the connection is still open")
		})
	}
}

func TestServer_HandlerThatWorksLonger_IsNotDisturbed(t *testing.T) {
	const limit = 50 * time.Millisecond
	for name, tc := range map[string]struct{ method, body string }{
		"after reading the body": {"POST", `{"password":"12345"}`},
		"without a body":         {"POST", ""},
		"get":                    {"GET", ""},
	} {
		t.Run(name, func(t *testing.T) {
			address := timed(t, limit, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				begun := time.Now()
				_, err := io.ReadAll(r.Body)
				assert.NoError(t, err)
				select {
				case <-r.Context().Done():
					t.Errorf("cancelled after %v", time.Since(begun))
				case <-time.After(6 * limit):
				}
				w.WriteHeader(http.StatusNoContent)
			}))
			r, err := http.NewRequest(tc.method, "http://"+address, nil)
			require.NoError(t, err)
			client := &http.Client{Transport: &http.Transport{}}
			defer client.CloseIdleConnections()
			// The second request uses the same connection.
			for range 2 {
				r.Body, r.ContentLength = io.NopCloser(strings.NewReader(tc.body)), int64(len(tc.body))
				res, err := client.Do(r)
				require.NoError(t, err)
				require.NoError(t, res.Body.Close())
				assert.Equal(t, http.StatusNoContent, res.StatusCode)
			}
		})
	}
}

// Nor is it for a web socket, which begins as a request.
func TestServer_WebSocket_OutlivesTheLimit(t *testing.T) {
	const limit = 50 * time.Millisecond
	received := make(chan error, 1)
	address := timed(t, limit, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, nil)
		if !assert.NoError(t, err) {
			return
		}
		_, _, err = conn.Read(context.Background())
		received <- err
		_ = conn.CloseNow()
	}))
	conn, _, err := websocket.Dial(t.Context(), "ws://"+address, nil)
	require.NoError(t, err)
	defer func() { _ = conn.CloseNow() }()
	select {
	case err := <-received:
		t.Fatalf("ended by the server: %v", err)
	case <-time.After(6 * limit):
	}
	require.NoError(t, conn.Write(t.Context(), websocket.MessageText, []byte("late")))
	require.NoError(t, testutil.Receive(t, "the message", received))
}

func TestDownloads_ReleaseBuildChecksThePackageBeforeTheDatabase(t *testing.T) {
	old := version
	t.Cleanup(func() { version = old })
	version = "1.2.3"
	env := map[string]string{
		"NA_PUBLIC_URL":       "https://na.example",
		"NA_DATABASE_URL":     "://",
		"NA_REDIS_URL":        "://",
		"NA_INITIAL_PASSWORD": t.Name(),
	}
	var stderr bytes.Buffer
	code := runServer(t, func(k string) string { return env[k] }, &stderr)
	require.Equal(t, 1, code)
	assert.Contains(t, stderr.String(), "edge")
	assert.Contains(t, stderr.String(), "remedy")
	assert.NotContains(t, stderr.String(), "database")
	assert.NotContains(t, stderr.String(), t.Name())
	exe, err := os.Executable()
	require.NoError(t, err)
	assert.NotContains(t, stderr.String(), exe)
}
