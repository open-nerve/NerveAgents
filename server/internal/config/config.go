// Package config reads the server settings from the environment.
package config

import (
	"errors"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"strconv"
	"strings"
)

const (
	defaultListenAddr = ":8080"
	defaultLogLevel   = "info"

	lettersAndDigits = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	// hostNameChars lists the characters of a host name or an IPv4 address.
	hostNameChars = lettersAndDigits + "-._"
	// unreserved lists the URL characters that never need percent-encoding.
	unreserved = lettersAndDigits + "-._~"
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
	if publicURL != "" && !isPublicURL(publicURL) {
		problems = append(problems, errors.New("NA_PUBLIC_URL must be http:// or https://, a host name or IP address, optionally a port and optionally a path, "+
			"such as https://example.com/nerve, without user name, password, query or fragment. "+
			"A host name may contain only letters, digits, -, . and _ (give a non-ASCII domain in its xn-- form), an IPv6 address goes in brackets without a zone, "+
			"and path segments must not be empty, . or .. and may contain only letters, digits, -, ., _ and ~"))
	}
	if BasePath(cfg.PublicURL) == "/healthz" {
		problems = append(problems, errors.New("NA_PUBLIC_URL cannot use /healthz as the deployment path; choose a different path or the site root"))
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

// BasePath returns the path of publicURL, a value of NA_PUBLIC_URL that Load
// accepts, without a trailing slash: "/nerve", or "" if it has none.
func BasePath(publicURL string) string {
	_, afterScheme, _ := strings.Cut(publicURL, "://")
	_, path, found := strings.Cut(strings.TrimSuffix(afterScheme, "/"), "/")
	if !found {
		return ""
	}
	return "/" + path
}

// Origin returns scheme, host and port of rawURL, which is what browsers tell
// websites apart by. It writes them in one way only: in lower case, the port
// always there, an IPv6 address in its short form. It is not ok if Load would
// refuse rawURL as NA_PUBLIC_URL.
func Origin(rawURL string) (origin string, ok bool) {
	if !isPublicURL(rawURL) {
		return "", false
	}
	u, err := url.Parse(rawURL)
	if err != nil {
		return "", false
	}
	host := strings.ToLower(u.Hostname())
	if addr, err := netip.ParseAddr(host); err == nil {
		host = addr.String()
	}
	port := "80"
	if u.Scheme == "https" {
		port = "443"
	}
	if n, err := strconv.ParseUint(u.Port(), 10, 16); err == nil {
		port = strconv.FormatUint(n, 10) // without leading zeros
	}
	return u.Scheme + "://" + net.JoinHostPort(host, port), true
}

// isPublicURL reports whether s is an http or https URL that consists of a host
// that isPublicHost accepts, an optional port and an optional path that
// isPublicPath accepts.
func isPublicURL(s string) bool {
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
	// Host and path are checked as written: the parsed URL has the
	// percent-encoding decoded.
	_, afterScheme, _ := strings.Cut(s, "://")
	authority, path, found := strings.Cut(afterScheme, "/")
	host := authority
	if port := u.Port(); port != "" {
		host = strings.TrimSuffix(authority, ":"+port)
	}
	return isPublicHost(host) && (!found || isPublicPath(path))
}

// isPublicHost reports whether host is a host name or IPv4 address in ASCII, or
// an IPv6 address without a zone in brackets.
func isPublicHost(host string) bool {
	if inner, ok := strings.CutPrefix(host, "["); ok {
		inner, ok = strings.CutSuffix(inner, "]")
		addr, err := netip.ParseAddr(inner)
		return ok && err == nil && addr.Is6() && addr.Zone() == ""
	}
	return host != "" && strings.Trim(host, hostNameChars) == ""
}

// isPublicPath reports whether path, the part after the slash that follows the
// host, is empty or consists of segments of unreserved URL characters, with at
// most one trailing slash. The path goes into cookies, an HTML page and a shell
// command, so nothing that could need escaping there is let through.
func isPublicPath(path string) bool {
	if path == "" {
		return true
	}
	for segment := range strings.SplitSeq(strings.TrimSuffix(path, "/"), "/") {
		if segment == "" || segment == "." || segment == ".." || strings.Trim(segment, unreserved) != "" {
			return false
		}
	}
	return true
}
