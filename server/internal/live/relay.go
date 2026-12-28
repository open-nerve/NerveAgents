// Package live carries live content, such as text while it is being written, through
// Redis: from the server that a machine is connected to, to all servers, as the pages
// that watch can be connected to another one. Nothing else goes this way. Live content
// is never stored, and may get lost: soon after it comes the record, which is complete.
package live

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// One channel is enough for all sessions: only what somebody watches is published,
// and nearly always there is only one server.
const channel = "nerveagents:live"

// What may wait for Redis, on its way there.
const (
	maxWaiting      = 256
	maxWaitingBytes = 16 << 20
)

type limits struct {
	sendTime time.Duration // for Redis to take one message
	quiet    time.Duration // after so long without a message, Redis is asked for a sign of life, which has as long again

	minPause, maxPause time.Duration // before the next attempt to subscribe
	after              func(time.Duration) <-chan time.Time
}

func defaults() limits {
	return limits{
		sendTime: 2 * time.Second, quiet: 10 * time.Second,
		minPause: 100 * time.Millisecond, maxPause: 10 * time.Second, after: time.After,
	}
}

// Relay publishes live content, and delivers what has been published, by itself too.
//
// While it is not subscribed, it publishes nothing: Redis does not answer then, or
// has only just come back.
type Relay struct {
	client  *redis.Client
	deliver func(*protocol.LivePush)
	limits  limits

	ctx     context.Context // ends with Close
	cancel  context.CancelFunc
	running sync.WaitGroup

	queue   chan []byte  // encoded, and not published yet
	waiting atomic.Int64 // the bytes in it

	mu         sync.Mutex
	subscribed context.Context // ends with the subscription; nil before the first one
	failing    bool            // the log says that Redis does not answer

	complained time.Time // when something invalid was last logged; only for the goroutine that listens
}

// New returns a Relay that calls deliver with everything that is published, in the
// order of each server, and one after the other. deliver must not wait for long, as
// meanwhile nothing else arrives, and must not call Close. The Relay uses client until
// Close has returned, and does not close it. The client needs ContextTimeoutEnabled.
//
// New does not wait for Redis, and does not need it.
func New(client *redis.Client, deliver func(*protocol.LivePush)) *Relay {
	return start(client, deliver, defaults())
}

func start(client *redis.Client, deliver func(*protocol.LivePush), l limits) *Relay {
	ctx, cancel := context.WithCancel(context.Background())
	r := &Relay{
		client: client, deliver: deliver, limits: l, ctx: ctx, cancel: cancel,
		queue: make(chan []byte, maxWaiting),
	}
	r.running.Go(r.listen)
	r.running.Go(r.send)
	return r
}

// Publish passes m on without waiting for anything. It is dropped if Redis does not
// answer, or if too much waits already. It may be called at any time by anybody, also
// after Close.
func (r *Relay) Publish(m *protocol.LivePush) {
	if r.subscription() == nil {
		return
	}
	data, err := protocol.Marshal(m)
	if err != nil {
		slog.Error("live content cannot be encoded", "error", err) // names only types
		return
	}
	size := int64(len(data))
	if r.waiting.Add(size) > maxWaitingBytes {
		r.waiting.Add(-size)
		return
	}
	select {
	case r.queue <- data:
	default:
		r.waiting.Add(-size)
	}
}

// Close ends everything and returns when nothing of it is left. If Redis has just
// fallen silent, that takes a few seconds. The error is always nil.
func (r *Relay) Close() error {
	r.cancel()
	r.running.Wait()
	return nil
}

// send publishes what is in the queue.
func (r *Relay) send() {
	for {
		select {
		case <-r.ctx.Done():
			return
		case data := <-r.queue:
			r.waiting.Add(-int64(len(data)))
			// Whatever has waited for a subscription that is over is outdated.
			if subscribed := r.subscription(); subscribed != nil {
				r.report(subscribed, r.publish(subscribed, data))
			}
		}
	}
}

func (r *Relay) publish(ctx context.Context, data []byte) error {
	ctx, cancel := context.WithTimeout(ctx, r.limits.sendTime)
	defer cancel()
	return r.client.Publish(ctx, channel, data).Err()
}

// listen keeps the Relay subscribed.
func (r *Relay) listen() {
	pause := r.limits.minPause
	for {
		lasted, err := r.follow()
		if r.ctx.Err() != nil {
			return
		}
		r.report(r.ctx, err)
		if lasted > r.limits.maxPause {
			pause = r.limits.minPause // otherwise one that breaks at once would be tried for ever without a pause
		}
		select {
		case <-r.limits.after(pause):
		case <-r.ctx.Done():
			return
		}
		pause = min(2*pause, r.limits.maxPause)
	}
}

// follow subscribes, and delivers what arrives until that fails. It returns how long
// the subscription has lasted.
func (r *Relay) follow() (lasted time.Duration, err error) {
	// Given the channel here, it would keep to itself that Redis is not there.
	subscription := r.client.Subscribe(r.ctx)
	defer func() { _ = subscription.Close() }()
	// The library does not look at the context while it waits for a message.
	defer context.AfterFunc(r.ctx, func() { _ = subscription.Close() })()
	if err := subscription.Subscribe(r.ctx, channel); err != nil {
		return 0, fmt.Errorf("subscribe: %w", err)
	}
	if _, err := subscription.ReceiveTimeout(r.ctx, r.limits.quiet); err != nil { // that it is done
		return 0, fmt.Errorf("subscribe: %w", err)
	}

	ctx, cancel := context.WithCancel(r.ctx)
	defer cancel()
	r.setSubscription(ctx)
	r.report(ctx, nil)
	began := time.Now()
	for asked := false; ; {
		message, err := subscription.ReceiveTimeout(r.ctx, r.limits.quiet)
		var silence net.Error
		switch {
		case err == nil:
			asked = false
			if message, ok := message.(*redis.Message); ok {
				r.receive(message.Payload)
			}
		case errors.As(err, &silence) && silence.Timeout() && !asked:
			asked = true
			if err := subscription.Ping(r.ctx); err != nil {
				return time.Since(began), fmt.Errorf("ask for a sign of life: %w", err)
			}
		default:
			return time.Since(began), fmt.Errorf("receive: %w", err)
		}
	}
}

// receive checks what has arrived: another program can write to the same channel.
func (r *Relay) receive(payload string) {
	m, err := protocol.Decode[protocol.LivePush]("LivePush", []byte(payload))
	if err == nil {
		r.deliver(&m)
		return
	}
	if r.complained.IsZero() || time.Since(r.complained) > time.Minute {
		r.complained = time.Now()
		slog.Warn("something in redis is not live content", "channel", channel, "size", len(payload), "reason", err)
	}
}

func (r *Relay) setSubscription(ctx context.Context) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.subscribed = ctx
}

// subscription returns what ends with the subscription that there is, or nil.
func (r *Relay) subscription() context.Context {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.subscribed == nil || r.subscribed.Err() != nil {
		return nil
	}
	return r.subscribed
}

// report logs that Redis stops answering, and that it is back, but not each failure.
// What came of something that began under ctx does not count once that has ended.
func (r *Relay) report(ctx context.Context, err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if ctx.Err() != nil || r.failing == (err != nil) {
		return
	}
	r.failing = err != nil
	if r.failing {
		slog.Warn("redis does not answer", "consequence", "pages show text only once it is complete", "error", reason(err))
	} else {
		slog.Info("redis answers again")
	}
}

// reason returns the text of err without what Redis says after the first word, the
// kind of the error: Redis may quote the command.
func reason(err error) string {
	var refused redis.Error
	if errors.As(err, &refused) {
		kind, _, _ := strings.Cut(refused.Error(), " ")
		return "refused by redis: " + kind
	}
	return err.Error()
}
