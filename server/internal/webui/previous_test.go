package webui_test

import (
	"crypto/sha256"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/webui"
)

func writeSite(t *testing.T, dir, build string) []byte {
	t.Helper()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "assets"), 0700))
	root, err := os.OpenRoot(dir)
	require.NoError(t, err)
	defer func() { require.NoError(t, root.Close()) }()
	var sum string
	write := func(name, content string) {
		t.Helper()
		data := []byte(content)
		require.NoError(t, root.WriteFile(name, data, 0600))
		sum += fmt.Sprintf("%x  %s\n", sha256.Sum256(data), name)
	}
	write("index.html", `<head></head><script src="./assets/entry-`+build+`.js"></script>`)
	for _, name := range []string{"entry-" + build + ".js", "session-" + build + ".js", "styles-" + build + ".css", "shared.js"} {
		write("assets/"+name, name)
	}
	require.NoError(t, root.WriteFile("SHA256SUMS", []byte(sum), 0600))
	return []byte(sum)
}

func TestWebsite_PreviousAssets(t *testing.T) {
	dir := t.TempDir()
	old := filepath.Join(dir, "previous")
	writeSite(t, dir, "new")
	writeSite(t, old, "old")
	h, err := webui.Load(dir, "/base", true)
	require.NoError(t, err)
	require.NoError(t, os.RemoveAll(old))
	for _, name := range []string{"entry-old.js", "session-old.js", "styles-old.css", "shared.js", "session-new.js"} {
		w := httptest.NewRecorder()
		h(w, httptest.NewRequest(http.MethodGet, "/base/assets/"+name, nil))
		require.Equal(t, 200, w.Code)
		require.Equal(t, name, w.Body.String())
	}
	for _, path := range []string{"/base/", "/base/sessions/s", "/base/previous/index.html", "/base/previous/assets/session-old.js"} {
		w := httptest.NewRecorder()
		h(w, httptest.NewRequest(http.MethodGet, path, nil))
		require.NotContains(t, w.Body.String(), "old")
		if w.Code == 200 {
			require.Contains(t, w.Body.String(), "entry-new.js")
		} else {
			require.Equal(t, 404, w.Code)
		}
	}
}

func TestWebsite_RejectsBrokenTransition(t *testing.T) {
	for _, why := range []string{"collision", "missing chunk", "lazy module", "replaced css", "no manifest", "same build", "directory link", "file link", "old masks missing new"} {
		t.Run(why, func(t *testing.T) {
			dir := t.TempDir()
			old := filepath.Join(dir, "previous")
			writeSite(t, dir, "new")
			writeSite(t, old, "old")
			switch why {
			case "lazy module":
				require.NoError(t, os.Remove(filepath.Join(old, "assets", "session-old.js")))
			case "replaced css":
				require.NoError(t, os.WriteFile(filepath.Join(old, "assets", "styles-old.css"), []byte("modified"), 0600))
			case "no manifest":
				require.NoError(t, os.Remove(filepath.Join(old, "SHA256SUMS")))
			case "same build":
				require.NoError(t, os.RemoveAll(old))
				writeSite(t, old, "new")
			case "collision":
				require.NoError(t, os.WriteFile(filepath.Join(old, "assets", "shared.js"), []byte("different"), 0600))
			case "missing chunk":
				require.NoError(t, os.Remove(filepath.Join(old, "assets", "entry-old.js")))
			case "directory link":
				require.NoError(t, os.Rename(old, old+"-copy"))
				require.NoError(t, os.Symlink(old+"-copy", old))
			case "file link":
				require.NoError(t, os.Symlink("shared.js", filepath.Join(old, "assets", "lazy.js")))
			case "old masks missing new":
				require.NoError(t, os.Rename(filepath.Join(dir, "assets", "entry-new.js"), filepath.Join(old, "assets", "entry-new.js")))
			}
			_, err := webui.Load(dir, "", true)
			require.Error(t, err)
			require.NotContains(t, err.Error(), dir)
		})
	}
}

// The session bundle is not mentioned by index.html. A successful upgrade
// preflight must not strand users who reload to get the new UI.
func TestWebsite_CurrentManifest(t *testing.T) {
	for _, why := range []string{"missing session", "changed stylesheet", "unexpected script", "changed entry", "replaced manifest"} {
		t.Run(why, func(t *testing.T) {
			dir := t.TempDir()
			writeSite(t, dir, "new")
			writeSite(t, filepath.Join(dir, "previous"), "old")
			switch why {
			case "missing session":
				require.NoError(t, os.Remove(filepath.Join(dir, "assets", "session-new.js")))
			case "changed stylesheet":
				require.NoError(t, os.WriteFile(filepath.Join(dir, "assets", "styles-new.css"), []byte("changed"), 0600))
			case "unexpected script":
				require.NoError(t, os.WriteFile(filepath.Join(dir, "assets", "extra.js"), []byte("extra"), 0600))
			case "changed entry":
				require.NoError(t, os.WriteFile(filepath.Join(dir, "index.html"), []byte(`<head></head><script src="./assets/shared.js"></script>`), 0600))
			case "replaced manifest":
				require.NoError(t, os.WriteFile(filepath.Join(dir, "SHA256SUMS"), []byte("invalid"), 0600))
			}
			_, err := webui.Load(dir, "", true)
			require.Error(t, err)
			require.NotContains(t, err.Error(), dir)
		})
	}
}

func TestWebsite_ReleaseInventory(t *testing.T) {
	dir := t.TempDir()
	raw := writeSite(t, dir, "new")
	manifest := filepath.Join(dir, "SHA256SUMS")
	digest := fmt.Sprintf("%x", sha256.Sum256(raw))
	// A fresh deployment has no previous site. An upgrade must have both.
	_, err := webui.LoadVerified(dir, "", digest, false)
	require.NoError(t, err)
	_, err = webui.LoadVerified(dir, "", digest, true)
	require.Error(t, err)
	old := filepath.Join(dir, "previous")
	writeSite(t, old, "old")
	_, err = webui.LoadVerified(dir, "", digest, true)
	require.NoError(t, err)
	// Restoring a different internally consistent site and its inventory
	// cannot silently substitute a different bundle in a release image.
	_, err = webui.LoadVerified(dir, "", fmt.Sprintf("%x", sha256.Sum256([]byte("other"))), true)
	require.Error(t, err)
	require.NoError(t, os.Remove(manifest))
	for _, pin := range []string{"", digest} {
		for _, previous := range []bool{true, false} {
			_, err = webui.LoadVerified(dir, "", pin, previous)
			require.Error(t, err)
		}
	}
	// Ordinary local builds don't generate an inventory.
	_, err = webui.Load(dir, "", true)
	require.NoError(t, err)
	require.NoError(t, os.WriteFile(manifest, raw, 0600))
	require.NoError(t, os.Remove(filepath.Join(old, "assets", "session-old.js")))
	_, err = webui.LoadVerified(dir, "", digest, false)
	require.Error(t, err)
}
