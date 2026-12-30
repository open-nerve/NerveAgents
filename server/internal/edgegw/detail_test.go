package edgegw

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func detailFixture(t *testing.T) (*Gateway, *conn, protocol.ToolDetailRead) {
	t.Helper()
	g := New(nil, Options{})
	c := newConn(g)
	c.machine = g.machine("m1")
	c.machine.active, c.machine.online = c, true
	c.queue = make(chan []byte, 1)
	c.readers = []protocol.ToolReaderCapability{
		{Driver: "codex", Version: "0.179.0", Format: 1, ItemType: "commandExecution", Runtime: "input_output", History: "input_output"},
	}
	t.Cleanup(func() { c.end(errStopping) })
	thread, native, item, kind := protocol.ToolIdentifier("thread"), protocol.ToolIdentifier("native"), protocol.ToolIdentifier("item"), protocol.ToolItemType("commandExecution")
	return g, c, protocol.ToolDetailRead{
		Type: "tool_detail_read", RequestID: "query", SessionID: "s", TurnID: "t", CallKey: "k", BindingVersion: 1, MachineID: "m1", ProjectID: "p", Cwd: "/project", Phase: "history",
		Ref: protocol.ToolRef{Driver: "codex", Format: 1, State: "confirmed", ScopeID: "scope", ThreadID: &thread, NativeTurnID: &native, ItemID: &item, ItemType: &kind, BindingVersion: 1},
	}
}

func TestToolDetail_FirstExactReplyOnOriginalConnection(t *testing.T) {
	g, c, read := detailFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	task, reason := g.BeginDetail(ctx, read)
	require.Empty(t, reason)
	defer task.Close()
	missing := protocol.ToolReadFailure("not_found")
	reply := protocol.ToolDetailResult{Type: "tool_detail_result", RequestID: "query", SessionID: "s", TurnID: "t", CallKey: "k", BindingVersion: 1, Reason: &missing}
	c.detailResult(&reply) // not sent yet
	data := (<-c.details).frame(c)
	got, err := protocol.Decode[protocol.ToolDetailRead]("ToolDetailRead", data)
	require.NoError(t, err)
	assert.Positive(t, got.RemainingMs)
	assert.LessOrEqual(t, got.RemainingMs, 3000)
	other := newConn(g)
	other.detailResult(&reply)
	other.end(errOver)
	for _, change := range []func(*protocol.ToolDetailResult){
		func(m *protocol.ToolDetailResult) { m.CallKey = "k2" },
		func(m *protocol.ToolDetailResult) { m.TurnID = "t2" },
		func(m *protocol.ToolDetailResult) { m.SessionID = "s2" },
		func(m *protocol.ToolDetailResult) { m.BindingVersion++ },
		func(m *protocol.ToolDetailResult) { m.RequestID = "other" },
		func(m *protocol.ToolDetailResult) { m.Detail = &protocol.ToolDetail{Source: "runtime"} },
	} {
		invalid := reply
		change(&invalid)
		c.detailResult(&invalid)
	}
	assert.Empty(t, task.reply)
	c.detailResult(&reply)
	otherReply := reply
	stale := protocol.ToolReadFailure("stale")
	otherReply.Reason = &stale
	c.detailResult(&otherReply)
	answer, why := task.Wait()
	require.Empty(t, why)
	assert.Equal(t, &reply, answer)
	assert.Empty(t, task.reply)
	assert.True(t, task.Current())
	c.end(errReplaced)
	assert.False(t, task.Current())
	task.Close()
	assert.Empty(t, c.waiters)
}

func TestToolDetail_QueueCancelBusyAndIndependentControl(t *testing.T) {
	g, c, read := detailFixture(t)
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	pending, reason := g.BeginDetail(ctx, read)
	require.Empty(t, reason)
	cancel()
	assert.Empty(t, (<-c.details).frame(c))
	_, reason = pending.Wait()
	assert.Equal(t, protocol.ToolReadFailureCancelled, reason)
	pending.Close()
	assert.Empty(t, c.details)
	assert.Empty(t, c.waiters)

	first, reason := g.BeginDetail(t.Context(), read)
	require.Empty(t, reason)
	assert.NotEmpty(t, (<-c.details).frame(c))
	read.RequestID = "second"
	second, reason := g.BeginDetail(t.Context(), read)
	require.Empty(t, reason)
	read.RequestID = "third"
	_, reason = g.BeginDetail(t.Context(), read)
	assert.Equal(t, protocol.ToolReadFailureBusy, reason)
	first.Close()
	second.Close()
	assert.Empty(t, c.waiters)
	assert.Empty(t, (<-c.details).frame(c))
	frame := (<-c.details).frame(c)
	stop, err := protocol.Decode[protocol.ToolDetailCancel]("ToolDetailCancel", frame)
	require.NoError(t, err)
	assert.Equal(t, protocol.ToolIdentifier("query"), stop.RequestID)
	assert.Equal(t, 1, stop.BindingVersion)

	for range cap(c.details) {
		task, reason := g.BeginDetail(t.Context(), read)
		require.Empty(t, reason)
		task.Close()
	}
	_, reason = g.BeginDetail(t.Context(), read)
	assert.Equal(t, protocol.ToolReadFailureBusy, reason)
	assert.Empty(t, c.waiters)
	assert.NoError(t, g.Send("m1", &protocol.RecordsAck{Type: "records_ack", SessionID: "s", AckedSeq: 1}))
	assert.False(t, c.ended())
	assert.Len(t, c.queue, 1)
}

func TestToolDetail_CurrentCapabilitiesAndDeadline(t *testing.T) {
	g, c, read := detailFixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 0)
	defer cancel()
	_, why := g.BeginDetail(ctx, read)
	assert.Equal(t, protocol.ToolReadFailureTimeout, why)
	c.readers[0].History = "unsupported"
	_, why = g.BeginDetail(t.Context(), read)
	assert.Equal(t, protocol.ToolReadFailureUnsupported, why)
	read.Phase = "runtime"
	task, why := g.BeginDetail(t.Context(), read)
	require.Empty(t, why)
	c.readers = nil
	assert.Empty(t, (<-c.details).frame(c))
	_, why = task.Wait()
	assert.Equal(t, protocol.ToolReadFailureUnsupported, why)
	task.Close()
	c.end(errReplaced)
	_, why = g.BeginDetail(t.Context(), read)
	assert.Equal(t, protocol.ToolReadFailureOffline, why)
	assert.Empty(t, c.waiters)
}

func TestToolDetail_ReaderChangeInvalidatesInFlightAnswer(t *testing.T) {
	g, c, read := detailFixture(t)
	task, why := g.BeginDetail(t.Context(), read)
	require.Empty(t, why)
	defer task.Close()
	require.NotEmpty(t, (<-c.details).frame(c))
	c.readers[0].Version = "0.180.0"
	require.False(t, task.Current())
}

func TestToolDetail_HistoryReplyRequiresReaderSupport(t *testing.T) {
	g, c, read := detailFixture(t)
	read.Phase = "runtime"
	c.readers[0].History = "unsupported"
	task, why := g.BeginDetail(t.Context(), read)
	require.Empty(t, why)
	defer task.Close()
	require.NotEmpty(t, (<-c.details).frame(c))
	c.detailResult(&protocol.ToolDetailResult{Type: "tool_detail_result", RequestID: read.RequestID, SessionID: read.SessionID, TurnID: read.TurnID, CallKey: read.CallKey, BindingVersion: read.BindingVersion, OK: true, Detail: &protocol.ToolDetail{Source: "history"}})
	result, why := task.Wait()
	require.Nil(t, result)
	require.Equal(t, protocol.ToolReadFailureUnsupported, why)
}

func TestToolDetail_DroppedCapabilityCannotRestorePendingRead(t *testing.T) {
	g, c, read := detailFixture(t)
	task, why := g.BeginDetail(t.Context(), read)
	require.Empty(t, why)
	defer task.Close()
	require.NotEmpty(t, (<-c.details).frame(c))
	available := c.readers
	ctx := context.WithValue(t.Context(), connectionKey{}, c.id)
	g.SetReaders(ctx, "m1", nil)
	g.SetReaders(ctx, "m1", available)
	require.False(t, task.Current())
	require.Empty(t, c.waiters)
	result, why := task.Wait()
	require.Nil(t, result)
	require.Equal(t, protocol.ToolReadFailureUnsupported, why)
	require.Len(t, c.details, 1)
	cancel, err := protocol.Decode[protocol.ToolDetailCancel]("ToolDetailCancel", (<-c.details).frame(c))
	require.NoError(t, err)
	assert.Equal(t, read.RequestID, cancel.RequestID)
}
