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
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/httpapi"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/push"
	"github.com/open-nerve/nerveagents/server/internal/store"
)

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

	health := httpapi.Health(d.Version, map[string]httpapi.Check{
		"database": d.Pool.Ping,
		"redis":    func(ctx context.Context) error { return d.Redis.Ping(ctx).Err() },
	})
	webRoutes := func(chi.Router) {}
	edgeRoutes := func(chi.Router) {}
	return &App{
		auth:    account,
		handler: newRouter(config.BasePath(d.Config.PublicURL), health, account, webRoutes, edgeRoutes),
	}, nil
}

// Handler answers all requests to the server.
func (a *App) Handler() http.Handler { return a.handler }

// Close stops what New has started. No requests may be in progress.
func (a *App) Close(context.Context) error { return nil }

// newRouter puts all paths below base, the path of the public URL. Whatever
// webRoutes adds needs a login and, except for GET and HEAD, our own origin.
// What edgeRoutes adds is open: edge programs have credentials of their own.
func newRouter(base string, health http.HandlerFunc, account *auth.Service, webRoutes, edgeRoutes func(chi.Router)) http.Handler {
	r := chi.NewRouter()
	r.Use(httpx.Recover)
	r.NotFound(httpx.NotFound)
	r.MethodNotAllowed(httpx.MethodNotAllowed)

	// Containers are probed without knowing the public URL.
	r.Get("/healthz", health)
	if base != "" {
		r.Get(base+"/healthz", health)
	}
	r.Route(base+"/api", func(r chi.Router) {
		r.Group(edgeRoutes)
		r.Group(func(r chi.Router) {
			r.Use(account.RequireSameOrigin)
			account.Routes(r)
			r.Group(func(r chi.Router) {
				r.Use(account.RequireLogin)
				webRoutes(r)
			})
		})
	})
	return r
}

// noPages drops the events for the web pages, which cannot connect yet.
type noPages struct{}

func (noPages) Publish(...push.Event) {}
