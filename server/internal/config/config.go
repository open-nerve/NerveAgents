// Package config reads the server settings from the environment.
package config

import (
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"strings"
)

const (
	defaultListenAddr = ":8080"
	defaultLogLevel   = "info"
)

// Config holds the settings of the server.
type Config struct {
	PublicURL       string // NA_PUBLIC_URL, required, without a trailing slash
	ListenAddr      string // NA_LISTEN_ADDR, default ":8080"
	DatabaseURL     string // NA_DATABASE_URL, required
	RedisURL        string // NA_REDIS_URL, required
	InitialPassword string // NA_INITIAL_PASSWORD, required
	LogLevel        string // NA_LOG_LEVEL: debug, info (default), warn or error
}

// Load reads the settings through getenv. A blank value counts as not set.
// Surrounding white space is removed from every value except the initial
// password, where it is an error: a password altered without notice would lock
// its owner out. The returned error
// reports all problems at once and names variables only, never their values.
func Load(getenv func(string) string) (Config, error) {
	var missing []string
	optional := func(name string) string {
		return strings.TrimSpace(getenv(name))
	}
	required := func(name string) string {
		v := optional(name)
		if v == "" {
			missing = append(missing, name)
		}
		return v
	}
	withDefault := func(name, def string) string {
		if v := optional(name); v != "" {
			return v
		}
		return def
	}

	publicURL := required("NA_PUBLIC_URL")
	cfg := Config{
		PublicURL:       strings.TrimSuffix(publicURL, "/"),
		ListenAddr:      withDefault("NA_LISTEN_ADDR", defaultListenAddr),
		DatabaseURL:     required("NA_DATABASE_URL"),
		RedisURL:        required("NA_REDIS_URL"),
		InitialPassword: getenv("NA_INITIAL_PASSWORD"),
		LogLevel:        withDefault("NA_LOG_LEVEL", defaultLogLevel),
	}

	password := strings.TrimSpace(cfg.InitialPassword)
	if password == "" {
		missing = append(missing, "NA_INITIAL_PASSWORD")
	}

	var problems []error
	if len(missing) > 0 {
		problems = append(problems, fmt.Errorf("missing required environment variables: %s", strings.Join(missing, ", ")))
	}
	if publicURL != "" && !isOrigin(publicURL) {
		problems = append(problems, errors.New("NA_PUBLIC_URL must be http:// or https://, a host name and optionally a port, "+
			"such as https://na.example.com; user names, passwords, paths, queries and fragments are not allowed"))
	}
	if password != "" && password != cfg.InitialPassword {
		problems = append(problems, errors.New("NA_INITIAL_PASSWORD: surrounding whitespace is not allowed"))
	}
	switch cfg.LogLevel {
	case "debug", "info", "warn", "error":
	default:
		problems = append(problems, errors.New("NA_LOG_LEVEL must be one of debug, info, warn, error"))
	}
	if err := errors.Join(problems...); err != nil {
		return Config{}, err
	}
	return cfg, nil
}

// isOrigin reports whether s is an http or https URL that consists of a host and
// an optional port, with at most a single "/" after them.
func isOrigin(s string) bool {
	u, err := url.Parse(s)
	// An empty fragment leaves no trace in the parsed URL.
	if err != nil || strings.Contains(s, "#") {
		return false
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return false
	}
	if u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery {
		return false
	}
	if port := u.Port(); port != "" {
		if n, err := strconv.ParseUint(port, 10, 16); err != nil || n == 0 {
			return false
		}
	} else if strings.HasSuffix(u.Host, ":") {
		return false
	}
	return u.Path == "" || u.Path == "/"
}
