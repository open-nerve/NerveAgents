// Package app puts the parts of the server together.
package app

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/redis/go-redis/v9"

	"github.com/open-nerve/nerveagents/server/internal/auth"
	"github.com/open-nerve/nerveagents/server/internal/commands"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/edgegw"
	"github.com/open-nerve/nerveagents/server/internal/enroll"
	"github.com/open-nerve/nerveagents/server/internal/httpapi"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/idempotency"
	"github.com/open-nerve/nerveagents/server/internal/live"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/projects"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/stopping"
	"github.com/open-nerve/nerveagents/server/internal/store"
	"github.com/open-nerve/nerveagents/server/internal/webws"
)

// Deps is what the server is made from. Whoever opened the connections closes
// them, after Close.
type Deps struct {
	Config    config.Config
	Pool      *pgxpool.Pool // of a database with the latest schema
	Redis     *redis.Client // with ContextTimeoutEnabled; it need not be there
	Version   string
	Downloads func(chi.Router) // public edge downloads, if supplied
	Website   http.HandlerFunc // web build, if supplied
	Now       func() time.Time
}

// limits are the times that nobody but a test changes.
type limits struct {
	sweeps    time.Duration // between two sweeps
	connected time.Duration // for a machine that has just connected to be put in order, less than edgegw.Options.PongTimeout
	callback  time.Duration // for those callbacks of the gateway that have no limit of their own
	reads     time.Duration // for the GET requests of the pages, see limitReads
	grace     time.Duration // for what is going on when the server stops, before it is cut off
	answer    time.Duration // after that, for a client to take its answer
	commit    time.Duration // for a commit, and then once more for finding out what has become of it

	machines edgegw.Options
	pages    webws.Options
}

func defaults() limits {
	return limits{
		sweeps: time.Hour, connected: 25 * time.Second, callback: 10 * time.Second, reads: 10 * time.Second,
		grace: 5 * time.Second, answer: 5 * time.Second, commit: 10 * time.Second,
	}
}

// App is the server without the process around it.
type App struct {
	limits  limits
	handler http.Handler
	auth    *auth.Service

	details *sessions.Details
	gateway *edgegw.Gateway
	pages   *webws.Hub
	live    *live.Relay

	endSweeps context.CancelFunc
	swept     chan struct{} // closed when there are no more sweeps

	requests *requests
	stopped  context.Context // the signal of package stopping, which stop gives
	stop     context.CancelFunc
}

// New returns the server, ready to answer requests. With a new database, it
// first creates the account; an initial password that is too weak is reported as
// an *apierr.Error with the code password_too_weak. Without an error, Close has to
// be called in the end.
func New(ctx context.Context, d Deps) (*App, error) { return start(ctx, d, defaults()) }

func start(ctx context.Context, d Deps, l limits) (*App, error) {
	a := &App{limits: l, swept: make(chan struct{}), requests: newRequests()}
	a.stopped, a.stop = context.WithCancel(context.Background())

	// Two circles: the gateway calls the packages that send through it, and the hub asks
	// those that publish through it. Nobody calls either before there are requests.
	machinery := &edge{stop: a.stopped, limits: l}
	l.machines.ServerVersion = d.Version
	a.gateway = edgegw.New(machinery, l.machines)
	var conversations *sessions.Service
	a.pages = webws.New(webws.Deps{
		LoginValid: func(ctx context.Context, webSessionID string) (bool, error) {
			ctx, done := stopping.With(ctx, a.stopped)
			defer done()
			return a.auth.SessionValid(ctx, webSessionID)
		},
		Session: func(ctx context.Context, sessionID string, answer func(push.Subscription)) error {
			ctx, done := stopping.With(ctx, a.stopped)
			defer done()
			return conversations.Subscribe(ctx, sessionID, answer)
		},
		Watch: a.watch,
	}, l.pages)

	st := store.New(d.Pool, a.pages)
	st.SetEndTimeout(l.commit)
	// Whoever connects again starts from what the database says: the machines are asked about
	// their commands, and the pages fetch everything.
	st.OnOutcomeUnknown(func() {
		slog.Warn("all connections are ended, as nobody knows what is stored")
		a.gateway.DisconnectAll()
		a.pages.DisconnectAll()
	})
	a.auth = auth.New(st, d.Config.PublicURL, d.Version, d.Now)

	workers := machines.New(st, a.gateway.Online, d.Now)
	workers.UseReaders(a.gateway)
	enrolment := enroll.New(st, d.Config.PublicURL, d.Now, workers)
	cmds := commands.New(st, a.gateway, d.Now, commands.Options{})
	workers.OnRemoved(func(machineID string) {
		a.gateway.Disconnect(machineID)
		cmds.MachineRemoved(machineID)
	})
	conversations = sessions.New(st, cmds, d.Now, sessions.Options{})
	a.details = conversations.EnableDetails(a.gateway, a.auth.SessionValid)
	a.auth.OnRevoked(a.details.Revoke)
	a.auth.OnRevoked(a.pages.CloseWebSessions)
	directories := projects.New(st, cmds, conversations, d.Now)
	repeated := idempotency.New(st, d.Now)

	if err := a.auth.EnsureInitialAccount(ctx, d.Config.InitialPassword); err != nil {
		return nil, err
	}
	// Before a machine can say what has become of its commands, and before there are new
	// ones.
	if err := cmds.Recover(ctx); err != nil {
		return nil, err
	}

	// From here on nothing fails, and Close ends what begins.
	a.live = live.New(d.Redis, a.pages.PublishLive)
	machinery.gateway, machinery.pages, machinery.live = a.gateway, a.pages, a.live
	machinery.machines, machinery.commands, machinery.sessions = workers, cmds, conversations
	var sweeping context.Context
	sweeping, a.endSweeps = context.WithCancel(context.Background())
	go func() {
		defer close(a.swept)
		every(sweeping, l.sweeps, conversations.Sweep, repeated.Sweep)
	}()
	a.handler = newRouter(routing{
		base:      config.BasePath(d.Config.PublicURL),
		downloads: d.Downloads,
		website:   d.Website,
		around:    a.track,
		reads:     l.reads,
		health: httpapi.Health(d.Version,
			map[string]httpapi.Check{"database": d.Pool.Ping},
			map[string]httpapi.Check{"redis": func(ctx context.Context) error {
				if err := d.Redis.Ping(ctx).Err(); err != nil {
					// A Redis error can quote the command or part of a previous reply.
					return errors.New(logsafe.Redis(err))
				}
				return nil
			}}),
		account: a.auth,
		pages:   untracked(a.pages),
		webRoutes: func(r chi.Router) {
			enrolment.Routes(r)
			workers.Routes(r)
			directories.Routes(r, repeated.Wrap)
			conversations.Routes(r, repeated.Wrap)
		},
		edgeRoutes: func(r chi.Router) {
			enrolment.EdgeRoutes(r)
			r.Method(http.MethodGet, "/edge/ws", untracked(a.gateway))
		},
	})
	return a, nil
}

// Handler answers all requests to the server.
func (a *App) Handler() http.Handler { return a.handler }

// watch tells a machine whether a page watches the session. A machine that is not
// connected learns it when it is, see edge.Connected.
func (a *App) watch(machineID, sessionID string, on bool) {
	err := a.gateway.Send(machineID, &protocol.Watch{Type: protocol.WatchTypeWatch, SessionID: sessionID, On: on})
	if err != nil && !errors.Is(err, edgegw.ErrOffline) {
		slog.Error("cannot tell a machine whether a session is watched", "machine", machineID, "error", logsafe.Error(err))
	}
}

// every does the work now and then again after each interval, until ctx ends.
func every(ctx context.Context, interval time.Duration, work ...func(context.Context)) {
	next := time.NewTicker(interval)
	defer next.Stop()
	for {
		for _, do := range work {
			do(ctx)
		}
		select {
		case <-next.C:
		case <-ctx.Done():
			return
		}
	}
}

// routing is what the paths of the server lead to.
type routing struct {
	base      string // the path of the public URL; everything is below it
	downloads func(chi.Router)
	website   http.HandlerFunc
	around    func(http.Handler) http.Handler
	reads     time.Duration // see limitReads
	health    http.HandlerFunc
	account   *auth.Service
	pages     http.Handler // the web sockets of the pages
	// Whatever webRoutes adds needs a login and, except for GET and HEAD, our own
	// origin.
	webRoutes func(chi.Router)
	// What edgeRoutes adds is open: edge programs have credentials of their own.
	// All of it has to be below /edge/.
	edgeRoutes func(chi.Router)
}

// limitReads gives every GET request of a page a limit, so that nobody looks at a page
// that is loading for minutes when the database hangs. Changes have limits of their own,
// as some go on without the client.
func limitReads(limit time.Duration) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// The options of a project come from its machine, which may take longer.
			waits := strings.HasSuffix(chi.RouteContext(r.Context()).RoutePattern(), "/projects/{id}/options")
			if r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/detail") {
				// One budget including login, the request body and both final checks.
				ctx, cancel := context.WithTimeout(r.Context(), sessions.DetailReadTimeout)
				defer cancel()
				deadline, _ := ctx.Deadline()
				controller := http.NewResponseController(w)
				_ = controller.SetReadDeadline(deadline)
				// Bound a slow receiver too, allowing a timeout response to be sent.
				_ = controller.SetWriteDeadline(deadline.Add(time.Second))
				defer func() {
					_ = controller.SetReadDeadline(time.Time{})
					_ = controller.SetWriteDeadline(time.Time{})
				}()
				r = r.WithContext(ctx)
			}
			if r.Method == http.MethodGet && !waits {
				ctx, cancel := context.WithTimeout(r.Context(), limit)
				defer cancel()
				r = r.WithContext(ctx)
			}
			next.ServeHTTP(w, r)
		})
	}
}

func newRouter(to routing) http.Handler {
	r := chi.NewRouter()
	r.Use(to.around, httpx.Recover)
	r.NotFound(httpx.NotFound)
	r.MethodNotAllowed(httpx.MethodNotAllowed)

	read := func(path string, handler http.HandlerFunc) {
		r.Get(path, handler)
		r.Head(path, handler)
	}
	// Containers are probed without knowing the public URL.
	read("/healthz", to.health)
	if to.base != "" {
		read(to.base+"/healthz", to.health)
	}
	if to.website != nil {
		if to.base != "" && to.base != "/healthz" {
			read(to.base, to.website)
		}
		read(to.base+"/*", to.website)
	}
	if to.downloads != nil {
		r.Route(to.base+"/edge", to.downloads)
	}
	r.Route(to.base+"/api", func(r chi.Router) {
		r.Group(to.edgeRoutes)
		r.With(to.account.RequireSameOriginForWebSocket, to.account.RequireLogin).Method(http.MethodGet, "/ws", to.pages)
		r.Group(func(r chi.Router) {
			r.Use(limitReads(to.reads), to.account.RequireSameOrigin)
			to.account.Routes(r)
			r.Group(func(r chi.Router) {
				r.Use(to.account.RequireLogin)
				to.webRoutes(r)
			})
		})
	})
	return r
}
