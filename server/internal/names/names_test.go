package names_test

import (
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/apierr"
	"github.com/open-nerve/nerveagents/server/internal/names"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestCheck_TrimsAndKeeps(t *testing.T) {
	for given, want := range map[string]string{
		"a":                                  "a",
		"  build box \t\n":                   "build box",
		"　构建机　":                              "构建机", // the space of CJK texts is white space too
		strings.Repeat("机", 200):             strings.Repeat("机", 200),
		strings.Repeat("🙂", 200):             strings.Repeat("🙂", 200),
		" " + strings.Repeat("a", 200) + " ": strings.Repeat("a", 200),
	} {
		got, err := names.Check(given)
		require.NoError(t, err, "%q", given)
		assert.Equal(t, want, got)
	}
}

func TestCheck_Refuses(t *testing.T) {
	for _, given := range []string{
		"", " ", "\t\n ", "　",
		strings.Repeat("a", 201), strings.Repeat("机", 201),
		"a\nb", "a\tb", "a\x00b", "a\x1bb", "a\x7fb", "a\u0085b",
	} {
		got, err := names.Check(given)
		var refused *apierr.Error
		require.ErrorAs(t, err, &refused, "%q", given)
		assert.Equal(t, protocol.ErrorCodeInvalidRequest, refused.Code)
		assert.Empty(t, got)
	}
}

func TestFit_CleansWhatCannotBeRefused(t *testing.T) {
	for given, want := range map[string]string{
		"build-box":                                "build-box",
		" \tbuild\nbox\x1b ":                       "buildbox",
		strings.Repeat("机", 201):                   strings.Repeat("机", 200),
		strings.Repeat("a", 199) + " bc":           strings.Repeat("a", 199),
		"\x01" + strings.Repeat("a", 200) + "\x02": strings.Repeat("a", 200),
		" \n\x00 ":                                 "",
		"":                                         "",
	} {
		assert.Equal(t, want, names.Fit(given), "%q", given)
	}
}
