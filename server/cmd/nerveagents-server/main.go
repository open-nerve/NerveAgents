// Command nerveagents-server is the NerveAgents central server.
package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/open-nerve/nerveagents/server/internal/db"
	"github.com/open-nerve/nerveagents/server/internal/httpapi"
)

// version is set at build time: -ldflags "-X main.version=1.2.3".
var version = "dev"

const (
	connectTimeout    = 10 * time.Second
	readHeaderTimeout = 10 * time.Second
	shutdownTimeout   = 30 * time.Second
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	// After the first signal, a second one ends the process at once.
	context.AfterFunc(ctx, stop)
	code := run(ctx, os.Getenv, os.Stderr)
	stop()
	os.Exit(code)
}

// run starts the server and blocks until ctx is cancelled. It returns the exit
// code of the process.
func run(ctx context.Context, getenv func(string) string, stderr io.Writer) int {
	level := new(slog.LevelVar)
	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(logger)

	cfg, err := config.Load(getenv)
	if err != nil {
		logger.Error("invalid configuration", "error", err)
		return 1
	}
	if err := level.UnmarshalText([]byte(cfg.LogLevel)); err != nil {
		logger.Error("invalid configuration", "error", err)
		return 1
	}

	if err := start(ctx, cfg); err != nil {
		if errors.Is(err, db.ErrDatabaseNewer) {
			logger.Error("数据库的版本比程序新，请升级程序", "error", err)
		} else {
			logger.Error("server stopped", "error", err)
		}
		return 1
	}
	logger.Info("server stopped")
	return 0
}

// start connects to the dependencies and serves until ctx is cancelled.
func start(ctx context.Context, cfg config.Config) error {
	connectCtx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()

	pool, err := db.Open(connectCtx, cfg.DatabaseURL)
	if err != nil {
		return err
	}
	defer pool.Close()

	if err := db.Migrate(ctx, pool); err != nil {
		return fmt.Errorf("migrate database: %w", err)
	}

	redisClient, err := openRedis(ctx, cfg.RedisURL)
	if err != nil {
		return err
	}
	defer func() {
		if err := redisClient.Close(); err != nil {
			slog.Warn("closing redis failed", "error", err)
		}
	}()

	listener, err := net.Listen("tcp", cfg.ListenAddr)
	if err != nil {
		return fmt.Errorf("listen: %w", err)
	}
	slog.Info("server listening", "address", listener.Addr().String(), "version", version)

	return serve(ctx, listener, httpapi.NewRouter(httpapi.Deps{
		Version: version,
		Checks: map[string]httpapi.Check{
			"database": pool.Ping,
			"redis":    func(ctx context.Context) error { return redisClient.Ping(ctx).Err() },
		},
	}))
}

// The redis client library prints its own messages as plain text unless it is
// given a logger.
func init() { redis.SetLogger(redisLogger{}) }

type redisLogger struct{}

func (redisLogger) Printf(ctx context.Context, format string, args ...any) {
	slog.WarnContext(ctx, "redis client", "detail", fmt.Sprintf(format, args...))
}

// openRedis returns a client for the server at url, after checking that it
// answers.
func openRedis(ctx context.Context, url string) (*redis.Client, error) {
	opts, err := redis.ParseURL(url)
	if err != nil {
		// The parser's message quotes the URL, password included.
		return nil, errors.New("invalid redis URL: check its format, and percent-encode special characters in the password")
	}
	// Without this, commands ignore the deadline of their context.
	opts.ContextTimeoutEnabled = true
	client := redis.NewClient(opts)

	ctx, cancel := context.WithTimeout(ctx, connectTimeout)
	defer cancel()
	if err := client.Ping(ctx).Err(); err != nil {
		_ = client.Close() // the ping failure is what matters
		return nil, fmt.Errorf("connect to redis: %w", err)
	}
	return client, nil
}

// serve answers requests on listener until ctx is cancelled, then waits for the
// requests in flight to finish.
func serve(ctx context.Context, listener net.Listener, handler http.Handler) error {
	server := &http.Server{Handler: handler, ReadHeaderTimeout: readHeaderTimeout}

	failed := make(chan error, 1)
	go func() { failed <- server.Serve(listener) }()

	select {
	case err := <-failed:
		return fmt.Errorf("serve: %w", err)
	case <-ctx.Done():
	}

	slog.Info("shutting down")
	shutdownCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), shutdownTimeout)
	defer cancel()
	if err := server.Shutdown(shutdownCtx); err != nil {
		return fmt.Errorf("shut down: %w", err)
	}
	return nil
}
