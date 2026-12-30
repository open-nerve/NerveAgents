package protocol

import (
	_ "embed"
	"encoding/json"
	"regexp"
	"strings"
	"unicode/utf8"
)

//go:embed schema/tool-preview-block.json
var previewPolicy []byte

var blockedPreview = func() []*regexp.Regexp {
	var rules []string
	if err := json.Unmarshal(previewPolicy, &rules); err != nil {
		panic(err)
	}
	out := make([]*regexp.Regexp, len(rules))
	for i, rule := range rules {
		out[i] = regexp.MustCompile(rule)
	}
	return out
}()

var previewQuotes = strings.NewReplacer("'", "", "\"", "", "\\", "")

// SafeToolPreview applies the same conservative screen as the Edge before
// storage and on reads. Shape and length are checked by ToolSummary.
func SafeToolPreview(text string) bool {
	if !utf8.ValidString(text) || strings.TrimSpace(text) == "" {
		return false
	}
	folded := previewQuotes.Replace(strings.ToLower(text))
	for _, pattern := range blockedPreview {
		if pattern.MatchString(folded) {
			return false
		}
	}
	return true
}
