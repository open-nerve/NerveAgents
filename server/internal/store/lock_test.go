package store

import (
	"context"
	"sync"
	"testing"
	"testing/synctest"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSessionLocks_OneHolderAtATime_AndNothingStaysBehind(t *testing.T) {
	var (
		locks sessionLocks
		wg    sync.WaitGroup
		turns = map[string]*int{"a": new(int), "b": new(int)}
	)
	for id, count := range turns {
		for range 50 {
			wg.Go(func() {
				unlock, err := locks.lock(context.Background(), id)
				if assert.NoError(t, err) {
					*count++ // the race detector sees it if two hold the lock
					unlock()
				}
			})
		}
	}
	wg.Wait()
	assert.Equal(t, 50, *turns["a"])
	assert.Equal(t, 50, *turns["b"])
	assert.Empty(t, locks.entries)
}

func TestSessionLocks_FirstComeFirstServed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var (
			locks sessionLocks
			order []int
		)
		unlock, err := locks.lock(t.Context(), "a")
		require.NoError(t, err)
		for i := range 10 {
			go func() {
				unlock, err := locks.lock(t.Context(), "a")
				if assert.NoError(t, err) {
					order = append(order, i)
					unlock()
				}
			}()
			synctest.Wait() // until it waits for the lock
		}
		unlock()
		synctest.Wait()
		assert.Equal(t, []int{0, 1, 2, 3, 4, 5, 6, 7, 8, 9}, order)
	})
}

func TestSessionLocks_CancelledWhileWaiting_ReturnsAtOnceAndLeavesTheLockAlone(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var locks sessionLocks
		unlock, err := locks.lock(t.Context(), "a")
		require.NoError(t, err)

		ctx, cancel := context.WithCancel(t.Context())
		var waited error
		go func() { _, waited = locks.lock(ctx, "a") }()
		synctest.Wait()
		require.NoError(t, waited)
		cancel()
		synctest.Wait()
		require.ErrorIs(t, waited, context.Canceled)

		// The holder still has the lock, and the next one gets it afterwards.
		entered := false
		go func() {
			next, err := locks.lock(t.Context(), "a")
			if assert.NoError(t, err) {
				entered = true
				next()
			}
		}()
		synctest.Wait()
		assert.False(t, entered)
		unlock()
		synctest.Wait()
		assert.True(t, entered)
		assert.Empty(t, locks.entries)
	})
}
