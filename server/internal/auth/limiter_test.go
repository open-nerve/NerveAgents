package auth

import (
	"fmt"
	"net/http/httptest"
	"net/netip"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// limiterAt returns a limiter and the clock that it reads.
func limiterAt() (*limiter, *time.Time) {
	now := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	return newLimiter(func() time.Time { return now }), &now
}

// client returns what a request from peer counts for.
func client(peer string, forwardedFor ...string) []source {
	r := httptest.NewRequest("POST", "/", nil)
	r.RemoteAddr = peer
	for _, value := range forwardedFor {
		r.Header.Add("X-Forwarded-For", value)
	}
	return sourcesOf(r)
}

func assertAllowed(t *testing.T, l *limiter, from []source) {
	t.Helper()
	_, retryAfter := l.count(from)
	assert.Zero(t, retryAfter)
}

func assertLocked(t *testing.T, l *limiter, from []source, want time.Duration) {
	t.Helper()
	takeBack, retryAfter := l.count(from)
	assert.Nil(t, takeBack)
	assert.Equal(t, want, retryAfter)
}

func TestLimiter_FiveFailures_LockForAMinute(t *testing.T) {
	l, now := limiterAt()
	from := client("203.0.113.1:5000")
	for range 5 {
		assertAllowed(t, l, from)
		*now = now.Add(10 * time.Second)
	}
	// The minute runs from the last failure, 10 seconds ago, not from the first.
	assertLocked(t, l, from, 50*time.Second)
	assertAllowed(t, l, client("203.0.113.2:5000"))

	*now = now.Add(50*time.Second - 1)
	assertLocked(t, l, from, 1)
	*now = now.Add(1)
	for range 5 {
		assertAllowed(t, l, from)
	}
	assertLocked(t, l, from, time.Minute)
}

func TestLimiter_CountsTheLastMinute_WhereverItBegins(t *testing.T) {
	l, now := limiterAt()
	from := client("203.0.113.1:5000")
	assertAllowed(t, l, from)
	*now = now.Add(50 * time.Second)
	for range 3 {
		assertAllowed(t, l, from)
	}
	*now = now.Add(10 * time.Second) // the first one no longer counts
	assertAllowed(t, l, from)
	assertAllowed(t, l, from)
	assertLocked(t, l, from, time.Minute)
}

func TestLimiter_TakenBack_DoesNotCount(t *testing.T) {
	l, now := limiterAt()
	from := client("10.0.0.1:5000", "203.0.113.1")
	for range 4 {
		assertAllowed(t, l, from)
	}
	for range 100 {
		takeBack, retryAfter := l.count(from)
		require.Zero(t, retryAfter)
		// Nobody knows yet whether this one is right.
		assertLocked(t, l, from, time.Minute)
		takeBack()
	}
	assertAllowed(t, l, from)
	assertLocked(t, l, from, time.Minute)

	// One that is taken back after its time is over takes nothing else away.
	*now = now.Add(time.Minute)
	takeBack, _ := l.count(from)
	*now = now.Add(time.Minute)
	for range 5 {
		assertAllowed(t, l, from)
	}
	takeBack()
	assertLocked(t, l, from, time.Minute)
}

func TestLimiter_RefusedAttempts_DoNotCount(t *testing.T) {
	l, now := limiterAt()
	locked, other := client("10.0.0.1:5000", "203.0.113.1"), client("10.0.0.1:5000", "203.0.113.2")
	for range 5 {
		assertAllowed(t, l, locked)
	}
	for range 100 {
		*now = now.Add(100 * time.Millisecond)
		_, retryAfter := l.count(locked)
		assert.NotZero(t, retryAfter)
	}
	assertAllowed(t, l, other) // the proxy has not reached its limit
	*now = now.Add(50 * time.Second)
	assertAllowed(t, l, locked)
}

func TestLimiter_ForgedHeaders_AreLimitedByThePeer(t *testing.T) {
	l, now := limiterAt()
	forged := func(i int) []source { return client("192.168.1.9:5000", fmt.Sprintf("198.51.100.%d", i)) }
	for i := range 60 {
		assertAllowed(t, l, forged(i))
	}
	assertLocked(t, l, forged(60), time.Minute)
	assertAllowed(t, l, client("192.168.1.10:5000", "198.51.100.60"))
	*now = now.Add(time.Minute)
	assertAllowed(t, l, forged(60))
}

// The victim is connected directly, or through the real proxy.
func TestLimiter_ForgedHeader_LocksOutNobodyElse(t *testing.T) {
	l, _ := limiterAt()
	for range 5 {
		assertAllowed(t, l, client("192.168.1.9:5000", "192.168.1.5"))
	}
	assertLocked(t, l, client("192.168.1.9:5000", "192.168.1.5"), time.Minute)
	assertAllowed(t, l, client("192.168.1.5:5000"))
	assertAllowed(t, l, client("192.168.1.1:5000", "192.168.1.5"))
}

// In a local network with IPv6 everybody has the same first half.
func TestLimiter_ForgedHeaderFromTheNetworkOfTheProxy_LocksOutNobodyElse(t *testing.T) {
	l, _ := limiterAt()
	forger, proxy := "[fd00::bad]:5000", "[fd00::2]:5000"
	for range 5 {
		assertAllowed(t, l, client(forger, "203.0.113.1"))
	}
	assertLocked(t, l, client(forger, "203.0.113.1"), time.Minute)
	assertAllowed(t, l, client(proxy, "203.0.113.1"))

	// All the addresses that one machine can take there have one limit.
	for i := range 54 {
		assertAllowed(t, l, client(fmt.Sprintf("[fd00::%x]:5000", 0x1000+i), fmt.Sprintf("198.51.100.%d", i)))
	}
	assertLocked(t, l, client("[fd00::1]:5000", "198.51.100.99"), time.Minute)
}

func TestLimiter_KeepsAtMost10000Sources(t *testing.T) {
	l, now := limiterAt()
	number := func(i int) []source { return client(fmt.Sprintf("[2001:db8:%x:%x::1]:5000", i>>16, i&0xffff)) }
	for i := range 10_100 {
		*now = now.Add(time.Millisecond)
		assertAllowed(t, l, number(i))
		require.LessOrEqual(t, len(l.times), 10_000)
	}
	assert.Len(t, l.times, 10_000, "those whose minute is not over stay as long as there is room")
	last := number(10_099)
	for range 4 {
		assertAllowed(t, l, last)
	}
	assertLocked(t, l, last, time.Minute)

}

func TestLimiter_ForgetsWhatNoLongerCounts(t *testing.T) {
	l, now := limiterAt()
	for i := range 100 {
		assertAllowed(t, l, client(fmt.Sprintf("203.0.113.%d:5000", i)))
	}
	*now = now.Add(time.Minute)
	assertAllowed(t, l, client("198.51.100.1:5000"))
	assert.Len(t, l.times, 1)
}

func TestSourcesOf(t *testing.T) {
	const (
		direct  = iota // the peer is the client, and a header does not matter
		local          // the peer is the client, but it could have been a proxy
		proxied        // the peer is a proxy for 203.0.113.7
	)
	for name, tc := range map[string]struct {
		peer         string
		forwardedFor []string
		want         int
	}{
		"public peer":                       {"198.51.100.1:5000", []string{"203.0.113.7"}, direct},
		"public IPv6 peer":                  {"[2001:db8::1]:5000", []string{"203.0.113.7"}, direct},
		"shared address space is not local": {"100.64.0.1:5000", []string{"203.0.113.7"}, direct},
		"loopback":                          {"127.0.0.1:5000", []string{"203.0.113.7"}, proxied},
		"IPv6 loopback":                     {"[::1]:5000", []string{"203.0.113.7"}, proxied},
		"10/8":                              {"10.1.2.3:5000", []string{"203.0.113.7"}, proxied},
		"172.16/12":                         {"172.18.0.1:5000", []string{"203.0.113.7"}, proxied},
		"192.168/16":                        {"192.168.0.1:5000", []string{"203.0.113.7"}, proxied},
		"IPv4 written as IPv6":              {"[::ffff:192.168.0.1]:5000", []string{"203.0.113.7"}, proxied},
		"private IPv6":                      {"[fd00::1]:5000", []string{"203.0.113.7"}, proxied},
		"link-local with zone":              {"[fe80::1%eth0]:5000", []string{"203.0.113.7"}, proxied},
		"last of a list":                    {"127.0.0.1:5000", []string{"192.0.2.1, 192.0.2.2,203.0.113.7 "}, proxied},
		"last of several headers":           {"127.0.0.1:5000", []string{"192.0.2.1", "192.0.2.2, 203.0.113.7"}, proxied},
		"with a port":                       {"127.0.0.1:5000", []string{"203.0.113.7:61000"}, proxied},
		"mapped into IPv6":                  {"127.0.0.1:5000", []string{"::ffff:203.0.113.7"}, proxied},
		"no header":                         {"127.0.0.1:5000", nil, local},
		"not an address":                    {"127.0.0.1:5000", []string{"203.0.113.7, unknown"}, local},
		"empty":                             {"127.0.0.1:5000", []string{"203.0.113.7,"}, local},
	} {
		t.Run(name, func(t *testing.T) {
			addr := parseAddr(tc.peer)
			peer := networkOf(addr)
			want := map[int][]source{
				direct:  {{client: peer}},
				local:   {{client: peer}, {proxy: peer}},
				proxied: {{client: netip.MustParsePrefix("203.0.113.7/32"), proxy: netip.PrefixFrom(addr, addr.BitLen())}, {proxy: peer}},
			}[tc.want]
			assert.Equal(t, want, client(tc.peer, tc.forwardedFor...))
		})
	}
}

func TestSourcesOf_IPv6_FirstHalfOfTheAddressCounts(t *testing.T) {
	assert.Equal(t, client("[2001:db8:1:2::1]:1"), client("[2001:db8:1:2:ffff::9]:2"))
	assert.NotEqual(t, client("[2001:db8:1:2::1]:1"), client("[2001:db8:1:3::1]:1"))
	assert.Equal(t, client("[::1]:1", "2001:db8:1:2::1"), client("[::1]:1", "[2001:db8:1:2:3::]:80"))
	assert.NotEqual(t, client("203.0.113.1:1"), client("203.0.113.2:1"))
	// All of IPv4 has the same first half when it is written as IPv6.
	assert.NotEqual(t, client("[::ffff:203.0.113.1]:1"), client("[::ffff:203.0.113.2]:1"))
}
