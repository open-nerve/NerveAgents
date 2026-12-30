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

type previewRule struct {
	pattern *regexp.Regexp
	kind    string
}

var invalidPreview, previewShell, previewRules = func() (*regexp.Regexp, *regexp.Regexp, []previewRule) {
	var policy struct {
		Invalid, CredentialKey, Shell string
		Values                        map[string]string
		Rules                         []struct {
			Prefix, Value string
			Sensitive     bool
		}
	}
	if err := json.Unmarshal(previewPolicy, &policy); err != nil {
		panic(err)
	}
	rules := make([]previewRule, 0, len(policy.Rules))
	for _, rule := range policy.Rules {
		word := policy.Values[rule.Value]
		if word == "" {
			panic("unknown preview rule")
		}
		key := strings.ReplaceAll(rule.Prefix, "@key@", policy.CredentialKey)
		flags := "(?i)"
		if rule.Sensitive {
			flags = ""
		}
		pattern := regexp.MustCompile(flags + "(" + key + ")(" + word + ")")
		if pattern.NumSubexp() != 2 {
			panic("invalid preview rule")
		}
		rules = append(rules, previewRule{pattern, rule.Value})
	}
	return regexp.MustCompile(policy.Invalid), regexp.MustCompile(policy.Shell), rules
}()

var previewVariable = regexp.MustCompile(`(?i)^\$(?:[a-z_][a-z0-9_]*|\{[a-z_][a-z0-9_]*\})$`)

func maskPreviewValue(prefix, value, kind string) string {
	if kind == "userinfo" {
		return "***@"
	}
	if kind == "rawAuth" {
		switch strings.ToLower(value) {
		case "bearer", "basic", "token":
			return value
		}
	}
	left, right := "", ""
	if kind == "word" || kind == "json" {
		quote := value[:1]
		if strings.HasPrefix(value, "\\\"") {
			quote = value[:2]
		}
		if quote == "'" || quote == "\"" || quote == "\\\"" {
			// A closing quote after a search like 'password=' isn't a value.
			label := strings.TrimRight(prefix, " ")
			if kind == "word" && strings.HasPrefix(prefix, quote) && (strings.HasSuffix(label, "=") || strings.HasSuffix(label, ":")) {
				return value
			}
			left = quote
			if len(value) >= 2*len(quote) && strings.HasSuffix(value, quote) {
				right = quote
			}
		}
	}
	inner := value[len(left) : len(value)-len(right)]
	if inner == "" || previewVariable.MatchString(inner) ||
		(len(inner) <= 6 && strings.TrimLeft(inner, "*") == "…") {
		return value
	}
	return left + "***" + right
}

// MaskToolPreview rechecks a preview independently of the sending Edge. Only
// the second capture (the credential value) is replaced. Never log the input.
func MaskToolPreview(line string) string {
	if !utf8.ValidString(line) || strings.TrimSpace(line) == "" || invalidPreview.MatchString(line) {
		return ""
	}
	// Unwrap only the single shell argument whose quote encoding we can
	// reproduce verbatim. An ellipsis or a newline may cut off its last quote.
	if prefix := previewShell.FindString(line); prefix != "" {
		quote := prefix[len(prefix)-1:]
		escaped := "\\" + quote
		if quote == "'" {
			escaped = "'\\''"
		}
		rest := line[len(prefix):]
		body := strings.TrimSuffix(rest, quote)
		if !strings.Contains(strings.ReplaceAll(body, escaped, ""), quote) {
			value := maskValues(strings.ReplaceAll(body, escaped, quote))
			return prefix + strings.ReplaceAll(value, quote, escaped) + rest[len(body):]
		}
	}
	return maskValues(line)
}

func maskValues(line string) string {
	for _, rule := range previewRules {
		var b strings.Builder
		start := 0
		for _, parts := range rule.pattern.FindAllStringSubmatchIndex(line, -1) {
			b.WriteString(line[start:parts[4]])
			b.WriteString(maskPreviewValue(line[parts[2]:parts[3]], line[parts[4]:parts[5]], rule.kind))
			start = parts[5]
		}
		if start != 0 {
			b.WriteString(line[start:])
			line = b.String()
		}
	}
	return line
}
