//go:build integration

package projects_test

import (
	"context"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

const newSession = `{"agent":"codex","options":{}}`

// session adds one to the project, with a turn in progress.
func (s *site) session(projectID string) string {
	s.t.Helper()
	id := decode[protocol.Session](s.t, s.send("POST", "/projects/"+projectID+"/sessions", newSession)).ID
	require.Equal(s.t, http.StatusAccepted, s.send("POST", "/sessions/"+id+"/prompt", `{"text":"a secret question"}`).Code)
	s.machine.working.Wait()
	return id
}

// removedSessions returns the sessions that the pages were told are gone.
func (s *site) removedSessions() (list []string) {
	for _, event := range s.recorder.Events() {
		if m, ok := event.Message.(protocol.SessionRemovedPush); ok {
			list = append(list, m.SessionID)
		}
	}
	return list
}

// holdData keeps the data of all sessions from being deleted until release.
func (s *site) holdData() (release func()) {
	s.t.Helper()
	return s.lock(`SELECT FROM record FOR UPDATE`)
}

// assertOnlyLeft checks that these projects are all that is left.
func (s *site) assertOnlyLeft(projects ...protocol.Project) {
	s.t.Helper()
	assert.ElementsMatch(s.t, projects, s.list())
	assert.Zero(s.t, s.number(`SELECT count(*) FROM session s WHERE NOT EXISTS (SELECT FROM project p WHERE p.id = s.project_id)`))
	assert.Equal(s.t, s.number(`SELECT count(*) FROM session`), s.number(`SELECT count(DISTINCT session_id) FROM record`))
}

func TestRemove_GoesWithItsSessions(t *testing.T) {
	s := newSite(t)
	project, other := s.project("/a"), s.project("/b")
	want := []string{s.session(project.ID), s.session(project.ID)}
	empty := decode[protocol.Session](t, s.send("POST", "/projects/"+project.ID+"/sessions", newSession)).ID
	kept := s.session(other.ID)

	require.Equal(t, http.StatusNoContent, s.send("DELETE", "/projects/"+project.ID, "").Code)
	assert.Equal(t, append(slices.Clone(want), empty), s.removedSessions())
	assert.Len(t, s.machine.params(protocol.CommandKindCloseSession), 2, "the machine does not know the empty one")
	s.assertOnlyLeft(other)
	found, err := s.sessions.SessionsOf(t.Context(), other.ID)
	require.NoError(t, err)
	assert.Equal(t, []string{kept}, found)

	requireError(t, s.send("DELETE", "/projects/"+project.ID, ""), 404, protocol.ErrorCodeProjectNotFound)
	requireError(t, s.send("POST", "/projects/"+project.ID+"/sessions", newSession), 404, protocol.ErrorCodeProjectNotFound)
	assert.Equal(t, http.StatusCreated, s.add("/a").Code, "the directory is free again")
}

// The session is stored, but not committed, when the project is looked at.
func TestRemove_WhileASessionIsCreated_ThatOneGoesToo(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.execute(`CREATE FUNCTION held() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_advisory_xact_lock(1); RETURN NEW; END $$`)
	s.execute(`CREATE TRIGGER held BEFORE INSERT ON session FOR EACH ROW EXECUTE FUNCTION held()`)
	release := s.lock(`SELECT pg_advisory_xact_lock(1)`)
	created := s.sending("POST", "/projects/"+project.ID+"/sessions", newSession)
	s.waitFor(blocked, 1)
	removed := s.sending("DELETE", "/projects/"+project.ID, "")
	s.waitFor(blocked, 2)
	release()

	session := decode[protocol.Session](t, testutil.Receive(t, "the session", created))
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	assert.Equal(t, []string{session.ID}, s.removedSessions())
	s.assertOnlyLeft()
}

func TestRemove_Meanwhile_TheProjectGetsNoNewSessions(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.session(project.ID)
	release := s.holdData()
	removed := s.sending("DELETE", "/projects/"+project.ID, "")
	s.waitFor(blocked, 1)
	requireError(t, s.send("POST", "/projects/"+project.ID+"/sessions", newSession), 404, protocol.ErrorCodeProjectNotFound)
	testutil.MustWait(t, removed)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	s.assertOnlyLeft()
}

// What is left of a removed session has nothing to say any more.
func TestRemove_SessionWhoseDataIsStillThere_GoesWithTheProject(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.session(project.ID)
	s.execute(`UPDATE session SET removed_at = now()`)
	release := s.holdData()
	swept := make(chan struct{})
	go func() {
		defer close(swept)
		s.sessions.Sweep(context.Background())
	}()
	s.waitFor(blocked, 1)
	removed := s.sending("DELETE", "/projects/"+project.ID, "")
	s.waitFor(blocked, 2)
	release()
	testutil.Receive(t, "the sweep", swept)
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	assert.Empty(t, s.removedSessions())
	s.assertOnlyLeft()
	assert.NotContains(t, s.log.String(), "ERROR")
}

func TestRemove_Fails_TheProjectStaysAndCanBeRemovedAgain(t *testing.T) {
	for name, tt := range map[string]struct{ breaking, repair string }{
		"the database refuses it": {
			`CREATE TRIGGER broken BEFORE DELETE ON project FOR EACH ROW EXECUTE FUNCTION broken()`, `DROP TRIGGER broken ON project`,
		},
		"a session cannot be marked": {
			`CREATE TRIGGER broken BEFORE UPDATE ON session FOR EACH ROW EXECUTE FUNCTION broken()`, `DROP TRIGGER broken ON session`,
		},
	} {
		t.Run(name, func(t *testing.T) {
			s := newSite(t)
			project := s.project("/a")
			s.session(project.ID)
			s.execute(`CREATE FUNCTION broken() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'a secret reason'; END $$`)
			s.execute(tt.breaking)
			requireError(t, s.send("DELETE", "/projects/"+project.ID, ""), 500, protocol.ErrorCodeInternal)
			assert.Equal(t, []protocol.Project{project}, s.list())

			s.execute(tt.repair)
			s.session(project.ID) // it is open again
			assert.Equal(t, http.StatusNoContent, s.send("DELETE", "/projects/"+project.ID, "").Code)
			s.assertOnlyLeft()
		})
	}
}

func TestRemove_TakesTooLong_IsGivenUp(t *testing.T) {
	pool := testutil.NewDB(t)
	s := newSiteOn(t, pool, pool, commands.Options{}, sessions.Options{DeleteTimeout: 100 * time.Millisecond})
	s.projects.SetDeleteTimeout(100 * time.Millisecond)
	project := s.project("/a")
	s.session(project.ID)
	release := s.holdData()
	requireError(t, s.send("DELETE", "/projects/"+project.ID, ""), 500, protocol.ErrorCodeInternal)
	assert.Equal(t, []protocol.Project{project}, s.list())
	release()
	s.projects.SetDeleteTimeout(timeout)
	assert.Equal(t, http.StatusNoContent, s.send("DELETE", "/projects/"+project.ID, "").Code)
	s.assertOnlyLeft()
}

func TestRename_ProjectIsHeld_IsGivenUp(t *testing.T) {
	s := newSite(t)
	s.projects.SetTimeout(100 * time.Millisecond)
	project := s.project("/a")
	release := s.lock(`SELECT FROM project FOR UPDATE`)
	requireError(t, s.send("PATCH", "/projects/"+project.ID, `{"name":"n"}`), 500, protocol.ErrorCodeInternal)
	release()
}

// A proxy gives up on a long request, and the user clicks again.
func TestRemove_AgainWhileItRuns_SharesTheRun(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.session(project.ID)
	release := s.holdData()
	ctx, cancel := context.WithCancel(t.Context())
	first := s.sending("DELETE", "/projects/"+project.ID, "", until(ctx))
	s.waitFor(blocked, 1)
	cancel() // the run goes on all the same
	second := s.sending("DELETE", "/projects/"+project.ID, "")
	require.Eventually(t, func() bool { return s.projects.Followers(project.ID) == 1 }, timeout, time.Millisecond)
	testutil.MustWait(t, second)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the first", first).Code)
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the second", second).Code)
	assert.Len(t, s.removedSessions(), 1)
	s.assertOnlyLeft()
}

// The deletion of the machine takes the projects too. Neither may wait for something
// that the other has.
func TestRemove_MachineIsDeletedMeanwhile_BothEnd(t *testing.T) {
	s := newSite(t)
	project := s.project("/a")
	s.session(project.ID)
	s.execute(`UPDATE session SET removed_at = now()`)
	release := s.holdData()
	removed := s.sending("DELETE", "/projects/"+project.ID, "")
	s.waitFor(blocked, 1)
	deleted := make(chan error, 1)
	go func() {
		_, err := s.pool.Exec(context.Background(), `DELETE FROM machine`)
		deleted <- err
	}()
	s.waitFor(blocked, 2)
	release()
	assert.Equal(t, http.StatusNoContent, testutil.Receive(t, "the removal", removed).Code)
	assert.NoError(t, testutil.Receive(t, "the deletion", deleted))
}

// Whoever holds a connection must not wait for another one.
func TestProjects_OneConnectionToTheDatabase_IsEnough(t *testing.T) {
	pool := testutil.NewDB(t)
	config := pool.Config()
	config.MaxConns = 1
	single, err := pgxpool.NewWithConfig(t.Context(), config)
	require.NoError(t, err)
	t.Cleanup(single.Close)
	s := newSiteOn(t, pool, single, commands.Options{}, sessions.Options{})
	project := s.project("/a")
	s.session(project.ID)
	assert.Equal(t, http.StatusOK, s.send("PATCH", "/projects/"+project.ID, `{"name":"n"}`).Code)
	assert.Equal(t, http.StatusNoContent, s.send("DELETE", "/projects/"+project.ID, "").Code)
	s.assertOnlyLeft()
}
