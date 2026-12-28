// Package names holds the rule for the names of machines, projects and sessions.
package names

import (
	"fmt"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

// MaxLength is the length of the longest name, in Unicode code points.
const MaxLength = 200

// Check returns name without the white space around it, which is what gets
// stored. A name that is empty then, longer than MaxLength or has a control
// character is refused as invalid_request.
func Check(name string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" || utf8.RuneCountInString(name) > MaxLength || strings.ContainsFunc(name, unicode.IsControl) {
		message := fmt.Sprintf("a name has 1 to %d characters and no control characters", MaxLength)
		return "", apierr.New(protocol.ErrorCodeInvalidRequest, message)
	}
	return name, nil
}

// Fit makes a name out of a text that cannot be refused, such as the host name
// of a machine: without control characters, and cut to MaxLength. It returns ""
// if nothing is left.
func Fit(text string) string {
	text = strings.TrimSpace(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return -1
		}
		return r
	}, text))
	if runes := []rune(text); len(runes) > MaxLength {
		text = strings.TrimSpace(string(runes[:MaxLength]))
	}
	return text
}
