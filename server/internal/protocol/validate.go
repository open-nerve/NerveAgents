package protocol

import (
	"bytes"
	"cmp"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"

	"github.com/santhosh-tekuri/jsonschema/v6"
	"github.com/santhosh-tekuri/jsonschema/v6/kind"
)

// The reasons of an Error, the same as in TypeScript.
const (
	reasonInvalidJSON    = "invalid_json"
	reasonUnknownType    = "unknown_type"
	reasonInvalidMessage = "invalid_message"
)

// Error reports why a message was refused. It carries nothing of the content of
// the message.
type Error struct {
	Reason string // invalid_json, unknown_type or invalid_message
	// At is the JSON Pointer of the fault. It is only set for invalid_message,
	// and empty when the fault is the message as a whole.
	At   string
	rule string // name of the rule of the schema that failed
}

func (e *Error) Error() string {
	if e.Reason != reasonInvalidMessage {
		return e.Reason
	}
	return fmt.Sprintf("%s at %s: %s", e.Reason, cmp.Or(e.At, "/"), e.rule)
}

func invalidMessage(at, rule string) *Error {
	return &Error{Reason: reasonInvalidMessage, At: at, rule: rule}
}

// Validate checks data against the definition of that name. An invalid message
// is reported as an *Error; any other error means there is no such definition.
func Validate(definition string, data []byte) error {
	value, err := parse(data)
	if err != nil {
		return err
	}
	return definitions().check(definition, value)
}

// Decode checks data against the definition of that name, as Validate does, and
// fills a T from the value that was checked. It does not take the name of a
// union: which member is meant, and so which names are unknown, only shows in the
// message. Asking for one is a mistake in the program and, like the name of no
// definition, reported as an error that is not an *Error.
func Decode[T any](definition string, data []byte) (T, error) {
	var filled, none T
	set := definitions()
	if def, ok := set[definition]; ok && len(def.members) > 0 {
		return none, fmt.Errorf("protocol: cannot decode %q, which is a union", definition)
	}
	value, err := parse(data)
	if err != nil {
		return none, err
	}
	if err := set.check(definition, value); err != nil {
		return none, err
	}
	if err := set.fill(&filled, definition, value); err != nil {
		return none, err
	}
	return filled, nil
}

// parse reads one JSON value. Numbers keep the way they are written; strings
// lose every U+0000, before any rule about their length is checked.
func parse(data []byte) (any, error) {
	// encoding/json would silently replace invalid bytes.
	if utf8.Valid(data) {
		if value, err := jsonschema.UnmarshalJSON(bytes.NewReader(data)); err == nil {
			if rule := exceededLimit(value); rule != "" {
				return nil, invalidMessage("", rule)
			}
			return withoutNUL(value), nil
		}
	}
	// The error of the parser quotes the input, so it is not passed on.
	return nil, &Error{Reason: reasonInvalidJSON}
}

// withoutNUL removes U+0000 from all strings in value, which it changes in
// place. PostgreSQL can store that character neither in text nor in jsonb.
// Names in objects are left alone: no definition declares one that has it.
func withoutNUL(value any) any {
	switch v := value.(type) {
	case string:
		return strings.ReplaceAll(v, "\x00", "")
	case []any:
		for i, item := range v {
			v[i] = withoutNUL(item)
		}
	case map[string]any:
		for name, item := range v {
			v[name] = withoutNUL(item)
		}
	}
	return value
}

// Limits on what a message holds, checked before the library sees it.
//
// The library turns every number that it checks into an exact fraction. That
// takes milliseconds for the few bytes of 1e999999 and seconds for a number of
// millions of digits. It also collects every fault: a few MiB of bad list items
// make it allocate gigabytes. No message needs such numbers or so many items.
const (
	maxNumberLength   = 64
	maxExponentDigits = 3
	maxListItems      = 10_000 // of all lists of a message together
)

// exceededLimit returns the name of the limit that value is beyond, or "".
func exceededLimit(value any) string {
	l := limits{}
	switch {
	case !l.walk(value):
		return "items"
	case l.outsizedNumber:
		return "number"
	}
	return ""
}

type limits struct {
	items          int
	outsizedNumber bool
}

// walk stops, and returns false, as soon as there are too many items. An
// outsized number does not stop it: objects are walked in no fixed order, and
// which limit is reported must not depend on it.
func (l *limits) walk(value any) bool {
	switch v := value.(type) {
	case json.Number:
		exponent := ""
		if i := strings.IndexAny(string(v), "eE"); i >= 0 {
			exponent = strings.TrimLeft(string(v[i+1:]), "+-")
		}
		if len(v) > maxNumberLength || len(exponent) > maxExponentDigits {
			l.outsizedNumber = true
		}
	case []any:
		if l.items += len(v); l.items > maxListItems {
			return false
		}
		for _, item := range v {
			if !l.walk(item) {
				return false
			}
		}
	case map[string]any:
		for _, item := range v {
			if !l.walk(item) {
				return false
			}
		}
	}
	return true
}

// Marshal writes value as JSON without escaping <, > and &, which would make text
// up to six times as long. Its error can be logged: it names only types, as the one
// of encoding/json may quote the content.
func Marshal(value any) (json.RawMessage, error) {
	var out bytes.Buffer
	encoder := json.NewEncoder(&out)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, fmt.Errorf("encode a %T: %T", value, err)
	}
	return bytes.TrimSuffix(out.Bytes(), []byte("\n")), nil
}

// The definitions are copied here by make gen, as a program can only embed
// files of its own module.
//
//go:embed schema/*.schema.json
var schemaFiles embed.FS

type definitionSet map[string]*definition

type definition struct {
	schema  *jsonschema.Schema
	members []string // of a union
	// The fixed values of "type" and "kind", if the definition has them.
	messageType, kind string
	properties        []string     // in the order of the definition
	unionFields       []unionField // the properties whose values are unions
}

type unionField struct {
	name, union string
	list        bool // the value is an array of members
}

type property struct {
	Ref   string   `json:"$ref"`
	Enum  []string `json:"enum"`
	Items *struct {
		Ref string `json:"$ref"`
	} `json:"items"`
}

func refName(ref string) string { return ref[strings.LastIndex(ref, "/")+1:] }

// definitions compiles the embedded schemas on first use. They are part of the
// program, so a fault in them is a fault of the program.
var definitions = sync.OnceValue(func() definitionSet {
	set, err := loadDefinitions()
	if err != nil {
		panic("protocol: " + err.Error())
	}
	return set
})

func loadDefinitions() (definitionSet, error) {
	entries, err := schemaFiles.ReadDir("schema")
	if err != nil {
		return nil, err
	}
	compiler := jsonschema.NewCompiler()
	refs := map[string]string{} // name of a definition to its URL
	raw := map[string]json.RawMessage{}
	for _, entry := range entries {
		data, err := schemaFiles.ReadFile("schema/" + entry.Name())
		if err != nil {
			return nil, err
		}
		var file struct {
			ID   string                     `json:"$id"`
			Defs map[string]json.RawMessage `json:"$defs"`
		}
		if err := json.Unmarshal(data, &file); err != nil {
			return nil, err
		}
		document, err := jsonschema.UnmarshalJSON(bytes.NewReader(data))
		if err != nil {
			return nil, err
		}
		if err := compiler.AddResource(file.ID, document); err != nil {
			return nil, err
		}
		for name, def := range file.Defs {
			refs[name], raw[name] = file.ID+"#/$defs/"+name, def
		}
	}

	set := definitionSet{}
	for name, ref := range refs {
		schema, err := compiler.Compile(ref)
		if err != nil {
			return nil, err
		}
		var def struct {
			OneOf []struct {
				Ref string `json:"$ref"`
			} `json:"oneOf"`
			Properties json.RawMessage `json:"properties"`
		}
		if err := json.Unmarshal(raw[name], &def); err != nil {
			return nil, err
		}
		d := &definition{schema: schema}
		for _, branch := range def.OneOf {
			d.members = append(d.members, refName(branch.Ref))
		}
		set[name] = d
		if def.Properties == nil {
			continue
		}
		var properties map[string]property
		if err := json.Unmarshal(def.Properties, &properties); err != nil {
			return nil, err
		}
		if d.properties, err = keysInOrder(def.Properties); err != nil {
			return nil, err
		}
		if values := properties["type"].Enum; len(values) == 1 {
			d.messageType = values[0]
		}
		if values := properties["kind"].Enum; len(values) == 1 {
			d.kind = values[0]
		}
		for _, field := range d.properties {
			switch p := properties[field]; {
			case p.Ref != "":
				d.unionFields = append(d.unionFields, unionField{name: field, union: refName(p.Ref)})
			case p.Items != nil && p.Items.Ref != "":
				d.unionFields = append(d.unionFields, unionField{name: field, union: refName(p.Items.Ref), list: true})
			}
		}
	}
	// Whether a referenced definition is a union is known once all are read.
	for _, d := range set {
		d.unionFields = slices.DeleteFunc(d.unionFields, func(f unionField) bool {
			return len(set[f.union].members) == 0
		})
	}
	return set, nil
}

// keysInOrder lists the names of a JSON object as they are written.
func keysInOrder(object json.RawMessage) ([]string, error) {
	decoder := json.NewDecoder(bytes.NewReader(object))
	if _, err := decoder.Token(); err != nil { // the opening brace
		return nil, err
	}
	var keys []string
	for decoder.More() {
		key, err := decoder.Token()
		if err != nil {
			return nil, err
		}
		var value json.RawMessage
		if err := decoder.Decode(&value); err != nil {
			return nil, err
		}
		keys = append(keys, fmt.Sprint(key))
	}
	return keys, nil
}

// leaves lists the members of a union, with nested unions (Command) expanded.
func (s definitionSet) leaves(name string) []string {
	if len(s[name].members) == 0 {
		return []string{name}
	}
	var found []string
	for _, member := range s[name].members {
		found = append(found, s.leaves(member)...)
	}
	return found
}

// check validates a parsed value against one definition. Whether it passes is
// decided by the validation of the whole value alone; the rest only chooses the
// position to report, by the same rule as in TypeScript.
func (s definitionSet) check(name string, value any) error {
	def, ok := s[name]
	if !ok {
		return fmt.Errorf("protocol: no definition named %q", name)
	}
	err := def.schema.Validate(value)
	if err == nil {
		return nil
	}
	if found := s.faultInUnionField(def, value); found != nil {
		return found
	}
	return firstFault(err)
}

// A union reports the faults of all of its members, which does not tell which
// one is meant. So each item of a property that takes a union is checked on its
// own, against the member that its "kind" names.
func (s definitionSet) faultInUnionField(def *definition, value any) *Error {
	object, _ := value.(map[string]any)
	for _, field := range def.unionFields {
		content, ok := object[field.name]
		if !ok {
			continue
		}
		at := "/" + field.name
		if !field.list {
			if found := s.faultInItem(field.union, at, content); found != nil {
				return found
			}
			continue
		}
		items, _ := content.([]any)
		for i, item := range items {
			if found := s.faultInItem(field.union, at+"/"+strconv.Itoa(i), item); found != nil {
				return found
			}
		}
	}
	return nil
}

func (s definitionSet) faultInItem(union, at string, item any) *Error {
	object, ok := item.(map[string]any)
	if !ok {
		return invalidMessage(at, "type")
	}
	name, _ := object["kind"].(string)
	for _, member := range s.leaves(union) {
		if name == "" || s[member].kind != name {
			continue
		}
		err := s[member].schema.Validate(item)
		if err == nil {
			return nil
		}
		found := firstFault(err)
		found.At = at + found.At
		return found
	}
	return invalidMessage(at+"/kind", "enum")
}

// firstFault follows the tree of the library down to one failed rule. Its
// message is never used, as it quotes the value.
func firstFault(err error) *Error {
	var node *jsonschema.ValidationError
	if !errors.As(err, &node) {
		return invalidMessage("", "schema")
	}
	for len(node.Causes) > 0 {
		switch node.ErrorKind.(type) {
		case *kind.OneOf: // the causes are in the order of the branches
			node = node.Causes[0]
		default: // the causes are in the order of a map walk
			node = slices.MinFunc(node.Causes, compareFaults)
		}
	}
	// Positions are made of names from the definitions and of array indexes:
	// the schemas do not descend into unknown names.
	var at strings.Builder
	for _, token := range node.InstanceLocation {
		at.WriteString("/" + token)
	}
	rule := "false schema" // the only failure without a keyword
	if path := node.ErrorKind.KeywordPath(); len(path) > 0 {
		rule = path[0]
	}
	return invalidMessage(at.String(), rule)
}

// compareFaults orders faults by position, outer before inner and array items
// by index, then by rule.
func compareFaults(a, b *jsonschema.ValidationError) int {
	return cmp.Or(
		slices.CompareFunc(a.InstanceLocation, b.InstanceLocation, func(x, y string) int {
			// Of two indexes the shorter one is the smaller one.
			return cmp.Or(cmp.Compare(len(x), len(y)), cmp.Compare(x, y))
		}),
		slices.Compare(a.ErrorKind.KeywordPath(), b.ErrorKind.KeywordPath()),
	)
}
