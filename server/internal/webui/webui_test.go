package webui_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/webui"
)

func TestWebsite_MissingDirectory(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "web")
	h, err := webui.Load(dir, "", false)
	require.NoError(t, err)
	assert.Nil(t, h)
	h, err = webui.Load(dir, "", true)
	require.Error(t, err)
	assert.Nil(t, h)
	assert.Contains(t, err.Error(), "web")
	assert.NotContains(t, err.Error(), dir)
}

func TestWebsite_RejectsIncompleteBuildWithoutPrintingItsContents(t *testing.T) {
	for _, tc := range []struct{ problem, index string }{
		{"missing", ""},
		{"resource before head", "<script src=\"./assets/app.js\"></script><head></head>"},
		{"no head", "<script src=\"./assets/app.js\"></script>"},
		{"existing base", "<head><base href=\"/hidden/\"><script src=\"./assets/app.js\"></script></head>"},
		{"absolute URL", "<head><script src=\"/assets/app.js\"></script></head>"},
		{"missing chunk", "<head><script src=\"./assets/hidden.js\"></script></head>"},
		{"no script", "<head><title>hidden</title></head>"},
		{"link", "<head><script src=\"./assets/app.js\"></script></head>"},
	} {
		t.Run(tc.problem, func(t *testing.T) {
			dir := t.TempDir()
			require.NoError(t, os.Mkdir(filepath.Join(dir, "assets"), 0700))
			app := filepath.Join(dir, "assets", "app.js")
			if tc.problem == "link" {
				require.NoError(t, os.Symlink("../index.html", app))
			} else {
				require.NoError(t, os.WriteFile(app, []byte("hidden"), 0600))
			}
			if tc.index != "" {
				require.NoError(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte(tc.index), 0600))
			}
			h, err := webui.Load(dir, "/lab", true)
			require.Error(t, err)
			assert.Nil(t, h)
			assert.Contains(t, err.Error(), "web")
			assert.NotContains(t, err.Error(), dir)
			assert.NotContains(t, err.Error(), "hidden")
		})
	}
}
