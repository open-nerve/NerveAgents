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

// Trimming the slashes leaves nothing, which must not pass as a valid value.
func TestLoad_RejectsPublicURLOfOnlySlashes(t *testing.T) {
	for _, value := range []string{"/", "///", " / "} {
		m := full()
		m["NA_PUBLIC_URL"] = value
		_, err := config.Load(env(m))
		require.ErrorContains(t, err, "NA_PUBLIC_URL", "value %q", value)
	}
}

// A password altered without notice would lock the owner out.
func TestLoad_RejectsInitialPasswordWithSurroundingWhitespace(t *testing.T) {
	for _, value := range []string{" initial-secret", "initial-secret ", "initial-secret\n", "\tinitial-secret"} {
		m := full()
		m["NA_INITIAL_PASSWORD"] = value
		_, err := config.Load(env(m))
		require.ErrorContains(t, err, "NA_INITIAL_PASSWORD", "value %q", value)
		assert.ErrorContains(t, err, "surrounding whitespace is not allowed")
		assert.NotContains(t, err.Error(), "initial-secret")
	}
}

func TestLoad_BlankInitialPasswordCountsAsMissing(t *testing.T) {
	m := full()
	m["NA_INITIAL_PASSWORD"] = "  "
	_, err := config.Load(env(m))
	require.ErrorContains(t, err, "missing required environment variables: NA_INITIAL_PASSWORD")
	assert.NotContains(t, err.Error(), "whitespace")
}

func TestLoad_KeepsInitialPasswordAsGiven(t *testing.T) {
	m := full()
	m["NA_INITIAL_PASSWORD"] = "two  words"
	cfg, err := config.Load(env(m))
	require.NoError(t, err)
	assert.Equal(t, "two  words", cfg.InitialPassword)
}

func TestLoad_PublicURL(t *testing.T) {
	const notAllowed = "NA_PUBLIC_URL must be http:// or https://"
	for name, tc := range map[string]struct {
		value string
		want  string // the stored value; empty means the value is rejected
	}{
		"host":                      {"https://na.example", "https://na.example"},
		"http with port":            {"http://localhost:8080", "http://localhost:8080"},
		"port and trailing slash":   {"https://na.example:8443/", "https://na.example:8443"},
		"IPv6 with port":            {"http://[::1]:8080", "http://[::1]:8080"},
		"path":                      {"https://example.com/nerve", "https://example.com/nerve"},
		"path and trailing slash":   {"https://example.com/nerve/", "https://example.com/nerve"},
		"several segments and port": {"http://[::1]:8080/a/b/c", "http://[::1]:8080/a/b/c"},
		"every unreserved kind":     {"https://na.example/AZaz09-._~", "https://na.example/AZaz09-._~"},
		"dots that are not . or ..": {"https://na.example/.well/.../a..b", "https://na.example/.well/.../a..b"},
		"host and trailing slash":   {"https://na.example/", "https://na.example"},
		"underscore in host":        {"http://nerve_center:8080", "http://nerve_center:8080"},
		"punycode host":             {"https://xn--fsqu00a.xn--0zwm56d", "https://xn--fsqu00a.xn--0zwm56d"},
		"IPv4 with port":            {"http://192.168.1.5:8080", "http://192.168.1.5:8080"},
		"semicolon in host":         {"https://na.example;leaked", ""},
		"double quote in host":      {`https://leaked"example`, ""},
		"less-than sign in host":    {"https://leaked<example", ""},
		"dollar sign in host":       {"https://leaked$example", ""},
		"apostrophe in host":        {"https://leaked'example", ""},
		"non-ASCII host":            {"https://例子.测试", ""},
		"encoded dot in host":       {"https://leaked%2eexample", ""},
		"encoded letter in host":    {"https://leaked%C3%A9", ""},
		"IPv6 with zone":            {"http://[fe80::1%25eth0]:8080", ""},
		"name in brackets":          {"http://[leaked]:8080", ""},
		"IPv4 in brackets":          {"http://[192.168.1.5]:8080", ""},
		"IPv6 without brackets":     {"http://::1", ""},
		"other scheme":              {"ftp://na.example", ""},
		"port without host name":    {"https://:8080", ""},
		"empty port":                {"https://na.example:", ""},
		"port out of range":         {"https://na.example:65536", ""},
		"port zero":                 {"https://na.example:0", ""},
		"user name":                 {"https://leaked-user@na.example", ""},
		"user name and password":    {"https://leaked-user:leaked-pw@na.example", ""},
		"query":                     {"https://na.example?leaked-pw", ""},
		"empty query":               {"https://na.example?", ""},
		"fragment":                  {"https://na.example#leaked-pw", ""},
		"empty fragment":            {"https://na.example#", ""},
		"two trailing slashes":      {"https://na.example//", ""},
		"leading empty segment":     {"https://na.example//leaked", ""},
		"inner empty segment":       {"https://na.example/leaked//b", ""},
		"two slashes after a path":  {"https://na.example/leaked//", ""},
		"dot segment":               {"https://na.example/leaked/.", ""},
		"dot segment inside":        {"https://na.example/./leaked", ""},
		"dot-dot segment":           {"https://na.example/leaked/..", ""},
		"dot-dot segment inside":    {"https://na.example/../leaked/", ""},
		"encoded slash as the path": {"https://na.example/%2F", ""},
		"encoded letter":            {"https://na.example/leaked%61", ""},
		"encoded dot-dot":           {"https://na.example/%2e%2e/leaked", ""},
		"encoded space":             {"https://na.example/leaked%20pw", ""},
		"broken percent-encoding":   {"https://na.example/leaked%zz", ""},
		"space in path":             {"https://na.example/leaked pw", ""},
		"semicolon in path":         {"https://na.example/leaked;pw", ""},
		"double quote in path":      {`https://na.example/leaked"pw`, ""},
		"less-than sign in path":    {"https://na.example/leaked<pw", ""},
		"apostrophe in path":        {"https://na.example/leaked'pw", ""},
		"dollar sign in path":       {"https://na.example/leaked$pw", ""},
		"backslash in path":         {`https://na.example/leaked\pw`, ""},
		"colon in path":             {"https://na.example/leaked:pw", ""},
		"at sign in path":           {"https://na.example/leaked@pw", ""},
		"non-ASCII letter in path":  {"https://na.example/leaked-é", ""},
		"query after path":          {"https://na.example/nerve?leaked-pw", ""},
		"empty query after path":    {"https://na.example/nerve?", ""},
		"fragment after path":       {"https://na.example/nerve#leaked-pw", ""},
		"unparsable with password":  {"https://leaked-user:leaked-pw@na.example:port", ""},
	} {
		t.Run(name, func(t *testing.T) {
			m := full()
			m["NA_PUBLIC_URL"] = tc.value
			cfg, err := config.Load(env(m))
			if tc.want != "" {
				require.NoError(t, err)
				assert.Equal(t, tc.want, cfg.PublicURL)
				return
			}
			require.ErrorContains(t, err, notAllowed)
			assert.ErrorContains(t, err, "https://example.com/nerve")
			assert.ErrorContains(t, err, "xn--")
			assert.NotContains(t, err.Error(), "leaked")
		})
	}
}

func TestOrigin_SameWebsite_SameText(t *testing.T) {
	for name, tc := range map[string]struct{ url, want string }{
		"https":                {"https://na.example", "https://na.example:443"},
		"http":                 {"http://na.example", "http://na.example:80"},
		"default port written": {"https://na.example:443", "https://na.example:443"},
		"port with a zero":     {"https://na.example:0443", "https://na.example:443"},
		"port of the other":    {"http://na.example:443", "http://na.example:443"},
		"other port":           {"https://na.example:8443", "https://na.example:8443"},
		"upper case":           {"HTTPS://NA.Example", "https://na.example:443"},
		"path":                 {"https://na.example/Nerve", "https://na.example:443"},
		"IPv4":                 {"http://192.168.1.5:8080", "http://192.168.1.5:8080"},
		"IPv6":                 {"http://[::1]:8080", "http://[::1]:8080"},
		"IPv6 written in full": {"http://[0:0:0:0:0:0:0:1]:8080", "http://[::1]:8080"},
		"IPv6 in upper case":   {"http://[FD00::A]", "http://[fd00::a]:80"},
	} {
		t.Run(name, func(t *testing.T) {
			got, ok := config.Origin(tc.url)
			assert.True(t, ok)
			assert.Equal(t, tc.want, got)
		})
	}
}

func TestOrigin_NotAWebsite_IsRefused(t *testing.T) {
	for _, text := range []string{
		"", "null", "na.example", "//na.example", "https://", "ftp://na.example", "file:///na.example",
		"https://user@na.example", "https://na.example?q", "https://na.example#f", "https://na.example:", "https://na%2eexample",
		"https://na.example https://na.example", "https://na.example,https://na.example",
	} {
		got, ok := config.Origin(text)
		assert.False(t, ok, "%q", text)
		assert.Empty(t, got, "%q", text)
	}
}

func TestBasePath(t *testing.T) {
	for url, want := range map[string]string{
		"https://na.example":            "",
		"https://na.example/":           "",
		"https://example.com/nerve":     "/nerve",
		"https://example.com/nerve/":    "/nerve",
		"http://[::1]:8080/a/B/.well~_": "/a/B/.well~_",
	} {
		assert.Equal(t, want, config.BasePath(url), "%q", url)
	}
}

func TestLoad_ReservesTheRootProbe(t *testing.T) {
	for _, path := range []string{"/healthz", "/healthz/"} {
		settings := full()
		settings["NA_PUBLIC_URL"] += path
		_, err := config.Load(env(settings))
		require.ErrorContains(t, err, "/healthz")
		require.ErrorContains(t, err, "NA_PUBLIC_URL")
	}
	settings := full()
	settings["NA_PUBLIC_URL"] += "/lab/healthz"
	_, err := config.Load(env(settings))
	require.NoError(t, err)
}
