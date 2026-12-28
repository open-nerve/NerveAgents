package auth

import (
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
)

const (
	failureWindow = time.Minute // also how long a source stays locked

	maxFailures      = 5  // of one source within the window
	maxProxyFailures = 60 // of everybody behind one proxy together

	maxSources = 10_000
)

// source is where wrong passwords come from. Of an IPv6 address only the first
// half counts, as one customer usually has all of the second half.
type source struct {
	device string       // a browser that has signed in before; then nothing else is set
	client netip.Prefix // not set: everybody behind the proxy together
	proxy  netip.Prefix // who says that it is this client; not set: the client itself
}

func (s source) limit() int {
	if s.proxy.IsValid() && !s.client.IsValid() {
		return maxProxyFailures
	}
	return maxFailures
}

// sourcesOf returns what a wrong password in the request counts for, judging by
// addresses: the client and, if there may be a proxy between us, that proxy.
func sourcesOf(r *http.Request) []source {
	peer := parseAddr(r.RemoteAddr)
	if !peer.IsLoopback() && !peer.IsPrivate() && !peer.IsLinkLocalUnicast() {
		return []source{{client: networkOf(peer)}}
	}
	everybody := source{proxy: networkOf(peer)}
	// Only the last entry is from the proxy next to us; whoever sent the
	// request can put anything before it. Somebody in the local network can
	// pretend to be a proxy. Because of the limit for proxies this does not help
	// to guess, and because clients are told apart by who names them it does not
	// lock out the same client behind the real proxy. For that the whole address
	// counts: with IPv6, all of a local network has the same first half.
	if values := r.Header.Values("X-Forwarded-For"); len(values) > 0 {
		last := values[len(values)-1]
		last = last[strings.LastIndexByte(last, ',')+1:]
		if client := parseAddr(strings.TrimSpace(last)); client.IsValid() {
			return []source{{client: networkOf(client), proxy: netip.PrefixFrom(peer, peer.BitLen())}, everybody}
		}
	}
	return []source{{client: networkOf(peer)}, everybody}
}

// parseAddr reads an address with or without a port. The result is not valid if
// text is neither.
func parseAddr(text string) netip.Addr {
	addr, err := netip.ParseAddr(text)
	if err != nil {
		withPort, _ := netip.ParseAddrPort(text) // not valid after an error
		addr = withPort.Addr()
	}
	return addr.Unmap().WithZone("")
}

func networkOf(addr netip.Addr) netip.Prefix {
	bits := 64
	if addr.Is4() {
		bits = 32
	}
	network, _ := addr.Prefix(bits) // the zero value for an address that is not valid
	return network
}

// limiter counts wrong passwords in memory. A source that has reached its limit
// is locked for a minute after its last failure, even for the right password.
type limiter struct {
	now func() time.Time

	mu    sync.Mutex
	times map[source][]time.Time // of the failures that count, oldest first
	swept time.Time              // when those that no longer count were last removed
}

func newLimiter(now func() time.Time) *limiter {
	return &limiter{now: now, times: map[source][]time.Time{}, swept: now()}
}

// count counts a failure for each of the sources before the password is
// checked, so that attempts at the same time cannot get past the limit. If the
// password was not wrong, the caller has to call takeBack. If one of the sources
// is locked, nothing is counted, and retryAfter is how much longer that lasts.
func (l *limiter) count(sources []source) (takeBack func(), retryAfter time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	for _, s := range sources {
		if times := stillCounting(s, l.times[s], now); len(times) >= s.limit() {
			retryAfter = max(retryAfter, times[len(times)-1].Add(failureWindow).Sub(now))
		}
	}
	if retryAfter > 0 {
		return nil, retryAfter
	}

	if now.Sub(l.swept) >= failureWindow {
		l.sweep(now)
	}
	for _, s := range sources {
		if _, known := l.times[s]; !known && len(l.times) >= maxSources {
			l.makeRoom(now)
		}
		l.times[s] = append(stillCounting(s, l.times[s], now), now)
	}
	return func() {
		l.mu.Lock()
		defer l.mu.Unlock()
		for _, s := range sources {
			if i := slices.Index(l.times[s], now); i >= 0 {
				l.times[s] = slices.Delete(l.times[s], i, i+1)
			}
			if len(l.times[s]) == 0 {
				delete(l.times, s)
			}
		}
	}, 0
}

// stillCounting returns those of the times of s that matter now.
func stillCounting(s source, times []time.Time, now time.Time) []time.Time {
	over := func(t time.Time) bool { return !t.Add(failureWindow).After(now) }
	if n := len(times); n >= s.limit() {
		// Locked: all of them count until the last one is over.
		if over(times[n-1]) {
			return nil
		}
		return times
	}
	for len(times) > 0 && over(times[0]) {
		times = times[1:]
	}
	return times
}

// sweep removes the sources of which nothing counts any more.
func (l *limiter) sweep(now time.Time) {
	l.swept = now
	for s, times := range l.times {
		if len(stillCounting(s, times, now)) == 0 {
			delete(l.times, s)
		}
	}
}

// makeRoom is for when the memory is full. If all of it still counts, the source
// that has been quiet for the longest time is forgotten. Refusing new sources
// instead would let whoever has that many addresses lock everybody out.
func (l *limiter) makeRoom(now time.Time) {
	l.sweep(now)
	if len(l.times) < maxSources {
		return
	}
	var (
		quietest source
		last     time.Time
	)
	for s, times := range l.times {
		if t := times[len(times)-1]; last.IsZero() || t.Before(last) {
			quietest, last = s, t
		}
	}
	delete(l.times, quietest)
}
