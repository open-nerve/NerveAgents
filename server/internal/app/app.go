// Package app puts the parts of the server together.
package app

import (
	"context"
	"net/http"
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
	"github.com/open-nerve/nerveagents/server/internal/machines"
	"github.com/open-nerve/nerveagents/server/internal/projects"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/sessions"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

// bodyTimeout is how long clients may take to send the body of a request.
const bodyTimeout = 60 * time.Second

// Deps is what the server is made from. Whoever opened the connections closes
// them, after Close.
type Deps struct {
	Config  config.Config
	Pool    *pgxpool.Pool // of a database with the latest schema
	Redis   *redis.Client
	Version string
	Now     func() time.Time
}

// App is the server without the process around it.
type App struct {
	auth    *auth.Service
	handler http.Handler
}

// New returns the server, ready to answer requests. With a new database, it
// first creates the account; an initial password that is too weak is reported as
// an *apierr.Error with the code password_too_weak.
func New(ctx context.Context, d Deps) (*App, error) {
	st := store.New(d.Pool, noPages{})
	account := auth.New(st, d.Config.PublicURL, d.Version, d.Now)
	if err := account.EnsureInitialAccount(ctx, d.Config.InitialPassword); err != nil {
		return nil, err
	}

	workers := machines.New(st, noMachines{}.Online, d.Now)
	enrolment := enroll.New(st, d.Config.PublicURL, d.Now, workers)
	cmds := commands.New(st, noMachines{}, d.Now, commands.Options{})
	conversations := sessions.New(st, cmds, d.Now, sessions.Options{})
	directories := projects.New(st, cmds, conversations, d.Now)
	once := idempotency.New(st, d.Now).Wrap

	health := httpapi.Health(d.Version, map[string]httpapi.Check{
		"database": d.Pool.Ping,
		"redis":    func(ctx context.Context) error { return d.Redis.Ping(ctx).Err() },
	})
	return &App{
		auth: account,
		handler: newRouter(routing{
			base:    config.BasePath(d.Config.PublicURL),
			health:  health,
			account: account,
			webRoutes: func(r chi.Router) {
				enrolment.Routes(r)
				workers.Routes(r)
				directories.Routes(r, once)
				conversations.Routes(r, once)
			},
			edgeRoutes:  enrolment.EdgeRoutes,
			bodyTimeout: bodyTimeout,
		}),
	}, nil
}

// Handler answers all requests to the server.
func (a *App) Handler() http.Handler { return a.handler }

// Close stops what New has started. No requests may be in progress.
func (a *App) Close(context.Context) error { return nil }

// routing is what the paths of the server lead to.
type routing struct {
	base    string // the path of the public URL; everything is below it
	health  http.HandlerFunc
	account *auth.Service
	// Whatever webRoutes adds needs a login and, except for GET and HEAD, our own
	// origin.
	webRoutes func(chi.Router)
	// What edgeRoutes adds is open: edge programs have credentials of their own.
	// All of it has to be below /edge/.
	edgeRoutes  func(chi.Router)
	bodyTimeout time.Duration
}

func newRouter(to routing) http.Handler {
	r := chi.NewRouter()
	r.Use(httpx.Recover)
	r.Use(httpx.LimitBodyTime(to.bodyTimeout))
	r.NotFound(httpx.NotFound)
	r.MethodNotAllowed(httpx.MethodNotAllowed)

	// Containers are probed without knowing the public URL.
	r.Get("/healthz", to.health)
	if to.base != "" {
		r.Get(to.base+"/healthz", to.health)
	}
	r.Route(to.base+"/api", func(r chi.Router) {
		r.Group(to.edgeRoutes)
		r.Group(func(r chi.Router) {
			r.Use(to.account.RequireSameOrigin)
			to.account.Routes(r)
			r.Group(func(r chi.Router) {
				r.Use(to.account.RequireLogin)
				to.webRoutes(r)
			})
		})
	})
	return r
}

// noMachines stands for the connections of the machines. Until they can connect,
// none of them is online.
type noMachines struct{}

func (noMachines) Send(string, protocol.CenterToEdge) error { return edgegw.ErrOffline }

func (noMachines) Online(string) bool { return false }

// noPages drops the events for the web pages, which cannot connect yet.
type noPages struct{}

func (noPages) Publish(...push.Event) {}
