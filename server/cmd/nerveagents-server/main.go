// Command nerveagents-server is the NerveAgents central server.
package main

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/app"
	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/edgepkg"
	"github.com/open-nerve/nerveagents/server/internal/logsafe"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/webui"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

// Set by the release Dockerfile. Local development and browser test builds
// keep their existing loose assets without a generated inventory.
var webManifestSHA256 string

const (
	connectTimeout    = 10 * time.Second // for the database
	redisTimeout      = 3 * time.Second  // which the server can do without
	readHeaderTimeout = 10 * time.Second
	readTimeout       = 60 * time.Second // for a whole request with its body

	// Longer than common proxies keep an idle connection, so that none of them sends a
	// request into one that is just being closed.
	idleTimeout = 3 * time.Minute
)

// limits are the times for stopping, which nobody but a test changes.
type limits struct {
	stop   time.Duration // from the signal, or from what else ends the server, until nothing is left
	linger time.Duration // of that, for connections on which no request is being answered any more
	last   time.Duration // after stop, for the connections to the database if the rest has used up all of it
}

// defaults keep what we promise, which is 30 seconds. What is left of them is for the last
// words and the end of the process.
func defaults() limits {
	return limits{stop: 29 * time.Second, linger: 3 * time.Second, last: 500 * time.Millisecond}
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	// After the first signal, a second one ends the process at once.
	context.AfterFunc(ctx, stop)
	var code int
	switch {
	case len(os.Args) == 1:
		code = run(ctx, os.Getenv, os.Stderr, defaults())
	case len(os.Args) == 2 && (os.Args[1] == "check-web-upgrade" || os.Args[1] == "check-web"):
		executable, err := os.Executable()
		if err != nil || !validPackage(filepath.Dir(executable), os.Args[1] == "check-web-upgrade") {
			_, _ = io.WriteString(os.Stderr, "Check the web assets and matching edge package before switching databases.\n")
			code = 1
		}
	case len(os.Args) == 2 && os.Args[1] == "migrate-only":
		code = migrateOnly(ctx, os.Getenv, os.Stderr)
	default:
		_, _ = io.WriteString(os.Stderr, "Usage: nerveagents-server [migrate-only|check-web|check-web-upgrade]\n")
		code = 2
	}
	stop()
	os.Exit(code)
}

// Called before stopping the old server, and again at the last reversible
// step. A fresh installation does not need the previous build.
func validPackage(dir string, previous bool) bool {
	if version != "dev" {
		if _, err := edgepkg.Load(filepath.Join(dir, "edge"), version); err != nil {
			return false
		}
	}
	_, err := webui.LoadVerified(filepath.Join(dir, "web"), "", webManifestSHA256, previous)
	return err == nil
}

func loadWebsite(dir, base string) (http.HandlerFunc, error) {
	if webManifestSHA256 != "" {
		return webui.LoadVerified(dir, base, webManifestSHA256, false)
	}
	return webui.Load(dir, base, version != "dev")
}

// startupError is why the server did not start and what the person running it
// can do about it.
type startupError struct {
	problem string
	remedy  string
	cause   string // the error, as it may be logged
}

func (e *startupError) Error() string { return e.problem + ": " + e.cause }

// run starts the server and blocks until ctx is cancelled, and then until everything
// has ended, for which there is l.stop. It returns the exit code of the process; if
// that is not 0, something may still be going on.
func run(ctx context.Context, getenv func(string) string, stderr io.Writer, l limits) (code int) {
	level := new(slog.LevelVar)
	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(logger)

	failed, left := start(ctx, getenv, level, l)
	var notStarted *startupError
	switch {
	case errors.As(failed, &notStarted) && ctx.Err() != nil:
		logger.Info("server stopped before it had started")
	case errors.As(failed, &notStarted):
		logger.Error(notStarted.problem, "impact", "the server did not start", "remedy", notStarted.remedy, "error", notStarted.cause)
		code = 1
	case failed != nil:
		logger.Error("server stopped with an error", "error", logsafe.Error(failed))
		code = 1
	case left == nil:
		logger.Info("server stopped")
	}
	if left != nil {
		logger.Error("server stopped before everything had ended", "error", logsafe.Error(left))
		code = 1
	}
	return code
}

// start reads the settings, connects to the dependencies and serves until ctx
// is cancelled. failed is why it did not start, a *startupError, or did not go on. left is
// what has not ended in time, whatever the reason to stop.
func start(ctx context.Context, getenv func(string) string, level *slog.LevelVar, l limits) (failed, left error) {
	const fixConfig = "correct the environment variables named in the error, then start the server again"
	cfg, err := config.Load(getenv)
	if err != nil {
		return &startupError{"invalid configuration", fixConfig, err.Error()}, nil
	}
	if err := level.UnmarshalText([]byte(cfg.LogLevel)); err != nil {
		return &startupError{"invalid configuration", fixConfig, err.Error()}, nil
	}

	const fixDownloads = "install the complete edge directory next to the server from the same release"
	executable, err := os.Executable()
	if err != nil {
		return &startupError{"cannot locate edge downloads", fixDownloads, "cannot locate the server executable"}, nil
	}
	downloads, err := edgepkg.Load(filepath.Join(filepath.Dir(executable), "edge"), version)
	if err != nil {
		return &startupError{"cannot load edge downloads", fixDownloads, err.Error()}, nil
	}

	website, err := loadWebsite(filepath.Join(filepath.Dir(executable), "web"), config.BasePath(cfg.PublicURL))
	if err != nil {
		return &startupError{"cannot load the website", "install the complete web directory next to the server from the same release", err.Error()}, nil
	}

	// There is one time for all that has to end, and it begins once.
	over, end := context.WithCancel(context.Background())
	defer end()
	begin := sync.OnceFunc(func() { time.AfterFunc(l.stop, end) })
	defer context.AfterFunc(ctx, begin)()

	connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()

	const fixDatabase = "check that PostgreSQL is running and reachable and that NA_DATABASE_URL is correct"
	pool, err := db.Open(connectCtx, cfg.DatabaseURL)
	if err != nil {
		return &startupError{"cannot connect to the database", fixDatabase, err.Error()}, nil
	}
	defer func() {
		begin()
		left = errors.Join(left, within(over, l.last, "the connections to the database", pool.Close))
	}()

	if err := db.Initialize(ctx, pool); err != nil {
		if errors.Is(err, db.ErrUpgradeRequired) {
			return &startupError{
				"the database requires an offline upgrade",
				"keep the old database intact and run deploy/upgrade.sh on an isolated copy before opening the server",
				logsafe.Error(err),
			}, nil
		}
		if errors.Is(err, db.ErrDatabaseNewer) {
			return &startupError{
				"the database is newer than this program",
				"upgrade nerveagents-server to the version that last used this database, or a later one",
				logsafe.Error(err),
			}, nil
		}
		return &startupError{
			"cannot bring the database up to date",
			"fix the cause in the error, for example missing database permissions, then start the server again",
			logsafe.Error(err),
		}, nil
	}

	redisClient, err := openRedis(ctx, cfg.RedisURL)
	if err != nil {
		return &startupError{"cannot connect to redis", fixRedis, err.Error()}, nil
	}
	defer func() {
		if err := redisClient.Close(); err != nil {
			slog.Warn("closing redis failed", "error", err)
		}
	}()

	deps := app.Deps{Config: cfg, Pool: pool, Redis: redisClient, Version: version, Website: website, Now: time.Now}
	if downloads != nil {
		deps.Downloads = downloads.Routes
	}
	application, err := app.New(ctx, deps)
	if err != nil {
		var refused *apierr.Error
		if errors.As(err, &refused) && refused.Code == protocol.ErrorCodePasswordTooWeak {
			return &startupError{
				"the initial password is too weak",
				"set NA_INITIAL_PASSWORD to 12 characters or more, at most 1,024 bytes of UTF-8 and not one character repeated, then start the server again",
				logsafe.Error(err),
			}, nil
		}
		return &startupError{"cannot prepare the server", "fix the cause in the error, then start the server again", logsafe.Error(err)}, nil
	}

	listener, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		begin()
		return &startupError{"cannot listen for HTTP requests", "free the address, or set NA_LISTEN_ADDR to another one", err.Error()},
			application.Close(over)
	}
	slog.Info("server listening", "address", listener.Addr().String(), "version", version)

	return serve(ctx, over, l.linger, listener, newServer(application.Handler()), func() error {
		begin() // if it is not the signal that ends the server
		return application.Close(over)
	})
}

func init() { redis.SetLogger(&logsafe.RedisLogger{}) }

const fixRedis = "check that Redis is running and reachable and that NA_REDIS_URL is correct"

// openRedis returns a client for the server at rawURL. That it does not answer is no
// error, and only logged: the client finds it as soon as it is there, and until then
// just the live content is missing.
func openRedis(ctx context.Context, rawURL string) (*redis.Client, error) {
	opts, err := redis.ParseURL(rawURL)
	if err != nil || misreadURL(rawURL) {
		// The parser's message quotes the URL, password included.
		return nil, errors.New("invalid redis URL: check NA_REDIS_URL and percent-encode special characters in the password, for example @ as %40")
	}
	// Without this, commands ignore the deadline of their context.
	opts.ContextTimeoutEnabled = true
	client := redis.NewClient(opts)

	ctx, cancel := context.WithTimeout(ctx, redisTimeout)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil && !errors.Is(ctx.Err(), context.Canceled) { // the server is told to stop
		slog.Warn("cannot connect to redis", "impact", "the server starts without it, and pages show text only once it is complete",
			"remedy", fixRedis, "error", logsafe.Redis(err))
	}
	return client, nil
}

// misreadURL reports whether rawURL was probably split in the wrong place. A
// "#", "?" or "/" in a password that is not percent-encoded ends the host part
// early: the user name is then read as the host and the start of the password
// as the port, and connection errors repeat both. The "@" that should have
// ended the password is left behind it. With two "@" signs the parser silently
// picks the last one, even though neither user nor password may contain a raw "@".
func misreadURL(rawURL string) bool {
	u, err := url.Parse(rawURL)
	return err != nil || u.Fragment != "" || strings.Count(rawURL, "@") > 1 || strings.Contains(u.EscapedPath()+u.RawQuery, "@")
}

// newServer returns the HTTP server for handler. Its limits are for the clients: a
// handler may work as long as it likes once it has read the body, and a web socket
// has none of them.
func newServer(handler http.Handler) *http.Server {
	return &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: readHeaderTimeout,
		ReadTimeout:       readTimeout,
		IdleTimeout:       idleTimeout,
		// Without this, its messages, among them panics in handlers, are
		// logged as information and lost at the higher log levels.
		ErrorLog: slog.NewLogLogger(slog.Default().Handler(), slog.LevelError),
	}
}
