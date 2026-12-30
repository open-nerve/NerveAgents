package httpx_test

import (
	"net/http"
	"testing"

	"github.com/stretchr/testify/assert"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
	"github.com/open-nerve/nerveagents/server/internal/protocol"
)

func TestReadUniqueBody_RejectsRepeatedNamesIncludingNestedOnes(t *testing.T) {
	h := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if _, err := httpx.ReadUniqueBody[protocol.PromptRequestV2](w, r, "PromptRequestV2"); err != nil {
			httpx.WriteError(w, r, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	const start = `{"view":2,"epoch":"test","text":"hello","expectedOptions":`
	assert.Equal(t, http.StatusNoContent, serve(h, "POST", "/", start+`{"mode":"ask"}}`).Code)
	for _, tail := range []string{
		`{"mode":"sensitive","mode":"ask"}}`,
		`{"mode":"sensitive","\u006dode":"ask"}}`,
		`{},"epoch":"test"}`,
	} {
		got := serve(h, "POST", "/", start+tail)
		requireError(t, got, http.StatusBadRequest, protocol.ErrorCodeInvalidRequest)
		assert.NotContains(t, got.Body.String(), "sensitive")
	}
}
