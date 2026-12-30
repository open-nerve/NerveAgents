package machines

import (
	"cmp"

	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
	"github.com/open-nerve/nerveagents/server/internal/push"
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

// Only this connection knows whether its driver can read details. Never
// recover a capability from the previous agent list, or combine the
// versions of two different agents. Refuse ambiguous announcements.
func reportedReaders(status *protocol.MachineStatus) []protocol.ToolReaderCapability {
	var version string
	found := false
	for _, agent := range status.Agents {
		if agent.Kind != "codex" {
			continue
		}
		if found || !agent.Installed || agent.Version == nil || agent.SignedIn != nil && !*agent.SignedIn {
			return nil
		}
		if agent.VerifiedVersion != nil && *agent.VerifiedVersion != *agent.Version {
			return nil
		}
		found, version = true, *agent.Version
	}
	if version == "" || names.Fit(version) != version {
		return nil
	}
	var readers []protocol.ToolReaderCapability
	seen := map[protocol.ToolItemType]bool{}
	for _, reader := range status.ToolReaders {
		if reader.Driver != "codex" || reader.Version != version || reader.Format != 1 || seen[reader.ItemType] {
			return nil
		}
		if push.Reader(reader.ItemType) == nil {
			return nil
		}
		seen[reader.ItemType] = true
		readers = append(readers, reader)
	}
	return readers
}

func (s *Service) withReaders(machine protocol.Machine) protocol.Machine {
	if machine.Status == protocol.MachineStateOnline && s.readers != nil {
		for _, reader := range s.readers.Readers(machine.ID) {
			if kind := push.Reader(reader.ItemType); kind != nil {
				machine.ToolReaders = append(machine.ToolReaders, protocol.ToolReader{Kind: *kind, Runtime: reader.Runtime, History: reader.History})
			}
		}
	}
	return machine
}
