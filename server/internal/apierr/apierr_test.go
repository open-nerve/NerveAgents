package apierr_test

import (
	"errors"
	"fmt"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestError_KeepsTheDetailOfTheProtocol(t *testing.T) {
	option := protocol.OptionIDModel
	detail := protocol.ErrorDetail{Code: protocol.ErrorCodeOptionInvalid, Message: "no such model", Option: &option}
	assert.Equal(t, detail, apierr.FromDetail(detail).Detail())

	assert.Equal(t,
		protocol.ErrorDetail{Code: protocol.ErrorCodeMachineOffline, Message: "the machine is offline"},
		apierr.New(protocol.ErrorCodeMachineOffline, "the machine is offline").Detail())
}

// Errors end up in the log, and the message of one that comes from a machine
// may name a directory.
func TestError_TextIsTheCodeOnly(t *testing.T) {
	err := fmt.Errorf("add the project: %w", apierr.FromDetail(protocol.ErrorDetail{
		Code: protocol.ErrorCodeDirNotFound, Message: "/srv/secret-project does not exist",
	}))
	assert.EqualError(t, err, "add the project: dir_not_found")

	var found *apierr.Error
	require.True(t, errors.As(err, &found))
	assert.Equal(t, protocol.ErrorCodeDirNotFound, found.Code)
}
