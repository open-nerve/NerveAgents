//go:build integration

package enroll_test

import (
	"context"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/enroll"
	"github.com/open-nerve/nerveagents/server/internal/ids"
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func TestMain(m *testing.M) { os.Exit(testutil.Main(m)) }

const (
	publicURL = "https://na.example"
	timeout   = 20 * time.Second // ends a test that would otherwise hang
)

// site is a server with only the routes of enrolment.
type site struct {
	t        *testing.T
	pool     *pgxpool.Pool
	machines *machines.Service
	enroll   *enroll.Service
	recorder *testutil.Recorder
	handler  http.Handler
	log      *testutil.Log

	mu  sync.Mutex
	now time.Time
}

func newSite(t *testing.T, publicURL string) *site {
	t.Helper()
	s := &site{
		t: t, pool: testutil.NewDB(t), log: testutil.CaptureLog(t), recorder: testutil.NewRecorder(t),
		now: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC),
	}
	st := store.New(s.pool, s.recorder)
	s.machines = machines.New(st, func(string) bool { return false }, s.clock)
	s.enroll = enroll.New(st, publicURL, s.clock, s.machines)
	r := chi.NewRouter()
	s.enroll.Routes(r)
	s.enroll.EdgeRoutes(r)
	s.handler = r
	return s
}

func (s *site) clock() time.Time {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.now
}

func (s *site) wait(d time.Duration) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.now = s.now.Add(d)
}

// send makes a request and checks that the answer has the format of the
// protocol.
func (s *site) send(method, path, body string) *httptest.ResponseRecorder {
	s.t.Helper()
	res := httptest.NewRecorder()
	s.handler.ServeHTTP(res, httptest.NewRequest(method, path, strings.NewReader(body)))

	definition := "CreatedEnrollCode"
	switch {
	case res.Code >= 400:
		definition = "ErrorBody"
	case res.Code == http.StatusNoContent:
		assert.Empty(s.t, res.Body.String())
		return res
	case path == "/edge/enroll":
		definition = "EnrollResponse"
	case method == "GET":
		definition = "EnrollCodeList"
	}
	assert.NoError(s.t, protocol.Validate(definition, res.Body.Bytes()), "%s %s: %s", method, path, res.Body)
	return res
}

func (s *site) create() protocol.CreatedEnrollCode {
	s.t.Helper()
	res := s.send("POST", "/enroll-codes", "")
	require.Equal(s.t, http.StatusCreated, res.Code, res.Body.String())
	var created protocol.CreatedEnrollCode
	require.NoError(s.t, json.Unmarshal(res.Body.Bytes(), &created))
	return created
}

func (s *site) list() []protocol.EnrollCode {
	s.t.Helper()
	res := s.send("GET", "/enroll-codes", "")
	require.Equal(s.t, http.StatusOK, res.Code, res.Body.String())
	var list protocol.EnrollCodeList
	require.NoError(s.t, json.Unmarshal(res.Body.Bytes(), &list))
	return list.Items
}

func (s *site) revoke(id string) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.send("DELETE", "/enroll-codes/"+id, "")
}

func request(code string) protocol.EnrollRequest {
	return protocol.EnrollRequest{Code: code, Hostname: "build-box", Platform: "linux", Arch: "arm64"}
}

func (s *site) redeemAs(req protocol.EnrollRequest) *httptest.ResponseRecorder {
	s.t.Helper()
	body, err := json.Marshal(req)
	require.NoError(s.t, err)
	return s.send("POST", "/edge/enroll", string(body))
}

func (s *site) redeem(code string) *httptest.ResponseRecorder {
	s.t.Helper()
	return s.redeemAs(request(code))
}

// enrolled redeems the code, which has to work.
func (s *site) enrolled(req protocol.EnrollRequest) protocol.EnrollResponse {
	s.t.Helper()
	res := s.redeemAs(req)
	require.Equal(s.t, http.StatusCreated, res.Code, res.Body.String())
	var response protocol.EnrollResponse
	require.NoError(s.t, json.Unmarshal(res.Body.Bytes(), &response))
	return response
}

func (s *site) countMachines() (n int) {
	s.t.Helper()
	require.NoError(s.t, s.pool.QueryRow(s.t.Context(), `SELECT count(*) FROM machine`).Scan(&n))
	return n
}

func (s *site) execute(sql string) {
	s.t.Helper()
	_, err := s.pool.Exec(s.t.Context(), sql)
	require.NoError(s.t, err)
}

func requireError(t *testing.T, res *httptest.ResponseRecorder, status int, code protocol.ErrorCode) {
	t.Helper()
	require.Equal(t, status, res.Code, res.Body.String())
	var body protocol.ErrorBody
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	assert.Equal(t, code, body.Error.Code)
}

func TestCreate_GivesACodeThatIsValidForTenMinutes(t *testing.T) {
	s := newSite(t, publicURL)
	first, second := s.create(), s.create()
	assert.True(t, ids.Valid(first.ID), first.ID)
	assert.Len(t, first.Code, 43)
	assert.NotEqual(t, first.Code, second.Code)
	assert.Equal(t, protocol.Timestamp("2026-01-02T03:14:05.000Z"), first.ExpiresAt)
	assert.Empty(t, s.recorder.Events())
}

// The user pastes the command into a shell, so it is run by one here, with
// stand-ins for curl and for the shell that runs the script.
func TestCreate_InstallCommand_PassesTheRightArguments(t *testing.T) {
	for _, url := range []string{publicURL, "http://192.168.1.5:8080/nerve/a_b~c", "http://[::1]:8080"} {
		s := newSite(t, url)
		created := s.create()
		// Some codes begin with "-", which must not look like another option.
		dashed := "-" + strings.Repeat("a", 42)
		for _, tc := range []struct{ command, code string }{
			{created.InstallCommand, created.Code},
			{s.enroll.InstallCommand(dashed), dashed},
		} {
			runInstallCommand(t, url, tc.command, tc.code)
		}
	}
}

func runInstallCommand(t *testing.T, url, installCommand, code string) {
	t.Helper()
	bin, out := t.TempDir(), t.TempDir()
	fake := func(name, script string) {
		require.NoError(t, os.WriteFile(filepath.Join(bin, name), []byte("#!/bin/sh\n"+script), 0o700)) //nolint:gosec // it is run
	}
	fake("curl", `
 printf '%s\n' "$@" >"$OUT/curl"
 while [ "$#" -gt 0 ]; do
   if [ "$1" = "-o" ]; then
     if [ "$MODE" != empty ]; then echo the-script > "$2"; fi
     break
   fi
   shift
 done
 case "$MODE" in
   failed) echo 200; exit 18 ;;
   redirect) echo 302 ;;
   *) echo 200 ;;
 esac`)
	fake("sh", `printf '%s\n' "$@" >"$OUT/sh"; cat >"$OUT/stdin"`)
	ctx, cancel := context.WithTimeout(t.Context(), timeout)
	defer cancel()
	command := exec.CommandContext(ctx, "/bin/sh", "-c", installCommand) //nolint:gosec // that is what is tested
	tmp := t.TempDir()
	command.Env = []string{"PATH=" + bin + ":/usr/bin:/bin", "OUT=" + out, "TMPDIR=" + tmp}
	for _, mode := range []string{"failed", "redirect", "empty"} {
		bad := exec.CommandContext(ctx, "/bin/sh", "-c", installCommand) //nolint:gosec // exercise the generated command
		bad.Env = append(slices.Clone(command.Env), "MODE="+mode)
		require.Error(t, bad.Run())
		require.NoFileExists(t, filepath.Join(out, "sh"))
		entries, err := os.ReadDir(tmp)
		require.NoError(t, err)
		require.Empty(t, entries)
	}

	output, err := command.CombinedOutput()
	require.NoError(t, err, "%s", output)

	read := func(name string) []string {
		data, err := os.ReadFile(filepath.Join(out, name)) //nolint:gosec // our own directory
		require.NoError(t, err)
		return strings.Split(strings.TrimSuffix(string(data), "\n"), "\n")
	}
	args := read("curl")
	require.Len(t, args, 12)
	assert.Equal(t, []string{"-qfsS", "--proto", "=https", "--max-time", "60", "--max-filesize", "1048576", "-w", "%{http_code}", "-o"}, args[:10])
	assert.Equal(t, tmp, filepath.Dir(args[10]))
	assert.NoFileExists(t, args[10])
	assert.Equal(t, url+"/edge/install.sh", args[11])
	assert.Equal(t, []string{"-s", "--", "--server=" + url, "--code=" + code}, read("sh"))
	assert.Equal(t, []string{"the-script"}, read("stdin"))
}

func TestRedeem_MakesAMachineWithACredentialThatWorks(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	response := s.enrolled(request(created.Code))
	assert.Len(t, response.Credential, 43)
	assert.NotEqual(t, created.Code, response.Credential)

	machine, err := s.machines.Get(t.Context(), response.MachineID)
	require.NoError(t, err)
	assert.Equal(t, "build-box", machine.Name)
	assert.Equal(t, &protocol.MachineOS{Hostname: "build-box", Platform: "linux", Arch: "arm64"}, machine.OS)
	assert.Equal(t, []push.Event{{Message: protocol.MachinePush{Type: protocol.MachinePushTypeMachine, Machine: machine}}},
		s.recorder.Events())
	rejected, err := s.machines.Hello(t.Context(), &protocol.Hello{
		MachineID: response.MachineID, Credential: response.Credential,
		ProtocolVersion: protocol.Version, EdgeVersion: "1",
	})
	require.NoError(t, err)
	assert.Nil(t, rejected)

	assert.Equal(t, protocol.EnrollCodeStatusUsed, s.list()[0].Status)
}

func TestRedeem_SaysWhyACodeDoesNotWork(t *testing.T) {
	s := newSite(t, publicURL)
	used, revoked, expired, inTime := s.create(), s.create(), s.create(), s.create()
	s.enrolled(request(used.Code))
	require.Equal(t, http.StatusNoContent, s.revoke(revoked.ID).Code)

	for _, unknown := range []string{"x", used.Code + "x", strings.ToUpper(used.Code), expired.ID} {
		requireError(t, s.redeem(unknown), 409, protocol.ErrorCodeEnrollCodeInvalid)
	}
	requireError(t, s.redeem(used.Code), 409, protocol.ErrorCodeEnrollCodeUsed)
	requireError(t, s.redeem(revoked.Code), 409, protocol.ErrorCodeEnrollCodeRevoked)

	s.wait(10*time.Minute - time.Millisecond)
	s.enrolled(request(inTime.Code))
	s.wait(time.Millisecond)
	requireError(t, s.redeem(expired.Code), 409, protocol.ErrorCodeEnrollCodeExpired)
	requireError(t, s.redeem(used.Code), 409, protocol.ErrorCodeEnrollCodeUsed)
	requireError(t, s.redeem(revoked.Code), 409, protocol.ErrorCodeEnrollCodeRevoked)
	assert.Equal(t, 2, s.countMachines())
}

func TestRevoke(t *testing.T) {
	s := newSite(t, publicURL)
	used, unused, expired := s.create(), s.create(), s.create()
	s.enrolled(request(used.Code))
	require.Equal(t, http.StatusNoContent, s.revoke(unused.ID).Code)

	requireError(t, s.revoke(unused.ID), 409, protocol.ErrorCodeEnrollCodeRevoked)
	requireError(t, s.revoke(used.ID), 409, protocol.ErrorCodeEnrollCodeUsed)
	requireError(t, s.revoke(ids.New()), 409, protocol.ErrorCodeEnrollCodeInvalid)
	requireError(t, s.revoke("x"), 409, protocol.ErrorCodeEnrollCodeInvalid)
	s.wait(10 * time.Minute)
	requireError(t, s.revoke(expired.ID), 409, protocol.ErrorCodeEnrollCodeExpired)
	requireError(t, s.revoke(used.ID), 409, protocol.ErrorCodeEnrollCodeUsed)

	statuses := map[string]protocol.EnrollCodeStatus{}
	for _, code := range s.list() {
		statuses[code.ID] = code.Status
	}
	assert.Equal(t, map[string]protocol.EnrollCodeStatus{
		used.ID: protocol.EnrollCodeStatusUsed, unused.ID: protocol.EnrollCodeStatusRevoked,
		expired.ID: protocol.EnrollCodeStatusExpired,
	}, statuses)
}

// Whoever revokes a code may have lost it, so they must not be told that it is still good
// when it is not, nor the other way round.
func TestRevoke_TheDatabaseIsLostDuringTheCommit(t *testing.T) {
	s := newSite(t, publicURL)
	var line testutil.Line
	st := store.New(line.Pool(t, s.pool, 2), s.recorder)
	st.SetEndTimeout(100 * time.Millisecond)
	service := enroll.New(st, publicURL, s.clock, s.machines)

	line.BreakAtCommit(true, false)
	require.NoError(t, service.Revoke(t.Context(), s.create().ID), "the database has carried it out")
	line.BreakAtCommit(true, true)
	require.ErrorIs(t, service.Revoke(t.Context(), s.create().ID), store.ErrOutcomeUnknown)
	for _, code := range s.list() {
		assert.Equal(t, protocol.EnrollCodeStatusRevoked, code.Status)
	}
}

func TestChanges_TheDatabaseDoesNotAnswer_AreGivenUp(t *testing.T) {
	s := newSite(t, publicURL)
	code := s.create()
	var line testutil.Line
	service := enroll.New(store.New(line.Pool(t, s.pool, 2), s.recorder), publicURL, s.clock, s.machines)
	service.SetTimeout(50 * time.Millisecond)
	_, err := service.List(t.Context()) // has it connect, as attempts to do so have a limit of their own
	require.NoError(t, err)
	line.Hold()
	defer line.Release()
	begun := time.Now()
	for what, change := range map[string]func(context.Context) error{
		"create": func(ctx context.Context) error { _, err := service.Create(ctx); return err },
		"revoke": func(ctx context.Context) error { return service.Revoke(ctx, code.ID) },
		"redeem": func(ctx context.Context) error { _, err := service.Redeem(ctx, request(code.Code)); return err },
	} {
		done := make(chan error, 1)
		go func() { done <- change(t.Context()) }()
		assert.ErrorIs(t, testutil.Receive(t, what, done), context.DeadlineExceeded)
	}
	assert.Less(t, time.Since(begun), 4*time.Second, "that was the limit for connecting")
}

func TestList_TheCodesOfTheLastDay_NewestFirst(t *testing.T) {
	s := newSite(t, publicURL)
	assert.JSONEq(t, `{"items":[]}`, s.send("GET", "/enroll-codes", "").Body.String())

	old := s.create()
	s.wait(time.Hour)
	recent := s.create()
	assert.Equal(t, []protocol.EnrollCode{
		{ID: recent.ID, Status: protocol.EnrollCodeStatusUnused, CreatedAt: "2026-01-02T04:04:05.000Z", ExpiresAt: recent.ExpiresAt},
		{ID: old.ID, Status: protocol.EnrollCodeStatusExpired, CreatedAt: "2026-01-02T03:04:05.000Z", ExpiresAt: old.ExpiresAt},
	}, s.list())

	s.wait(23 * time.Hour) // the old one was made a day ago
	listed := func() (found []string) {
		for _, code := range s.list() {
			found = append(found, code.ID)
		}
		return found
	}
	stored := func() (found []string) {
		rows, err := s.pool.Query(t.Context(), `SELECT id FROM enroll_code ORDER BY id`)
		require.NoError(t, err)
		found, err = pgx.CollectRows(rows, pgx.RowTo[string])
		require.NoError(t, err)
		return found
	}
	assert.Equal(t, []string{recent.ID}, listed())
	assert.Len(t, stored(), 2)
	newest := s.create()
	assert.Equal(t, []string{newest.ID, recent.ID}, listed())
	assert.ElementsMatch(t, []string{recent.ID, newest.ID}, stored())
}

// lockCodes keeps whoever wants to change a code waiting until tx ends. Its
// connection is not from the pool, which the requests may use up.
func (s *site) lockCodes() (*pgx.Conn, pgx.Tx) {
	s.t.Helper()
	conn, err := pgx.Connect(s.t.Context(), s.pool.Config().ConnString())
	require.NoError(s.t, err)
	tx, err := conn.Begin(s.t.Context())
	require.NoError(s.t, err)
	_, err = tx.Exec(s.t.Context(), `SELECT FROM enroll_code FOR UPDATE`)
	require.NoError(s.t, err)
	return conn, tx
}

// waitForBlocked returns once at least n statements wait for a lock.
func waitForBlocked(t *testing.T, tx pgx.Tx, n int) {
	t.Helper()
	require.Eventually(t, func() (enough bool) {
		// Within a transaction the statistics stand still unless cleared.
		_, err := tx.Exec(t.Context(), `SELECT pg_stat_clear_snapshot()`)
		require.NoError(t, err)
		require.NoError(t, tx.QueryRow(t.Context(), `SELECT count(*) >= $1 FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`, n).Scan(&enough))
		return enough
	}, timeout, time.Millisecond)
}

// The code is held by a lock until several requests have got as far as they can,
// so that they really meet.
func TestRedeem_ManyAtTheSameTime_OnlyOneSucceeds(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	watcher, tx := s.lockCodes()
	defer func() { _ = watcher.Close(context.Background()) }()

	const requests = 20
	answers := make(chan *httptest.ResponseRecorder, requests)
	for range requests {
		go func() { answers <- s.redeem(created.Code) }()
	}
	waitForBlocked(t, tx, 2)
	require.NoError(t, tx.Commit(t.Context()))

	succeeded := 0
	for range requests {
		res := <-answers
		if res.Code == http.StatusCreated {
			succeeded++
			continue
		}
		requireError(t, res, 409, protocol.ErrorCodeEnrollCodeUsed)
	}
	assert.Equal(t, 1, succeeded)
	assert.Equal(t, 1, s.countMachines())
	assert.Len(t, s.recorder.Events(), 1)
}

func TestRedeem_MachineCannotBeStored_LeavesTheCodeUnused(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	// The error of the database quotes what it was given.
	s.execute(`ALTER TABLE machine ADD CONSTRAINT refuses CHECK (name = '')`)
	requireError(t, s.redeem(created.Code), 500, protocol.ErrorCodeInternal)
	assert.Equal(t, protocol.EnrollCodeStatusUnused, s.list()[0].Status)
	assert.Empty(t, s.recorder.Events())
	assert.NotContains(t, s.log.String(), created.Code)
	assert.NotContains(t, s.log.String(), "build-box")

	s.execute(`ALTER TABLE machine DROP CONSTRAINT refuses`)
	s.enrolled(request(created.Code))
}

// A program that is told that its code is wrong gives it up.
func TestRedeem_DatabaseFails_IsNotAWrongCode(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	s.execute(`ALTER TABLE enroll_code RENAME TO gone`)
	requireError(t, s.redeem(created.Code), 500, protocol.ErrorCodeInternal)
	requireError(t, s.revoke(created.ID), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("GET", "/enroll-codes", ""), 500, protocol.ErrorCodeInternal)
	requireError(t, s.send("POST", "/enroll-codes", ""), 500, protocol.ErrorCodeInternal)
	assert.NotContains(t, s.log.String(), created.Code)
}

func TestSecrets_AreNeitherStoredNorLoggedNorPushed(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	response := s.enrolled(request(created.Code))
	requireError(t, s.redeem(created.Code), 409, protocol.ErrorCodeEnrollCodeUsed)
	wrong := strings.Repeat("W", 43)
	requireError(t, s.redeem(wrong), 409, protocol.ErrorCodeEnrollCodeInvalid)

	var stored []string
	for _, table := range []string{"enroll_code", "machine"} {
		rows, err := s.pool.Query(t.Context(), `SELECT t::text FROM `+table+` t`)
		require.NoError(t, err)
		texts, err := pgx.CollectRows(rows, pgx.RowTo[string])
		require.NoError(t, err)
		require.NotEmpty(t, texts)
		stored = slices.Concat(stored, texts)
	}
	events, err := json.Marshal(s.recorder.Events())
	require.NoError(t, err)
	everything := strings.Join(stored, "\n") + s.log.String() + string(events)
	for _, secret := range []string{created.Code, response.Credential, wrong} {
		assert.NotContains(t, everything, secret)
		assert.NotContains(t, everything, hex.EncodeToString([]byte(secret)), "as bytes")
	}
}

func TestLog_SaysWhatBecomesOfTheCodes(t *testing.T) {
	s := newSite(t, publicURL)
	used, revoked := s.create(), s.create()
	machine := s.enrolled(request(used.Code)).MachineID
	require.Equal(t, http.StatusNoContent, s.revoke(revoked.ID).Code)
	requireError(t, s.revoke(revoked.ID), 409, protocol.ErrorCodeEnrollCodeRevoked)

	type line = map[string]any
	for what, lines := range map[string][]line{
		"an enrolment code has been made":    {{"enroll_code": used.ID}, {"enroll_code": revoked.ID}},
		"an enrolment code has been used":    {{"enroll_code": used.ID, "machine": machine}},
		"an enrolment code has been revoked": {{"enroll_code": revoked.ID}},
		"a machine has been added":           {{"machine": machine}},
	} {
		for _, line := range lines {
			line["level"], line["msg"] = "INFO", what
		}
		assert.Equal(t, lines, s.log.Lines(t, what))
	}
}

// Anybody can try codes, as often as they like.
func TestLog_RefusedCodes_AreLimitedAndCounted(t *testing.T) {
	s := newSite(t, publicURL)
	const message = "a machine could not enrol"
	begun, refused := time.Now(), 0
	for ; len(s.log.Lines(t, message)) < 3; refused++ {
		require.Less(t, time.Since(begun), 20*time.Second, "no third line")
		requireError(t, s.redeem("x"), 409, protocol.ErrorCodeEnrollCodeInvalid)
	}
	assert.GreaterOrEqual(t, time.Since(begun), 2*time.Second, "one line a second")
	counted := 0
	for _, line := range s.log.Lines(t, message) {
		counted += 1 + int(line["not_logged"].(float64))
		delete(line, "not_logged")
		assert.Equal(t, map[string]any{"level": "INFO", "msg": message, "error": "enroll_code_invalid"}, line)
	}
	assert.Equal(t, refused, counted, "none is missing")
}

// What the machine says about itself is cut, not refused.
func TestRedeem_ChecksTheRequestAndCutsWhatTheMachineSays(t *testing.T) {
	s := newSite(t, publicURL)
	created := s.create()
	for _, spoil := range []func(*protocol.EnrollRequest){
		func(r *protocol.EnrollRequest) { r.Platform = "" },
		func(r *protocol.EnrollRequest) { r.Hostname = "" },
	} {
		req := request(created.Code)
		spoil(&req)
		requireError(t, s.redeemAs(req), 400, protocol.ErrorCodeInvalidRequest)
	}
	requireError(t, s.send("POST", "/edge/enroll", `{"code":"`+created.Code+`"}`), 400, protocol.ErrorCodeInvalidRequest)
	assert.Zero(t, s.countMachines())

	req := request(created.Code)
	req.Platform, req.Arch = strings.Repeat("机", 201), "\n"
	req.Hostname = "box\n" + strings.Repeat("a", 300)
	machine, err := s.machines.Get(t.Context(), s.enrolled(req).MachineID)
	require.NoError(t, err)
	assert.Equal(t, "box"+strings.Repeat("a", 197), machine.Name)
	assert.Equal(t, &protocol.MachineOS{
		Hostname: machine.Name, Platform: strings.Repeat("机", 200), Arch: "unknown",
	}, machine.OS)
}

// Anybody can send one.
func TestRedeem_LargeRequest_IsRefusedUnread(t *testing.T) {
	s := newSite(t, publicURL)
	code := s.create().Code
	body := func(size int) string {
		before := `{"code":"` + code + `","platform":"linux","arch":"x64","hostname":"`
		return before + strings.Repeat("h", size-len(before)-2) + `"}`
	}
	requireError(t, s.send("POST", "/edge/enroll", body(16<<10+1)), 413, protocol.ErrorCodeInvalidRequest)
	assert.Equal(t, http.StatusCreated, s.send("POST", "/edge/enroll", body(16<<10)).Code)
}

// Both change the same code at the same time: the one that the database serves
// first wins, and the other learns why it did not.
func TestRedeem_AndRevoke_ExactlyOneWins(t *testing.T) {
	for name, redeemFirst := range map[string]bool{"redeeming first": true, "revoking first": false} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t, publicURL)
			created := s.create()
			watcher, tx := s.lockCodes()
			defer func() { _ = watcher.Close(context.Background()) }()

			redeemed, revoked := make(chan *httptest.ResponseRecorder, 1), make(chan *httptest.ResponseRecorder, 1)
			redeem := func() { redeemed <- s.redeem(created.Code) }
			revoke := func() { revoked <- s.revoke(created.ID) }
			first, second := redeem, revoke
			if !redeemFirst {
				first, second = revoke, redeem
			}
			go first()
			waitForBlocked(t, tx, 1)
			go second()
			waitForBlocked(t, tx, 2)
			require.NoError(t, tx.Commit(t.Context()))

			redemption, revocation := <-redeemed, <-revoked
			if redemption.Code == http.StatusCreated {
				requireError(t, revocation, 409, protocol.ErrorCodeEnrollCodeUsed)
				assert.Equal(t, 1, s.countMachines())
				assert.Equal(t, protocol.EnrollCodeStatusUsed, s.list()[0].Status)
			} else {
				require.Equal(t, http.StatusNoContent, revocation.Code, revocation.Body.String())
				requireError(t, redemption, 409, protocol.ErrorCodeEnrollCodeRevoked)
				assert.Zero(t, s.countMachines())
				assert.Equal(t, protocol.EnrollCodeStatusRevoked, s.list()[0].Status)
			}
		})
	}
}
