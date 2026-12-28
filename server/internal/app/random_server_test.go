//go:build integration

package app

import (
	"context"
	"fmt"
	"net"
	"net/http/httptest"
	"runtime/pprof"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

// restless is the server of a round of TestRandom. It can be ended at any moment, also in
// the middle of a transaction, and starts again by itself, on the same database.
type restless struct {
	t      *testing.T
	name   string // of the round, for the log
	pool   *pgxpool.Pool
	round  *round
	limits limits       // but the grace of a stop is decided when it is stopped
	ahead  atomic.Int64 // how far its clock is ahead, in nanoseconds

	mu    sync.Mutex
	life  *life // or nil, while there is no server
	all   []*life
	traps []*trap

	endings chan ending
	kept    chan struct{} // closed when nobody starts it again
	closed  sync.Once
	dying   sync.WaitGroup // what is left of those that have crashed
}

// life is the time between a start of the server and its end.
type life struct {
	process
	server *restless
	number int
	plug   *plug // of all connections but those to the database
	db     *plug

	mu        sync.Mutex
	over      *ending // once it is ending
	overSince time.Time
	gone      time.Time          // when nothing of it was left
	broken    []time.Time        // when a connection to the database has broken
	back      time.Time          // until when there is no database, or was none
	prompted  map[*pgx.Conn]bool // the connections whose transaction has stored a prompt for the machine
}

// ending is one way in which the server ends.
type ending struct {
	life  *life
	crash bool
	grace time.Duration // of a stop
	last  bool          // nothing starts it again
}

func (e ending) String() string {
	if e.crash {
		return "crash"
	}
	return fmt.Sprint("stop within ", e.grace)
}

// trap does something to the server at a certain point of its work with the database: at
// a statement, or at the commit of a transaction that has stored a prompt for the machine.
type trap struct {
	ending
	breaks     bool          // instead of the ending, the connection to the database breaks
	outage     time.Duration // with it all the others do, and for so long there are no new ones
	prompt     bool          // at that commit
	named      string        // at a statement of this name; otherwise at any
	alone      bool          // only if that is not in a transaction
	statements int           // of these that are let through before
	answered   bool          // when the database has carried out the statement, and not before that
}

// isAt reports whether this is a statement that the trap is for.
func (t *trap) isAt(sql string, prompted, inTx bool) bool {
	switch {
	case t.prompt:
		return prompted && sql == "commit"
	case t.alone && inTx:
		return false
	default:
		return t.named == "" || strings.HasPrefix(sql, "-- name: "+t.named+" ")
	}
}

func newRestless(r *round) *restless {
	t := r.t
	s := &restless{t: t, name: fmt.Sprint(r.seed), round: r, pool: testutil.NewDB(t), endings: make(chan ending, 1), kept: make(chan struct{}), limits: defaults()}
	testutil.NewAccount(t, s.pool)
	s.limits.sweeps = 200 * time.Millisecond
	s.limits.pages.KeepaliveInterval = 20 * time.Millisecond // so that there is always something to be cut
	if aimOf(r.seed).what == databaseGone {
		s.limits.commit = shortCommit
	}
	if !s.start() {
		t.FailNow()
	}
	go s.keep()
	t.Cleanup(func() { s.close(ending{crash: true}) }) // if the round has failed
	return s
}

// url returns the address of a path below the API, or nothing if no server is running.
func (s *restless) url(path string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.life == nil {
		return ""
	}
	return s.life.http.URL + base + "/api" + path
}

func (s *restless) now() time.Time { return time.Now().Add(time.Duration(s.ahead.Load())) }

// end ends the server that is running, if it is not ending already. After a crash,
// nothing that it still does reaches anybody. A stop is only begun.
func (s *restless) end(e ending) (begun bool) {
	s.mu.Lock()
	e.life = s.life
	s.mu.Unlock()
	return e.life != nil && s.endLife(e)
}

func (s *restless) endLife(e ending) (begun bool) {
	l := e.life
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.over != nil {
		return false
	}
	l.over, l.overSince = &e, time.Now()
	if e.crash {
		l.plug.pull(nil)
		l.db.pull(nil)
	}
	s.round.note("server %d: %s", l.number, e)
	s.endings <- e // there is room, as each has one end
	return true
}

func (s *restless) set(t *trap) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.traps = append(s.traps, t)
}

func (s *restless) removeTraps() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.traps = nil
}

// close ends the server for good, unless it has done so before, and returns when nothing
// of it is left.
func (s *restless) close(e ending) {
	s.closed.Do(func() {
		e.last = true
		s.removeTraps()
		for !s.end(e) { // it is just ending, or starting
			select {
			case <-time.After(time.Millisecond):
				continue
			case <-s.kept: // it does not start
			}
			break
		}
		<-s.kept
		s.dying.Wait()
	})
}

// failing reports whether a server has been stopping at any moment since then, or has lost
// a connection to the database, or was without it.
func (s *restless) failing(since time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.ContainsFunc(s.all, func(l *life) bool {
		l.mu.Lock()
		defer l.mu.Unlock()
		stopping := l.over != nil && !l.over.crash && (l.gone.IsZero() || l.gone.After(since))
		return stopping || l.back.After(since) || slices.ContainsFunc(l.broken, since.Before)
	})
}

// keep starts the server again whenever it has ended.
func (s *restless) keep() {
	defer close(s.kept)
	for e := range s.endings {
		s.round.ended(e)
		s.clear(e)
		if e.last || !s.start() {
			return
		}
	}
}

func (s *restless) clear(e ending) {
	setLife := func(l *life) {
		s.mu.Lock()
		defer s.mu.Unlock()
		s.life = l
	}
	if e.crash {
		setLife(nil)
		s.dying.Go(func() { e.life.close(s.t) })
	} else {
		e.life.close(s.t) // which refuses requests meanwhile
		setLife(nil)
	}
	// Whatever a program has sent to PostgreSQL before it died is still carried out.
	// Without this wait it could happen after the start of the next one.
	gone := `SELECT NOT EXISTS (SELECT FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1)`
	assert.Eventually(s.t, func() (yes bool) {
		return s.pool.QueryRow(context.Background(), gone, e.life.name()).Scan(&yes) == nil && yes
	}, 20*time.Second, time.Millisecond, "the connections of the old server")
}

func (l *life) name() string { return fmt.Sprintf("%s.%d", l.server.name, l.number) }

func (l *life) close(t *testing.T) {
	pprof.Do(context.Background(), pprof.Labels("life", l.name()), func(ctx context.Context) {
		ctx, cancel := context.WithTimeout(ctx, 20*time.Second)
		defer cancel()
		if l.app != nil {
			l.app.limits.grace = l.over.grace
			if !assert.NoError(t, l.app.Close(ctx)) {
				l.http.CloseClientConnections()
			}
		}
		l.end(t)
	})
	l.mu.Lock()
	defer l.mu.Unlock()
	l.gone = time.Now()
}

// start returns false if the server does not start for a reason that the test does not know.
func (s *restless) start() bool {
	for {
		l := &life{server: s, plug: newPlug(), db: newPlug(), prompted: map[*pgx.Conn]bool{}}
		s.mu.Lock()
		s.all = append(s.all, l)
		l.number = len(s.all)
		s.mu.Unlock()
		var err error
		pprof.Do(context.Background(), pprof.Labels("life", l.name()), func(ctx context.Context) { err = l.start(ctx) })
		if err == nil {
			s.mu.Lock()
			s.life = l
			s.mu.Unlock()
			return true
		}
		// Something has happened to it while it was still starting: it was ended, or has lost
		// the database and ends by itself. Whoever watches over it starts it again.
		l.http = httptest.NewUnstartedServer(nil)
		if s.endLife(ending{life: l, crash: true}) && len(l.broken) == 0 {
			s.t.Errorf("the server does not start: %v", err)
			s.clear(<-s.endings)
			return false
		}
		s.clear(<-s.endings)
	}
}

func (l *life) start(ctx context.Context) error {
	c := l.server.pool.Config()
	dial := c.ConnConfig.DialFunc
	c.ConnConfig.DialFunc = func(ctx context.Context, network, addr string) (net.Conn, error) {
		return l.db.in(dial(ctx, network, addr))
	}
	c.ConnConfig.RuntimeParams["application_name"] = l.name()
	c.ConnConfig.Tracer = l
	var err error
	if l.pool, err = pgxpool.NewWithConfig(ctx, c); err != nil {
		return err
	}
	l.redis = testutil.SharedRedis(l.server.t, func(o *redis.Options) {
		o.Dialer = func(ctx context.Context, network, addr string) (net.Conn, error) {
			return l.plug.in((&net.Dialer{}).DialContext(ctx, network, addr))
		}
	})
	l.app, err = start(ctx, Deps{
		Config: config.Config{PublicURL: origin + base}, Pool: l.pool, Redis: l.redis, Version: "test", Now: l.server.now,
	}, l.server.limits)
	if err != nil {
		return err
	}
	// Nobody can reach it yet, so nothing can be on its way to a machine.
	forgotten := `SELECT count(*) FROM command WHERE finished_at IS NULL AND status <> 'unknown'`
	if n := l.server.number(forgotten); n > 0 {
		l.server.t.Errorf("server %d has started and says of %d commands that they wait or are sent, when no machine is connected", l.number, n)
	}
	l.http = httptest.NewUnstartedServer(l.app.Handler())
	l.http.Listener = pluggedListener{l.http.Listener, l.plug}
	l.http.Start()
	return nil
}

// TraceQueryStart is called by the driver before each statement.
func (l *life) TraceQueryStart(ctx context.Context, conn *pgx.Conn, data pgx.TraceQueryStartData) context.Context {
	if strings.HasPrefix(data.SQL, "-- name: CreateCommand ") && slices.Contains(data.Args, any(string(protocol.CommandKindPrompt))) {
		l.mu.Lock()
		l.prompted[conn] = true
		l.mu.Unlock()
	}
	l.statement(conn, data.SQL, false)
	return context.WithValue(ctx, statement{}, data.SQL)
}

// TraceQueryEnd is called when a statement has its answer.
func (l *life) TraceQueryEnd(ctx context.Context, conn *pgx.Conn, _ pgx.TraceQueryEndData) {
	l.statement(conn, ctx.Value(statement{}).(string), true)
}

type statement struct{} // of the context, for its text

func (l *life) statement(conn *pgx.Conn, sql string, answered bool) {
	inTx := conn.PgConn().TxStatus() != 'I'
	l.mu.Lock()
	prompted := l.prompted[conn]
	if sql == "commit" && answered || sql == "rollback" {
		delete(l.prompted, conn)
	}
	l.mu.Unlock()

	s := l.server
	s.mu.Lock()
	var hit *trap
	s.traps = slices.DeleteFunc(s.traps, func(t *trap) bool {
		switch {
		case hit != nil:
			return false
		case answered != (t.answered && !t.breaks): // an answer that is to be lost has to be so before it comes
		case !t.isAt(sql, prompted, inTx):
		case t.statements == 0:
			hit = t
		default:
			t.statements--
		}
		return hit == t
	})
	s.mu.Unlock()
	if hit == nil {
		return
	}
	if hit.breaks {
		l.mu.Lock()
		l.broken = append(l.broken, time.Now())
		l.mu.Unlock()
		s.round.note("server %d: a connection to the database breaks at: %s, carried out: %v, in a transaction: %v", l.number, firstLine(sql), hit.answered, inTx)
		line := conn.PgConn().Conn().(*plugged)
		if hit.answered {
			line.deaf.Store(true)
		} else {
			_ = line.Close()
		}
		if hit.outage > 0 {
			l.loseDatabase(hit.outage, line)
		}
		s.round.databaseBroke(*hit)
		return
	}
	e := hit.ending
	e.life = l
	if s.endLife(e) {
		s.round.note("  at: %s, answered: %v, in a transaction: %v", firstLine(sql), answered, inTx)
		s.round.trapped(*hit, inTx)
	}
}

// loseDatabase ends all connections to the database but one, on which something may still be
// on its way, and lets no new ones through for so long.
func (l *life) loseDatabase(outage time.Duration, spared *plugged) {
	l.server.round.note("server %d: there is no database for %v", l.number, outage)
	l.mu.Lock()
	defer l.mu.Unlock()
	l.back = time.Now().Add(time.Hour)
	l.db.pull(spared.Conn)
	time.AfterFunc(outage, func() {
		l.pool.Reset() // or it would only find out one after the other which connections are dead
		l.mu.Lock()
		defer l.mu.Unlock()
		l.back = time.Now()
		if l.over == nil || !l.over.crash {
			l.db.mend()
		}
	})
}

// wasWithoutDatabase reports whether loseDatabase has ever been called.
func (l *life) wasWithoutDatabase() bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	return !l.back.IsZero()
}

func firstLine(sql string) string {
	line, _, _ := strings.Cut(sql, "\n")
	return line
}

// plug is what connects a server with the rest of the world. When it is pulled, all
// connections end at once and there are no new ones. That is what the operating system
// does when a program is killed: what was sent still arrives, and nothing comes after it.
type plug struct {
	mu     sync.Mutex
	pulled bool
	conns  map[net.Conn]struct{}
}

func newPlug() *plug { return &plug{conns: map[net.Conn]struct{}{}} }

// pull spares one connection, or none if that is nil.
func (p *plug) pull(spared net.Conn) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pulled = true
	for conn := range p.conns {
		if conn != spared {
			_ = conn.Close()
			delete(p.conns, conn)
		}
	}
}

// mend lets new connections through again.
func (p *plug) mend() {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.pulled = false
}

func (p *plug) in(conn net.Conn, err error) (net.Conn, error) {
	if err != nil {
		return nil, err
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.pulled {
		_ = conn.Close()
		return nil, net.ErrClosed
	}
	p.conns[conn] = struct{}{}
	return &plugged{Conn: conn, plug: p}, nil
}

type plugged struct {
	net.Conn
	plug *plug
	deaf atomic.Bool // it breaks when the next answer comes, which is lost
}

func (c *plugged) Read(b []byte) (int, error) {
	n, err := c.Conn.Read(b)
	if err == nil && c.deaf.Load() {
		_ = c.Close()
		return 0, net.ErrClosed
	}
	return n, err
}

func (c *plugged) Close() error {
	c.plug.mu.Lock()
	defer c.plug.mu.Unlock()
	if _, open := c.plug.conns[c.Conn]; !open {
		return nil
	}
	delete(c.plug.conns, c.Conn)
	return c.Conn.Close()
}

type pluggedListener struct {
	net.Listener
	plug *plug
}

func (l pluggedListener) Accept() (net.Conn, error) {
	conn, err := l.Listener.Accept()
	if err != nil {
		return nil, err
	}
	if in, err := l.plug.in(conn, nil); err == nil {
		return in, nil
	}
	return conn, nil // which is closed
}

// The following look into the database, from outside of the server.

func (s *restless) number(query string, args ...any) (n int) {
	s.scan(&n, query, args...)
	return n
}

func (s *restless) text(query string, args ...any) (text string) {
	s.scan(&text, query, args...)
	return text
}

// has reports whether there is a row, and whether it says yes.
func (s *restless) has(query string, args ...any) (yes bool) {
	s.scan(&yes, `SELECT coalesce((`+query+`), false)`, args...)
	return yes
}

func (s *restless) scan(into any, query string, args ...any) {
	assert.NoError(s.t, s.pool.QueryRow(context.Background(), query, args...).Scan(into), query)
}

// timestamp is a time in the format of the protocol.
type timestamp struct{ *time.Time }

func (t *timestamp) Scan(v any) error {
	if at, ok := v.(time.Time); ok {
		t.Time = &at
	}
	return nil
}

func (t *timestamp) text() *string {
	if t.Time == nil {
		return nil
	}
	text := protocol.FormatTime(*t.Time)
	return &text
}
