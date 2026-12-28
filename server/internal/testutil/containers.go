//go:build integration

package testutil

import (
	"context"
	"sync"
	"testing"

	goredis "github.com/redis/go-redis/v9"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/redis"
)

// Starting a Redis takes seconds too, see sharedPostgres.
var (
	sharedRedis    = sync.OnceValues(startRedis)
	redisContainer *redis.RedisContainer
)

func startRedis() (options *goredis.Options, err error) {
	ctx := context.Background()
	if redisContainer, err = redis.Run(ctx, "redis:8"); err != nil {
		return nil, err
	}
	url, err := redisContainer.ConnectionString(ctx)
	if err != nil {
		return nil, err
	}
	return goredis.ParseURL(url)
}

// SharedRedis returns a new client for a Redis that all tests of the process share, for
// tests that do not mind what others publish there. Whoever wants to stop the Redis
// needs NewRedis. change can change how the client connects. The caller closes it.
func SharedRedis(t *testing.T, change ...func(*goredis.Options)) *goredis.Client {
	t.Helper()
	if !stopsContainer {
		t.Fatal("tests that use Redis need a TestMain that calls testutil.Main")
	}
	shared, err := sharedRedis()
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	options := *shared
	options.ContextTimeoutEnabled = true
	for _, fn := range change {
		fn(&options)
	}
	return goredis.NewClient(&options)
}

// Redis is a Redis for one test, which can stop it.
type Redis struct {
	t         *testing.T
	container *redis.RedisContainer
}

// StartRedis runs an empty Redis for the duration of the test and returns its
// connection URL.
func StartRedis(t *testing.T) string {
	t.Helper()
	return NewRedis(t).URL()
}

// NewRedis is StartRedis for a test that needs more than the URL.
func NewRedis(t *testing.T) *Redis {
	t.Helper()
	container, err := redis.Run(context.Background(), "redis:8")
	testcontainers.CleanupContainer(t, container)
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	return &Redis{t, container}
}

// URL returns the connection URL, which is another one after Start.
func (r *Redis) URL() string {
	r.t.Helper()
	url, err := r.container.ConnectionString(context.Background())
	if err != nil {
		r.t.Fatalf("redis connection string: %v", err)
	}
	return url
}

// Stop ends the server. All connections break, and there are no new ones.
func (r *Redis) Stop() {
	r.t.Helper()
	if err := r.container.Stop(context.Background(), nil); err != nil {
		r.t.Fatalf("stop redis: %v", err)
	}
}

// Start runs the server again after Stop.
func (r *Redis) Start() {
	r.t.Helper()
	if err := r.container.Start(context.Background()); err != nil {
		r.t.Fatalf("start redis again: %v", err)
	}
}
