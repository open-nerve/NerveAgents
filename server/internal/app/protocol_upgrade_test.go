//go:build integration

package app

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/testutil"
)

func (m *machine) legacyHello(credential string) *protocol.HelloRejected {
	m.c.t.Helper()
	old := testutil.DialEdge(m.c.t, m.c.url("/edge/ws"))
	defer old.Close()
	old.Send(&protocol.Hello{Type: "hello", MachineID: m.id, Credential: credential, ProtocolVersion: 1, EdgeVersion: "0.1.0"})
	return testutil.Expect[*protocol.HelloRejected](old)
}

func TestProtocolUpgrade_OnlyAuthenticatedMismatchesBlockThatMachine(t *testing.T) {
	s := readingSite(t, "succeeded")
	b, old := s.browser, s.m
	second := s.addMachine(b)
	state := func(m *machine) protocol.Machine {
		return testutil.Decode[protocol.Machine](t, b.Send("GET", "/machines/"+m.id, ""))
	}
	// The same unverified version can neither label a new machine as old
	// nor replace what an online machine has reported.
	for _, m := range []*machine{second, old} {
		rejected := m.legacyHello(m.credential + "x")
		require.Equal(t, protocol.HelloRejectedReasonCredentialInvalid, rejected.Reason)
		assert.Nil(t, rejected.RequiredProtocolVersion)
	}
	assert.Equal(t, protocol.MachineStateOffline, state(second).Status)
	assert.Nil(t, state(second).EdgeVersion)
	assert.Equal(t, protocol.MachineStateOnline, state(old).Status)
	assert.Equal(t, ptr("test"), state(old).EdgeVersion)

	// One machine awaits an approval. Its other session could take a new
	// prompt, were it online. Both remain readable after a downgrade.
	idle := s.newSession(b, s.Text("SELECT project_id FROM session WHERE id=$1", s.session))
	old.reported(s.session, tracked(record(t, 4, s.turn, "approval_requested", protocol.ApprovalRequestedBody{
		ApprovalID: "ask", ToolKind: "execute", Title: "ask", Detail: protocol.ApprovalDetail{},
		Options: []protocol.ApprovalOption{{OptionID: "yes", Kind: "allow_once", Label: "Yes"}},
	})))
	path := "/sessions/" + s.session
	history := func() protocol.HistoryPage {
		return testutil.Decode[protocol.HistoryPage](t, b.Send("GET", path+"/records?view=2", ""))
	}
	before := history()
	require.Len(t, before.Records, 2)
	require.Equal(t, "segment", before.Records[1].Kind)
	old.disconnect()
	rejected := old.legacyHello(old.credential)
	require.Equal(t, protocol.HelloRejectedReasonProtocolMismatch, rejected.Reason)
	assert.Equal(t, ptr(protocol.Version), rejected.RequiredProtocolVersion)
	assert.Equal(t, protocol.MachineStateNeedsUpgrade, state(old).Status)
	assert.Equal(t, ptr("0.1.0"), state(old).EdgeVersion)
	assert.Equal(t, before, history())
	commands := s.Number("SELECT count(*) FROM command")
	testutil.RequireError(t, b.Send("POST", "/sessions/"+idle+"/prompt", `{"text":"go"}`), http.StatusConflict, protocol.ErrorCodeMachineOffline)
	answer := protocol.AnswerApprovalRequestV2{View: 2, Epoch: before.Epoch, ExpectedTurnID: s.turn, OptionID: "yes"}
	testutil.RequireError(t, b.Send("POST", path+"/approvals/ask/answer?view=2", string(encode(t, answer))), http.StatusConflict, protocol.ErrorCodeMachineOffline)
	res := s.post(t.Context(), s.path, s.body, nil)
	assert.Equal(t, ptr(protocol.ToolReadFailureUpgradeRequired), testutil.Decode[protocol.ToolDetailResponse](t, res).Reason)
	assert.Equal(t, commands, s.Number("SELECT count(*) FROM command"))

	second.connect()
	second.settle(protocol.CommandsState{})
	live := second.addSession(b)
	turn, cmd := second.prompt(b, live)
	second.done(cmd, protocol.PromptResult{NativeSessionID: "second"})
	second.reported(live, tracking(t, turn), tracked(turnEnd(t, 2, turn)))
	assert.Equal(t, protocol.MachineStateOnline, state(second).Status)
	assert.Equal(t, protocol.MachineStateNeedsUpgrade, state(old).Status)
	require.Empty(t, old.connect())
	old.settle(protocol.CommandsState{})
	assert.Equal(t, protocol.MachineStateOnline, state(old).Status)
	assert.Equal(t, before, history())
	old.prompt(b, idle)
}

func TestProtocolUpgrade_OldConnectionCannotDisplaceAnAcceptedNewOne(t *testing.T) {
	s := readingSite(t, "succeeded")
	rejected := s.m.legacyHello(s.m.credential)
	require.Equal(t, protocol.HelloRejectedReasonProtocolMismatch, rejected.Reason)
	machine := func() protocol.Machine {
		return testutil.Decode[protocol.Machine](t, s.browser.Send("GET", "/machines/"+s.m.id, ""))
	}
	assert.Equal(t, protocol.MachineStateOnline, machine().Status)
	require.Equal(t, ptr("test"), machine().EdgeVersion)
	read, answer := s.ask(t.Context())
	s.m.Send(detailReply(read))
	res := testutil.Receive(t, "detail from current connection", answer)
	assert.True(t, testutil.Decode[protocol.ToolDetailResponse](t, res).OK)
	s.m.disconnect()
	assert.Equal(t, protocol.MachineStateNeedsUpgrade, machine().Status)
	assert.Equal(t, ptr("0.1.0"), machine().EdgeVersion)
}
