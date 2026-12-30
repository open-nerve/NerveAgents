package sessions

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestToolDetail_LimitsRevocationAndReclamation(t *testing.T) {
	now := time.Now()
	d := newDetails(nil, nil, func() time.Time { return now })
	first, why := d.begin(t.Context(), "login", "s1")
	require.Empty(t, why)
	second, why := d.begin(t.Context(), "login", "s2")
	require.Empty(t, why)
	_, why = d.begin(t.Context(), "login", "s3")
	require.Equal(t, "busy", string(why))
	d.Revoke([]string{"other"})
	assert.NoError(t, first.ctx.Err())
	d.Revoke([]string{"login"})
	assert.ErrorIs(t, first.ctx.Err(), context.Canceled)
	assert.ErrorIs(t, second.ctx.Err(), context.Canceled)
	d.end(first)
	d.end(second)
	assert.Empty(t, d.waiters)
	for range 8 {
		q, reason := d.begin(t.Context(), "temp", "s")
		require.Empty(t, reason)
		d.end(q)
	}
	_, why = d.begin(t.Context(), "temp", "s")
	assert.Equal(t, "busy", string(why))
	now = now.Add(time.Second / 2)
	q, why := d.begin(t.Context(), "temp", "s")
	require.Empty(t, why)
	d.end(q)
	now = now.Add(time.Minute)
	for i := range 32 {
		_, why = d.begin(t.Context(), fmt.Sprint(i), "s")
		require.Empty(t, why)
	}
	assert.Len(t, d.buckets, 32)
	_, why = d.begin(t.Context(), "another", "s")
	assert.Equal(t, "busy", string(why))
	d.Stop()
	assert.Empty(t, d.waiters)
	assert.Empty(t, d.buckets)
	_, why = d.begin(t.Context(), "other", "s")
	assert.Equal(t, "cancelled", string(why))
}

func TestToolDetail_InvalidateOnlyOwnCall(t *testing.T) {
	d := newDetails(nil, nil, time.Now)
	a, _ := d.begin(t.Context(), "login", "s")
	b, _ := d.begin(t.Context(), "login", "s")
	d.bind(a, "p", 7)
	d.bind(b, "p", 9)
	d.invalidate("s", []int64{7}, "ambiguous")
	assert.ErrorIs(t, a.ctx.Err(), context.Canceled)
	assert.NoError(t, b.ctx.Err())
	d.removeSession("other")
	assert.NoError(t, b.ctx.Err())
	d.removeProject("p")
	assert.ErrorIs(t, b.ctx.Err(), context.Canceled)
	d.end(a)
	d.end(b)
	assert.Empty(t, d.waiters)
}

func TestToolDetail_RateLimitKeepsBoundedLoginState(t *testing.T) {
	now := time.Now()
	d := newDetails(nil, nil, func() time.Time { return now })
	for i := range 1024 {
		q, why := d.begin(t.Context(), fmt.Sprint(i), "s")
		require.Empty(t, why)
		d.end(q)
	}
	_, why := d.begin(t.Context(), "next", "s")
	require.Equal(t, "busy", string(why))
	require.Len(t, d.buckets, 1024)
	now = now.Add(time.Second)
	q, why := d.begin(t.Context(), "next", "s")
	require.Empty(t, why)
	d.end(q)
	require.Len(t, d.buckets, 1)
	d.Revoke([]string{"next"})
	require.Empty(t, d.buckets)
}
