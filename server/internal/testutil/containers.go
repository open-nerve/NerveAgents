//go:build integration

package testutil

import (
	"context"
	"testing"

	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/redis"
)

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
