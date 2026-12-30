//go:build integration

package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"os/exec"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/jackc/pgx/v5/stdlib"
	"github.com/pressly/goose/v3"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

func serverEnv(databaseURL, redisURL, listenAddr string) func(string) string {
	env := map[string]string{
		"NA_PUBLIC_URL":       "http://localhost:8080",
		"NA_LISTEN_ADDR":      listenAddr,
		"NA_DATABASE_URL":     databaseURL,
		"NA_REDIS_URL":        redisURL,
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
	return func(k string) string { return env[k] }
}

// listeningAddress returns the address the server logged, or "" if none yet.
func listeningAddress(log string) string {
	for line := range strings.Lines(log) {
		var entry struct{ Msg, Address string }
		if json.Unmarshal([]byte(line), &entry) == nil && entry.Msg == "server listening" {
			return entry.Address
		}
	}
	return ""
}

func waitUntilListening(t *testing.T, log *testutil.Log) (address string) {
	t.Helper()
	require.Eventually(t, func() bool {
		address = listeningAddress(log.String())
		return address != ""
	}, 30*time.Second, 10*time.Millisecond, "server did not start listening")
	return address
}

func TestRun_DatabaseRefuses_SaysWhyWithoutQuotingTheSettings(t *testing.T) {
	database, err := url.Parse(testutil.EmptyDB(t))
	require.NoError(t, err)
	for _, tc := range []struct{ code, explanation string }{
		{"28P01", "password authentication failed"},
		{"3D000", "database does not exist"},
	} {
		t.Run(tc.code, func(t *testing.T) {
			bad, marker := *database, rand.Text()
			if tc.code == "28P01" {
				bad.User = url.UserPassword(database.User.Username(), marker)
			} else {
				bad.Path = "/" + marker
			}
			var stderr bytes.Buffer
			env := serverEnv(bad.String(), "redis://127.0.0.1:1/0", "127.0.0.1:0")
			require.Equal(t, 1, runServer(t, env, &stderr))
			require.False(t, strings.Contains(stderr.String(), marker), "the log contains the setting")
			assertStartupFailure(t, stderr.String(), "cannot connect to the database", "NA_DATABASE_URL")
			assert.Contains(t, stderr.String(), tc.explanation)
			if tc.code == "28P01" {
				assert.Contains(t, stderr.String(), "POSTGRES_PASSWORD")
				assert.Contains(t, stderr.String(), "PGPASSWORD")
			}
			assert.Contains(t, stderr.String(), "SQLSTATE "+tc.code)
		})
	}
}

func TestRun_Starts_ServesHealth_AndStopsWhenCancelled(t *testing.T) {
	databaseURL, redisURL := testutil.EmptyDB(t), testutil.StartRedis(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	testutil.RestoreLog(t)
	var log testutil.Log
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, serverEnv(databaseURL, redisURL, "127.0.0.1:0"), &log, defaults()) }()

	address := waitUntilListening(t, &log)

	res, err := http.Get("http://" + address + "/healthz")
	require.NoError(t, err)
	body, err := io.ReadAll(res.Body)
	require.NoError(t, res.Body.Close())
	require.NoError(t, err)
	assert.Equal(t, http.StatusOK, res.StatusCode)
	assert.JSONEq(t, `{"status":"ok","version":"dev","components":{"database":"ok","redis":"ok"}}`, string(body))

	pool, err := db.Open(context.Background(), databaseURL)
	require.NoError(t, err)
	defer pool.Close()
	version, err := db.CurrentVersion(context.Background(), pool)
	require.NoError(t, err)
	assert.Equal(t, db.LatestVersion(), version)

	// A second server on the same address cannot start.
	var second bytes.Buffer
	assert.Equal(t, 1, runServer(t, serverEnv(databaseURL, redisURL, address), &second))
	assertStartupFailure(t, second.String(), "cannot listen for HTTP requests", "NA_LISTEN_ADDR")
	assert.Contains(t, second.String(), "the server ends its work", "it has begun already")

	cancel()
	select {
	case code := <-exited:
		assert.Equal(t, 0, code)
	case <-time.After(30 * time.Second):
		t.Fatal("server did not stop")
	}
}

func TestRun_SignInWithTheInitialPassword_WhichStaysOutOfTheLog(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var log testutil.Log
	exited := make(chan int, 1)
	go func() {
		exited <- run(ctx, func(name string) string {
			switch name {
			case "NA_PUBLIC_URL":
				return "http://localhost:8080/nerve"
			case "NA_LOG_LEVEL":
				return "debug"
			}
			return env(name)
		}, &log, defaults())
	}()
	address := waitUntilListening(t, &log)

	login := func(password string) *http.Response {
		r, err := http.NewRequest("POST", "http://"+address+"/nerve/api/login", strings.NewReader(`{"password":"`+password+`"}`))
		require.NoError(t, err)
		r.Header.Set("Origin", "http://localhost:8080")
		res, err := http.DefaultClient.Do(r)
		require.NoError(t, err)
		require.NoError(t, res.Body.Close())
		return res
	}
	assert.Equal(t, http.StatusForbidden, login("wrong-secret").StatusCode)
	res := login("initial-secret")
	require.Equal(t, http.StatusOK, res.StatusCode)
	cookies := res.Cookies()
	require.Len(t, cookies, 2) // of the login, and of the browser

	cancel()
	assert.Equal(t, 0, <-exited)
	for _, secret := range []string{"initial-secret", "wrong-secret", cookies[0].Value, cookies[1].Value} {
		assert.NotContains(t, log.String(), secret)
	}
}

func TestRun_WeakInitialPassword_NamesTheVariableOnly(t *testing.T) {
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var stderr bytes.Buffer
	code := runServer(t, func(name string) string {
		if name == "NA_INITIAL_PASSWORD" {
			return "tooshort"
		}
		return env(name)
	}, &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "the initial password is too weak", "NA_INITIAL_PASSWORD")
	assert.NotContains(t, stderr.String(), "tooshort")
}

// For example while one container takes over from another.
func TestRun_TwoServersThatStartTogether_BothRun(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var logs [2]testutil.Log
	exited := make(chan int, len(logs))
	for i := range logs {
		go func() { exited <- run(ctx, env, &logs[i], defaults()) }()
	}
	// Both use the default logger, so either of them may have written it.
	require.Eventually(t, func() bool {
		both := logs[0].String() + logs[1].String()
		return strings.Count(both, `"server listening"`) == 2 || len(exited) > 0
	}, 30*time.Second, 10*time.Millisecond)
	assert.Empty(t, exited, logs[0].String()+logs[1].String())
	cancel()
	for range logs {
		assert.Equal(t, 0, <-exited)
	}
}

func TestRun_TheRedisURLCannotBeRead_DoesNotStart(t *testing.T) {
	var stderr bytes.Buffer
	code := runServer(t, serverEnv(testutil.EmptyDB(t), "redis://na:super-secret/pw@127.0.0.1:1/0", "127.0.0.1:0"), &stderr)
	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "cannot connect to redis", "NA_REDIS_URL")
	assert.Contains(t, stderr.String(), "invalid redis URL")
	assert.NotContains(t, stderr.String(), "super-secret")
}

// comesLater returns the URL of the same Redis at another address, where nobody can be
// reached until come is called.
func comesLater(t *testing.T, redisURL string) (url string, come func()) {
	t.Helper()
	options, err := redis.ParseURL(redisURL)
	require.NoError(t, err)
	var there atomic.Bool
	listener := listen(t)
	t.Cleanup(func() { _ = listener.Close() })
	pass := func(conn net.Conn) {
		defer func() { _ = conn.Close() }()
		if !there.Load() {
			return
		}
		if behind, err := net.Dial("tcp", options.Addr); assert.NoError(t, err) {
			go func() { _, _ = io.Copy(behind, conn); _ = behind.Close() }()
			_, _ = io.Copy(conn, behind)
		}
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go pass(conn)
		}
	}()
	return "redis://" + listener.Addr().String() + "/0", func() { there.Store(true) }
}

func TestRun_RedisComesLater_OnlyLiveContentIsMissingUntilThen(t *testing.T) {
	testutil.RestoreLog(t)
	redisURL, come := comesLater(t, testutil.StartRedis(t))
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	var log testutil.Log
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, serverEnv(testutil.EmptyDB(t), redisURL, "127.0.0.1:0"), &log, defaults()) }()
	address := waitUntilListening(t, &log)
	assert.Contains(t, log.String(), `"msg":"cannot connect to redis"`)
	health := func() (status int, body string) {
		res, err := http.Get("http://" + address + "/healthz")
		require.NoError(t, err)
		defer func() { _ = res.Body.Close() }()
		data, err := io.ReadAll(res.Body)
		require.NoError(t, err)
		return res.StatusCode, string(data)
	}
	status, body := health()
	assert.Equal(t, http.StatusOK, status)
	assert.JSONEq(t, `{"status":"degraded","version":"dev","components":{"database":"ok","redis":"down"}}`, body)

	browser := testutil.NewBrowser(t, "http://localhost:8080", func() string { return "http://" + address + "/api" })
	browser.SignIn("initial-secret")
	id, credential := browser.Enroll("build-box")
	machine := testutil.DialEdge(t, "http://"+address+"/api/edge/ws")
	machine.Hello(id, credential)
	testutil.Expect[*protocol.CommandsPending](machine)
	adding := browser.Sending("POST", "/machines/"+id+"/projects", `{"path":"/a"}`)
	found := json.RawMessage(`{"resolvedPath":"/a"}`)
	machine.Send(&protocol.CommandResult{
		Type: protocol.CommandResultTypeCommandResult, CommandID: testutil.Expect[*protocol.Command](machine).CommandID, OK: true, Result: &found,
	})
	project := testutil.Decode[protocol.Project](t, testutil.Receive(t, "the project", adding)).ID
	session := testutil.Decode[protocol.Session](t, browser.Send("POST", "/projects/"+project+"/sessions", `{"agent":"codex","options":{}}`)).ID
	page := browser.Connect()
	page.Subscribe(session)
	testutil.Pushed[protocol.SubscribedPush](page)
	turn := testutil.Decode[protocol.PromptResponse](t, browser.Send("POST", "/sessions/"+session+"/prompt", `{"text":"hello"}`)).TurnID
	assert.Equal(t, "user_message", testutil.Pushed[protocol.RecordPush](page).Record.Kind, "all else works")

	come()
	typing, err := json.Marshal(protocol.MessageDeltaEvent{Kind: protocol.MessageDeltaEventKindMessageDelta, MessageID: "m", Text: "typing"})
	require.NoError(t, err)
	require.Eventually(t, func() bool {
		machine.Send(&protocol.Live{Type: protocol.LiveTypeLive, SessionID: session, TurnID: turn, Event: typing})
		return slices.ContainsFunc(page.Left(), func(got any) bool { _, live := got.(protocol.LivePush); return live })
	}, 30*time.Second, 20*time.Millisecond, "no live content")
	status, body = health()
	assert.Equal(t, http.StatusOK, status)
	assert.JSONEq(t, `{"status":"ok","version":"dev","components":{"database":"ok","redis":"ok"}}`, body)

	cancel()
	assert.Equal(t, 0, testutil.Receive(t, "the end of the program", exited), log.String())
}

func TestRun_DatabaseNewerThanProgram_TellsToUpgrade(t *testing.T) {
	ctx, databaseURL := context.Background(), testutil.EmptyDB(t)
	pool, err := db.Open(ctx, databaseURL)
	require.NoError(t, err)
	defer pool.Close()
	require.NoError(t, db.Migrate(ctx, pool))
	_, err = pool.Exec(ctx, `INSERT INTO goose_db_version (version_id, is_applied) VALUES ($1, true)`, db.LatestVersion()+1)
	require.NoError(t, err)

	var stderr bytes.Buffer
	code := runServer(t, serverEnv(databaseURL, "redis://127.0.0.1:1/0", "127.0.0.1:0"), &stderr)

	assert.Equal(t, 1, code)
	assertStartupFailure(t, stderr.String(), "the database is newer than this program", "upgrade nerveagents-server")
}

// The errors of PostgreSQL quote what is in the database.
func TestRun_StartFailsInTheDatabase_DoesNotQuoteIt(t *testing.T) {
	const refuse = ` LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'my secret'; END $$`
	for name, tc := range map[string]struct {
		database func(t *testing.T) *pgxpool.Pool
		refuse   []string
		problem  string
	}{
		"while it is brought up to date": {
			func(t *testing.T) *pgxpool.Pool {
				pool, err := db.Open(t.Context(), testutil.EmptyDB(t))
				require.NoError(t, err)
				t.Cleanup(pool.Close)
				return pool
			},
			[]string{
				`CREATE FUNCTION refuse() RETURNS event_trigger` + refuse,
				`CREATE EVENT TRIGGER refuse ON ddl_command_start EXECUTE FUNCTION refuse()`,
			},
			"cannot bring the database up to date",
		},
		"while the commands are recovered": {
			testutil.NewDB,
			[]string{
				`CREATE FUNCTION refuse() RETURNS trigger` + refuse,
				`CREATE TRIGGER refuse BEFORE UPDATE ON command EXECUTE FUNCTION refuse()`,
			},
			"cannot prepare the server",
		},
	} {
		t.Run(name, func(t *testing.T) {
			pool := tc.database(t)
			for _, statement := range tc.refuse {
				testutil.NewConsole(t, pool).Execute(statement)
			}
			var stderr bytes.Buffer
			assert.Equal(t, 1, runServer(t, serverEnv(pool.Config().ConnString(), testutil.StartRedis(t), "127.0.0.1:0"), &stderr))
			assertStartupFailure(t, stderr.String(), tc.problem, "error")
			assert.Contains(t, stderr.String(), "SQLSTATE P0001")
			assert.NotContains(t, stderr.String(), "secret")
		})
	}
}

// through returns the URL of the same database behind the network. While that is held,
// nothing comes back from the database, not even the end of a connection.
func through(t *testing.T, network *testutil.HeldNetwork, databaseURL string) string {
	t.Helper()
	database, err := url.Parse(databaseURL)
	require.NoError(t, err)
	address, listener := database.Host, network.Listen(listen(t))
	t.Cleanup(func() { _ = listener.Close() })
	pass := func(conn net.Conn) {
		if behind, err := net.Dial("tcp", address); assert.NoError(t, err) {
			go func() { _, _ = io.Copy(behind, conn); _ = behind.Close() }()
			_, _ = io.Copy(conn, behind)
		}
		network.RLock()
		defer network.RUnlock()
		_ = conn.Close()
	}
	go func() {
		for {
			conn, err := listener.Accept()
			if err != nil {
				return
			}
			go pass(conn)
		}
	}()
	database.Host = listener.Addr().String()
	return database.String()
}

func TestRun_ToldToStopWhileTheDatabaseHangsAtTheStart_SaysWhatHasNotEnded(t *testing.T) {
	testutil.RestoreLog(t)
	pool, network := testutil.NewDB(t), &testutil.HeldNetwork{}
	console := testutil.NewConsole(t, pool)
	console.Lock(`LOCK TABLE goose_db_version`)
	env := serverEnv(through(t, network, pool.Config().ConnString()), "redis://127.0.0.1:1/0", "127.0.0.1:0")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var log testutil.Log
	exited := make(chan int, 1)
	go func() {
		exited <- run(ctx, env, &log, limits{stop: 50 * time.Millisecond, last: 50 * time.Millisecond})
	}()
	console.WaitForBlocked(1)

	network.Lock()
	defer network.Unlock()
	cancel()
	assert.Equal(t, 1, testutil.Receive(t, "the end of the program", exited))
	assert.Contains(t, log.String(), "the connections to the database have not ended")
	assert.Contains(t, log.String(), "server stopped before it had started")
}

// busyServer is the whole program with a machine, a page, and a request that waits for the
// machine.
type busyServer struct {
	stop    context.CancelFunc
	exited  <-chan int
	log     *testutil.Log
	page    *testutil.WebClient
	machine *testutil.EdgeClient
	command string // that the machine has got for the request
	waiting <-chan *httptest.ResponseRecorder
}

func newBusyServer(t *testing.T, l limits) *busyServer {
	t.Helper()
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	log := &testutil.Log{}
	exited := make(chan int, 1)
	go func() { exited <- run(ctx, env, log, l) }()
	address := waitUntilListening(t, log)

	browser := testutil.NewBrowser(t, "http://localhost:8080", func() string { return "http://" + address + "/api" })
	browser.SignIn("initial-secret")
	id, credential := browser.Enroll("build-box")
	page := browser.Connect()
	machine := testutil.DialEdge(t, "http://"+address+"/api/edge/ws")
	machine.Hello(id, credential)
	assert.Equal(t, protocol.MachineStateOnline, testutil.Pushed[protocol.MachinePush](page).Machine.Status)
	waiting := browser.Sending("POST", "/machines/"+id+"/projects", `{"path":"/a"}`)
	return &busyServer{cancel, exited, log, page, machine, testutil.Expect[*protocol.Command](machine).CommandID, waiting}
}

func TestRun_StopsWhileARequestWaitsForAMachine(t *testing.T) {
	s := newBusyServer(t, defaults())
	begun := time.Now()
	s.stop()
	assert.Equal(t, websocket.StatusGoingAway, s.page.ExpectClosed())
	assert.Less(t, time.Since(begun), 4*time.Second, "the pages do not wait for the requests")
	assert.False(t, s.machine.Closed())
	testutil.RequireError(t, testutil.Receive(t, "the answer", s.waiting), http.StatusGatewayTimeout, protocol.ErrorCodeCommandResultUnknown)
	s.machine.ExpectClosed()
	assert.Equal(t, 0, testutil.Receive(t, "the end of the program", s.exited), s.log.String())
	assert.Contains(t, s.log.String(), `"msg":"server stopped"`)
	assert.NotContains(t, s.log.String(), "ERROR")
}

func TestRun_TheMachineAnswersWhileTheServerStops_EndsSoonAfter(t *testing.T) {
	s := newBusyServer(t, defaults())
	begun := time.Now()
	s.stop()
	s.page.ExpectClosed()
	result := json.RawMessage(`{"resolvedPath":"/a"}`)
	s.machine.Send(&protocol.CommandResult{Type: protocol.CommandResultTypeCommandResult, CommandID: s.command, OK: true, Result: &result})
	assert.Equal(t, "/a", testutil.Decode[protocol.Project](t, testutil.Receive(t, "the answer", s.waiting)).Path)
	assert.Equal(t, 0, testutil.Receive(t, "the end of the program", s.exited), s.log.String())
	assert.Less(t, time.Since(begun), 4*time.Second, "requests have 5 seconds, but do not need them")
	s.machine.ExpectClosed()
}

func TestRun_AStrangerNeverEndsARequest_StopsAllTheSame(t *testing.T) {
	testutil.RestoreLog(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	env := serverEnv(testutil.EmptyDB(t), testutil.StartRedis(t), "127.0.0.1:0")
	var log testutil.Log
	exited := make(chan int, 1)
	l := defaults()
	l.linger = 10 * time.Millisecond
	go func() { exited <- run(ctx, env, &log, l) }()
	address := waitUntilListening(t, &log)
	send(t, address, "POST /api/login HTTP/1.1\r\nHost: na.example\r\nOrigin: https://evil.example\r\nContent-Length: 1000\r\n\r\n{")
	require.NoError(t, testutil.Receive(t, "another answer", get(address))) // so the first one has come too
	cancel()
	assert.Equal(t, 0, testutil.Receive(t, "the end of the program", exited), log.String())
	assert.Contains(t, log.String(), "connections are closed")
	assert.NotContains(t, log.String(), "ERROR")
}

func TestRun_DoesNotStopInTime_SaysWhyAndEndsAllTheSame(t *testing.T) {
	s := newBusyServer(t, limits{stop: time.Second, linger: time.Second, last: 20 * time.Second})
	s.stop()
	assert.Equal(t, 1, testutil.Receive(t, "the end of the program", s.exited))
	assert.Contains(t, s.log.String(), "the requests have not ended")
	assert.NotContains(t, s.log.String(), "the connections to the database", "which have ended in the moment that is left for them")
	// It is cut off now. Whether the answer still gets out is a matter of luck.
	assert.Contains(t, []int{http.StatusGatewayTimeout, testutil.NoAnswer}, testutil.Receive(t, "the answer", s.waiting).Code)
	testutil.NothingRunning(t, "internal/commands.") // which only a test can wait for
}

// The old database is not a startup migration. Exercise the command as an
// executable without a Redis URL, initial password, downloads or HTTP settings.
func TestMigrateOnly(t *testing.T) {
	ctx := t.Context()
	raw := testutil.EmptyDB(t)
	admin, err := db.Open(ctx, raw)
	require.NoError(t, err)
	defer admin.Close()
	console := testutil.NewConsole(t, admin)
	id := console.Text("SELECT replace(gen_random_uuid()::text, '-', '')")
	source := "na_source_" + id
	stage := "na_upgrade_" + id
	console.Execute("CREATE DATABASE old_" + id)
	addr, err := url.Parse(raw)
	require.NoError(t, err)
	addr.Path = "/old_" + id
	pool, err := db.Open(ctx, addr.String())
	require.NoError(t, err)
	defer pool.Close()
	conn := stdlib.OpenDBFromPool(pool)
	defer func() { require.NoError(t, conn.Close()) }()
	p, err := goose.NewProvider(goose.DialectPostgres, conn, os.DirFS("../../internal/db/migrations"))
	require.NoError(t, err)
	_, err = p.UpTo(ctx, 2)
	require.NoError(t, err)
	old := testutil.NewConsole(t, pool)
	old.Execute(`INSERT INTO machine (id,name,credential_hash,created_at) VALUES ('m','build','',now());
		INSERT INTO command(id,machine_id,kind,params,status,created_at,deadline_at)
		VALUES ('c','m','check_dir','{}','sent',now(),now())`)
	var stderr testutil.Log
	require.Equal(t, 1, runServer(t, serverEnv(addr.String(), "invalid", "127.0.0.1:0"), &stderr))
	assert.Contains(t, stderr.String(), "upgrade.sh")
	assert.Equal(t, 2, old.Number("SELECT max(version_id) FROM goose_db_version"))
	assert.Zero(t, old.Number("SELECT count(*) FROM account"))
	pool.Close()

	console.Execute("ALTER DATABASE old_" + id + " RENAME TO " + source)
	defer console.Execute("DROP DATABASE " + source)
	console.Execute("CREATE DATABASE " + stage + " TEMPLATE " + source)
	defer console.Execute("DROP DATABASE " + stage)
	sourceOID := console.Text("SELECT oid::text FROM pg_database WHERE datname=$1", source)
	stageOID := console.Text("SELECT oid::text FROM pg_database WHERE datname=$1", stage)
	bin := t.TempDir() + "/nerveagents-server"
	require.NoError(t, exec.CommandContext(ctx, "go", "build", "-o", bin, ".").Run()) //nolint:gosec // fixed package and tool, output only in t.TempDir()
	migrate := func(name, src, candidate string, success bool) {
		t.Helper()
		addr.Path = "/" + name
		cmd := exec.CommandContext(ctx, bin, "migrate-only")
		cmd.Env = []string{"NA_DATABASE_URL=" + addr.String(), "NA_SOURCE_OID=" + src, "NA_CANDIDATE_OID=" + candidate}
		output, err := cmd.CombinedOutput()
		require.Equal(t, success, err == nil)
		assert.False(t, strings.Contains(string(output), raw) || strings.Contains(string(output), name))
		assert.Empty(t, listeningAddress(string(output)))
	}
	migrate(source, stageOID, sourceOID, false)
	migrate(stage, sourceOID, stageOID, false) // source can still accept connections
	addr.Path = "/" + source
	writer, err := db.Open(ctx, addr.String())
	require.NoError(t, err)
	defer writer.Close()
	console.Execute("ALTER DATABASE " + source + " ALLOW_CONNECTIONS false")
	// ALLOW_CONNECTIONS does not disconnect an existing writer.
	migrate(stage, sourceOID, stageOID, false)
	writer.Close()
	console.WaitFor("SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname=$1 AND backend_type='client backend')", source)
	migrate(stage, sourceOID, sourceOID, false)
	migrate(stage, stageOID, sourceOID, false)
	addr.Path = "/" + stage
	candidate, err := db.Open(ctx, addr.String())
	require.NoError(t, err)
	defer candidate.Close()
	c := testutil.NewConsole(t, candidate)
	require.Equal(t, 2, c.Number("SELECT max(version_id) FROM goose_db_version"))
	c.Execute("UPDATE schema_info SET value='other'")
	migrate(stage, sourceOID, stageOID, false)
	c.Execute("UPDATE schema_info SET value='nerveagents'")
	c.Execute("UPDATE goose_db_version SET is_applied=false WHERE version_id=1")
	migrate(stage, sourceOID, stageOID, false)
	c.Execute("UPDATE goose_db_version SET is_applied=true WHERE version_id=1")
	for range 2 {
		migrate(stage, sourceOID, stageOID, true)
		assert.Equal(t, 3, c.Number("SELECT max(version_id) FROM goose_db_version"))
		assert.Equal(t, 4, c.Number("SELECT count(*) FROM goose_db_version"))
		assert.Zero(t, c.Number("SELECT count(*) FROM account"))
		assert.Equal(t, "sent", c.Text("SELECT status FROM command WHERE id='c'"))
	}
	var reserved testutil.Log
	require.Equal(t, 1, runServer(t, serverEnv(addr.String(), "invalid", "127.0.0.1:0"), &reserved))
	assert.Contains(t, reserved.String(), "upgrade.sh", "a staged database cannot serve even after migration")
	c.Execute("INSERT INTO goose_db_version(version_id,is_applied) VALUES (4,true)")
	migrate(stage, sourceOID, stageOID, false)
	console.Execute("ALTER DATABASE " + source + " ALLOW_CONNECTIONS true")
	addr.Path = "/" + source
	unchanged, err := db.Open(ctx, addr.String())
	require.NoError(t, err)
	defer unchanged.Close()
	assert.Equal(t, 2, testutil.NewConsole(t, unchanged).Number("SELECT max(version_id) FROM goose_db_version"))
}
