package machines

import (
	"cmp"

	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// What stands for a text that has nothing that could be shown, where the
// definitions do not allow an empty one.
const (
	unnamed = "machine" // a host name, which also names the machine
	unknown = "unknown"
)

// Every text that a machine reports about itself goes through here before it is
// stored: cut and cleaned as names are, see names.Fit, and never refused. A
// refusal would end the connection, and the machine would report the same again.

func reportedOS(os protocol.MachineOS) protocol.MachineOS {
	return protocol.MachineOS{
		Hostname: cmp.Or(names.Fit(os.Hostname), unnamed),
		Platform: cmp.Or(names.Fit(os.Platform), unknown),
		Arch:     cmp.Or(names.Fit(os.Arch), unknown),
	}
}

// reportedAgents keeps the first entry of each kind, which bounds the list, and
// leaves out a text of which nothing is left. It returns a list also for none, as
// the column takes no null, nor do the pages.
func reportedAgents(agents []protocol.AgentStatus) []protocol.AgentStatus {
	fitted := []protocol.AgentStatus{}
	seen := map[protocol.AgentKind]bool{}
	for _, agent := range agents { // a copy of each: they are the caller's
		if seen[agent.Kind] {
			continue
		}
		seen[agent.Kind] = true
		for _, text := range []**string{&agent.Version, &agent.MinVersion, &agent.VerifiedVersion, &agent.Plan} {
			*text = reportedOptional(*text)
		}
		fitted = append(fitted, agent)
	}
	return fitted
}

func reportedOptional(text *string) *string {
	if text == nil {
		return nil
	}
	if fitted := names.Fit(*text); fitted != "" {
		return &fitted
	}
	return nil
}

func reportedVersion(version string) string { return cmp.Or(names.Fit(version), unknown) }
