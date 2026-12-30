package httpx

import (
	"encoding/json/jsontext"
	"net/http"
)

// ReadUniqueBody is ReadBody for versioned operations. A repeated epoch,
// target or option would leave the request ambiguous. Older routes keep
// the existing last-value rule.
func ReadUniqueBody[T any](w http.ResponseWriter, r *http.Request, definition string) (T, error) {
	data, err := ReadBytes(w, r)
	if err != nil {
		var none T
		return none, err
	}
	return DecodeUniqueBody[T](definition, data)
}

// DecodeUniqueBody applies the same check to bytes retained for idempotency.
func DecodeUniqueBody[T any](definition string, data []byte) (T, error) {
	// IsValid requires unique names at every level, including escaped names.
	if !jsontext.Value(data).IsValid() {
		var none T
		return none, invalidRequest(http.StatusBadRequest, "expected valid JSON with unique object keys")
	}
	return DecodeBody[T](definition, data)
}
