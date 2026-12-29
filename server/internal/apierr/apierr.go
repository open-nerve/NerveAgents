// Package apierr holds the errors that are meant for the user: each has one of
// the codes that the web page has a text for.
package apierr

import "github.com/open-nerve/nerveagents/server/internal/protocol"

// Error is why something that the user asked for was not done.
type Error struct {
	Code    protocol.ErrorCode
	Message string             // for people who read the raw answer, in English
	Option  *protocol.OptionID // only with option_invalid: which option
}

// New returns an Error without an option.
func New(code protocol.ErrorCode, message string) *Error {
	return &Error{Code: code, Message: message}
}

// OutcomeUnknown is for a request that may have been carried out or not. The text does not
// say why, as whoever repeats the request has to get the same answer, and the server may
// have forgotten the reason by then. The log has it.
func OutcomeUnknown() *Error {
	return New(protocol.ErrorCodeCommandResultUnknown, "the server cannot tell whether this request was carried out")
}

// MachineNotFound is the error for a machine that does not exist, or is being
// removed.
func MachineNotFound() *Error { return New(protocol.ErrorCodeMachineNotFound, "machine not found") }

// ProjectNotFound is the error for a project that does not exist, or is being
// removed.
func ProjectNotFound() *Error { return New(protocol.ErrorCodeProjectNotFound, "project not found") }

// SessionNotFound is the error for a session that does not exist, or is removed.
func SessionNotFound() *Error { return New(protocol.ErrorCodeSessionNotFound, "session not found") }

// FromDetail returns the Error for what a machine reported.
func FromDetail(d protocol.ErrorDetail) *Error {
	return &Error{Code: d.Code, Message: d.Message, Option: d.Option}
}

// Error returns the code only. Errors get into the log, and the message of a
// machine may contain what must not be there, such as the name of a directory.
func (e *Error) Error() string { return string(e.Code) }

// Detail returns the error the way the protocol writes it.
func (e *Error) Detail() protocol.ErrorDetail {
	return protocol.ErrorDetail{Code: e.Code, Message: e.Message, Option: e.Option}
}
