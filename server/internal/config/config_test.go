package config_test

import (
	"testing"

	"github.com/open-nerve/nerveagents/server/internal/config"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func full() map[string]string {
	return map[string]string{
		"NA_PUBLIC_URL":       "https://na.example",
		"NA_DATABASE_URL":     "postgres://na:pw-in-url@db:5432/na",
		"NA_REDIS_URL":        "redis://redis:6379/0",
		"NA_INITIAL_PASSWORD": "initial-secret",
	}
}

func TestLoad_MissingRequired_NamesEveryMissingVariable(t *testing.T) {
	_, err := config.Load(env(map[string]string{"NA_PUBLIC_URL": "https://na.example"}))
	require.Error(t, err)
	for _, name := range []string{"NA_DATABASE_URL", "NA_REDIS_URL", "NA_INITIAL_PASSWORD"} {
		assert.Contains(t, err.Error(), name)
	}
	assert.NotContains(t, err.Error(), "NA_PUBLIC_URL")
}

func TestLoad_AppliesDefaults(t *testing.T) {
	cfg, err := config.Load(env(full()))
	require.NoError(t, err)
	assert.Equal(t, ":8080", cfg.ListenAddr)
	assert.Equal(t, "info", cfg.LogLevel)
}

func TestLoad_BlankValueCountsAsMissing(t *testing.T) { // 重点检查 1
	m := full()
	m["NA_REDIS_URL"] = "   "
	_, err := config.Load(env(m))
	require.ErrorContains(t, err, "NA_REDIS_URL")
}

func TestLoad_TrimsTrailingSlashFromPublicURL(t *testing.T) { // 重点检查 1
	m := full()
	m["NA_PUBLIC_URL"] = " https://na.example/ "
	cfg, err := config.Load(env(m))
	require.NoError(t, err)
	assert.Equal(t, "https://na.example", cfg.PublicURL)
}

func TestLoad_RejectsPublicURLWithoutScheme(t *testing.T) {
	m := full()
	m["NA_PUBLIC_URL"] = "na.example"
	_, err := config.Load(env(m))
	require.ErrorContains(t, err, "NA_PUBLIC_URL")
}

func TestLoad_ErrorNeverContainsSecretValues(t *testing.T) { // 重点检查 2
	m := full()
	m["NA_PUBLIC_URL"] = "na.example"
	_, err := config.Load(env(m))
	require.Error(t, err)
	assert.NotContains(t, err.Error(), "initial-secret")
	assert.NotContains(t, err.Error(), "pw-in-url")
}

func TestLoad_RejectsPublicURLWithoutHost(t *testing.T) {
	m := full()
	m["NA_PUBLIC_URL"] = "https://"
	_, err := config.Load(env(m))
	require.ErrorContains(t, err, "NA_PUBLIC_URL")
}

func TestLoad_RejectsUnknownLogLevel(t *testing.T) {
	m := full()
	m["NA_LOG_LEVEL"] = "verbose"
	_, err := config.Load(env(m))
	require.ErrorContains(t, err, "NA_LOG_LEVEL")
}
