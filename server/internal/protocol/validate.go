package protocol

import (
	"bytes"
	"cmp"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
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
	value, err := parseAs(definition, data)
	if err != nil {
		return err
	}
	return definitions().check(definition, value, data)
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
	value, err := parseAs(definition, data)
	if err != nil {
		return none, err
	}
	if err := set.check(definition, value, data); err != nil {
		return none, err
	}
	if err := set.fill(&filled, definition, value); err != nil {
		return none, err
	}
	return filled, nil
}

// parse preserves strings and the spelling of numbers until validation.
func parse(data []byte) (any, error) { return parseAs("", data) }

func parseAs(definition string, data []byte) (any, error) {
	// encoding/json would silently replace invalid bytes.
	if utf8.Valid(data) {
		if value, err := jsonschema.UnmarshalJSON(bytes.NewReader(data)); err == nil {
			if rule := exceededLimit(definition, value); rule != "" {
				return nil, invalidMessage("", rule)
			}
			return value, nil
		}
	}
	// The error of the parser quotes the input, so it is not passed on.
	return nil, &Error{Reason: reasonInvalidJSON}
}

// Text is cleaned before checking its length. Identifiers, paths and
// discriminators must never become another value through cleaning. Only
// descend through names from the schemas, including in command results whose
// shape is checked later, so errors cannot echo names from the wire.
var declaredNames = sync.OnceValue(func() map[string]bool {
	names := make(map[string]bool)
	for _, d := range definitions() {
		for _, name := range d.properties {
			names[name] = true
		}
	}
	return names
})

func checkNUL(field string, value any, root *definition) *Error {
	switch v := value.(type) {
	case string:
		if !strings.ContainsRune(v, 0) {
			return nil
		}
		switch field {
		case "text", "message", "title", "label", "description", "name", "toolKind",
			"notes", "command", "otherInput", "oldText", "newText",
			"password", "currentPassword", "newPassword":
			return nil
		}
		return invalidMessage("", "nul")
	case []any:
		for i, item := range v {
			if found := checkNUL(field, item, nil); found != nil {
				found.At = "/" + strconv.Itoa(i) + found.At
				return found
			}
		}
	case map[string]any:
		for _, name := range slices.Sorted(maps.Keys(v)) {
			if !declaredNames()[name] {
				continue
			}
			// A later handshake version may send fields we do not know.
			if root != nil && len(root.members) == 0 && !slices.Contains(root.properties, name) {
				continue
			}
			if found := checkNUL(name, v[name], nil); found != nil {
				found.At = "/" + name + found.At
				return found
			}
		}
	}
	return nil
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
	// MaxListItems is the combined limit on array items in one message.
	MaxListItems = 10_000
)

// exceededLimit returns the name of the limit that value is beyond, or "".
func exceededLimit(definition string, value any) string {
	l := limits{maxItems: MaxListItems}
	// A legal single approval can already fill its entire records frame.
	// Allow the enclosing HTTP view to add exactly its one turn summary.
	// Incoming frames and all other definitions retain the original cap.
	if definition == "HistoryPage" {
		page, _ := value.(map[string]any)
		rows, _ := page["records"].([]any)
		turns, _ := page["turns"].([]any)
		if len(rows) == 1 && len(turns) == 1 {
			l.maxItems++
		}
	}
	switch {
	case !l.walk(value):
		return "items"
	case l.outsizedNumber:
		return "number"
	}
	return ""
}

type limits struct {
	maxItems       int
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
		if l.items += len(v); l.items > l.maxItems {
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
	Ref   string `json:"$ref"`
	Enum  []any  `json:"enum"`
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
			d.messageType, _ = values[0].(string)
		}
		if values := properties["kind"].Enum; len(values) == 1 {
			d.kind, _ = values[0].(string)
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

// check applies the same rules as the TypeScript parser. Check for U+0000
// before removing it from text. Its only spelling in JSON is the escape.
func (s definitionSet) check(name string, value any, data []byte) error {
	def, ok := s[name]
	if !ok {
		return fmt.Errorf("protocol: no definition named %q", name)
	}
	if name == "EdgeToCenter" || name == "CenterToEdge" || name == "Command" {
		if member, _ := s.messageName(name, value); member != "" {
			name, def = member, s[member]
		}
	}
	detailReply := name == "ToolDetailResult" || name == "ToolDetailResponse"
	if detailReply && len(data) > 256<<10 {
		return invalidMessage("", "bytes")
	}
	// The driver escapes controls visibly. A malformed block must not lose
	// its NUL in the legacy free-text cleanup.
	if !detailReply && name != "ToolDetail" && name != "ToolContentBlock" && bytes.Contains(data, []byte(`\u0000`)) {
		if found := checkNUL("", value, def); found != nil {
			return found
		}
		withoutNUL(value)
	}
	if err := def.schema.Validate(value); err != nil {
		if name == "DurableRecord" {
			if found := s.faultInItem(name, "", value); found != nil {
				return found
			}
		}
		if found := s.faultInUnionField(def, value); found != nil {
			return found
		}
		return firstFault(err)
	}
	if found := s.checkRecordFields(name, value); found != nil {
		return found
	}
	return nil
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

// A schema integer may be spelled 1e3 or 1.0. Check the original spelling
// even inside a body or params that will be kept as json.RawMessage.
func unsigned(value any) (uint64, error) {
	return strconv.ParseUint(value.(json.Number).String(), 10, 64)
}

func checkUnsigned(object map[string]any, key string) *Error {
	if v, ok := object[key]; ok {
		if _, err := unsigned(v); err != nil {
			return invalidMessage("/"+key, "type")
		}
	}
	return nil
}

// The schema has checked the shape and range of every field. Only look
// inside the definitions that declare these fields, never handshake extras.
func (s definitionSet) checkRecordFields(name string, value any) *Error {
	object, _ := value.(map[string]any)
	if name == "DurableRecord" || slices.Contains(s[name].properties, "seq") {
		if found := checkUnsigned(object, "seq"); found != nil {
			return found
		}
	}
	checkChild := func(key, definition string) *Error {
		child, ok := object[key]
		if !ok {
			return nil
		}
		found := s.checkRecordFields(definition, child)
		if found != nil {
			found.At = "/" + key + found.At
		}
		return found
	}
	switch name {
	case "Records":
		if err := s.checkList(object, "records", "DurableRecord"); err != nil {
			return err
		}
		if value, ok := object["confirmedSeq"]; ok {
			confirmed, err := unsigned(value)
			first, _ := unsigned(object["records"].([]any)[0].(map[string]any)["seq"])
			if err != nil {
				return invalidMessage("/confirmedSeq", "type")
			}
			if confirmed+1 != first {
				return invalidMessage("/confirmedSeq", "order")
			}
		}
	case "SegmentPage":
		return s.checkList(object, "records", "SegmentMember")
	case "SegmentMember", "ToolRow":
		if object["kind"] == "tool_call" {
			return checkChild("body", "ToolOverview")
		}
	case "ToolOverview":
		return checkChild("summary", "ToolSummary")
	case "MachineStatus":
		return s.checkList(object, "toolReaders", "ToolReaderCapability")
	case "ToolReaderCapability":
		return checkUnsigned(object, "format")
	case "ToolDetailRead":
		if found := checkUnsigned(object, "bindingVersion"); found != nil {
			return found
		}
		if found := checkChild("ref", "ToolRef"); found != nil {
			return found
		}
		return checkRead(object)
	case "ToolDetailCancel":
		return checkUnsigned(object, "bindingVersion")
	case "ToolDetailResponse", "ToolDetailResult":
		if found := checkUnsigned(object, "bindingVersion"); found != nil {
			return found
		}
		return checkChild("detail", "ToolDetail")
	case "ToolDetail":
		if v, ok := object["exitCode"]; ok {
			if _, err := v.(json.Number).Int64(); err != nil {
				return invalidMessage("/exitCode", "type")
			}
		}
		return checkUnsigned(object, "durationMs")
	case "DurableRecord", "ToolCallRecord", "ToolUpdateRecord":
		if object["kind"] == "tool_call" || object["kind"] == "tool_update" {
			return checkChild("body", "ToolCallBody")
		}
	case "ToolCallBody":
		if found := checkChild("summary", "ToolSummary"); found != nil {
			return found
		}
		return checkChild("ref", "ToolRef")
	case "ToolSummary":
		if found := checkUnsigned(object, "fileCount"); found != nil {
			return found
		}
		return checkChild("path", "ToolPath")
	case "ToolPath":
		if len(value.(string)) > 512 {
			return invalidMessage("", "bytes")
		}
	case "ToolRef":
		if found := checkUnsigned(object, "format"); found != nil {
			return found
		}
		return checkUnsigned(object, "bindingVersion")
	case "PromptCommand":
		return checkChild("params", "PromptParams")
	case "PromptParams":
		return checkUnsigned(object, "lastSeq")
	case "RecordsAck":
		return checkAck(object)
	}
	return nil
}

func (s definitionSet) checkList(object map[string]any, field, member string) *Error {
	items, _ := object[field].([]any)
	for i, item := range items {
		if found := s.checkRecordFields(member, item); found != nil {
			found.At = "/" + field + "/" + strconv.Itoa(i) + found.At
			return found
		}
	}
	return nil
}

func checkRead(object map[string]any) *Error {
	if found := checkUnsigned(object, "remainingMs"); found != nil {
		return found
	}
	ref := object["ref"].(map[string]any)
	if object["bindingVersion"] != ref["bindingVersion"] {
		return invalidMessage("/bindingVersion", "binding")
	}
	pendingRuntime := object["phase"] == "runtime" && ref["state"] == "pending"
	if ref["state"] != "confirmed" && !pendingRuntime {
		return invalidMessage("/ref/state", "phase")
	}
	return nil
}

func checkAck(object map[string]any) *Error {
	acked, err := unsigned(object["ackedSeq"])
	if err != nil {
		return invalidMessage("/ackedSeq", "type")
	}
	rejected, _ := object["rejected"].([]any)
	var previous uint64
	for i, item := range rejected {
		seq, err := unsigned(item.(map[string]any)["seq"])
		if err != nil {
			return invalidMessage("/rejected/"+strconv.Itoa(i)+"/seq", "type")
		}
		if seq <= previous || seq > acked {
			return invalidMessage("/rejected/"+strconv.Itoa(i)+"/seq", "order")
		}
		previous = seq
	}
	return nil
}
