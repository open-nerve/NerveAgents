//go:build integration

package testutil

import (
	"context"
	"testing"

	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/redis"
)

// StartRedis runs an empty Redis for the duration of the test and returns its
// connection URL.
func StartRedis(t *testing.T) string {
	t.Helper()
	ctx := context.Background()

	ctr, err := redis.Run(ctx, "redis:8")
	testcontainers.CleanupContainer(t, ctr)
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	url, err := ctr.ConnectionString(ctx)
	if err != nil {
		t.Fatalf("redis connection string: %v", err)
	}
	return url
}
