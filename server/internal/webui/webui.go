// Package webui serves the web build next to the server executable.
package webui

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"html"
	"io/fs"
	"net/http"
	"os"
	"path"
	"regexp"
	"strconv"
	"strings"

	"github.com/open-nerve/nerveagents/server/internal/httpx"
)

// Vite's generated index only has relative script and stylesheet URLs.
var resource = regexp.MustCompile(`\s(src|href)="([^"]+)"`)

var errIncomplete = errors.New("the web directory must contain the complete web build with relative asset URLs")

// Load prepares one immutable copy of the page and its chunks. base is the
// validated path from config.BasePath, without the trailing slash. Only a
// development server can run without a web directory.
func Load(dir, base string, required bool) (http.HandlerFunc, error) {
	return load(dir, base, checks{required: required})
}

// LoadVerified requires the current inventory even when running preflight
// from a local binary. The image additionally pins the digest at build time.
// An upgrade needs the previous bundle, a later repair may no longer need it.
func LoadVerified(dir, base, digest string, previous bool) (http.HandlerFunc, error) {
	return load(dir, base, checks{required: true, manifest: true, previous: previous, digest: digest})
}

type checks struct {
	required bool
	manifest bool
	previous bool
	digest   string
}

func load(dir, base string, check checks) (http.HandlerFunc, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		if !check.required && errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, errors.New("cannot open the web directory next to the server")
	}
	defer func() { _ = root.Close() }()
	index, data, err := buildFiles(root)
	if err != nil {
		return nil, err
	}
	// Verify the current set before mixing in any historical assets.
	if _, err := root.Lstat("SHA256SUMS"); check.manifest || !errors.Is(err, fs.ErrNotExist) {
		if !matchesManifest(root, index, data, check.digest) {
			return nil, errIncomplete
		}
	}
	if err = retainPrevious(root, index, data, check.previous); err != nil {
		return nil, err
	}
	assets := make(map[string]http.HandlerFunc, len(data))
	for name, content := range data {
		kind := "text/javascript; charset=utf-8"
		if path.Ext(name) == ".css" {
			kind = "text/css; charset=utf-8"
		}
		assets[name] = serve(content, kind, "public, max-age=31536000, immutable")
	}
	withBase := "<head><base href=\"" + html.EscapeString(base+"/") + "\">"
	page := serve(bytes.Replace(index, []byte("<head>"), []byte(withBase), 1), "text/html; charset=utf-8", "no-store")

	return func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, base), "/")
		if asset := assets[name]; asset != nil {
			asset(w, r)
			return
		}
		if pagePath(name) {
			page(w, r)
			return
		}
		httpx.NotFound(w, r)
	}, nil
}

// Validate the two builds separately. A missing entry must not silently
// resolve to a file from the other release.
func buildFiles(root *os.Root) ([]byte, map[string][]byte, error) {
	index, err := read(root, "index.html")
	beforeHead, _, found := bytes.Cut(index, []byte("<head>"))
	if err != nil || !found || resource.Match(beforeHead) || bytes.Contains(bytes.ToLower(index), []byte("<base")) {
		return nil, nil, errors.New("missing or invalid web/index.html")
	}

	// Include lazy chunks too. Never use a request path as a file name.
	if dir, statErr := root.Lstat("assets"); statErr != nil || !dir.IsDir() {
		return nil, nil, errIncomplete
	}
	entries, err := fs.ReadDir(root.FS(), "assets")
	if err != nil {
		return nil, nil, errIncomplete
	}
	assets := make(map[string][]byte)
	for _, entry := range entries {
		switch path.Ext(entry.Name()) {
		case ".js", ".css":
		default:
			continue
		}
		name := "assets/" + entry.Name()
		data, err := read(root, name)
		if err != nil {
			return nil, nil, errIncomplete
		}
		assets[name] = data
	}
	hasScript := false
	for _, match := range resource.FindAllSubmatch(index, -1) {
		name, ok := strings.CutPrefix(string(match[2]), "./")
		if !ok || assets[name] == nil {
			return nil, nil, errIncomplete
		}
		if string(match[1]) == "src" && path.Ext(name) == ".js" {
			hasScript = true
		}
	}
	if !hasScript {
		return nil, nil, errIncomplete
	}
	return index, assets, nil
}

// A page opened before the upgrade may still need its first session chunk.
// Only immutable assets share a namespace. Never serve the previous index.
func retainPrevious(root *os.Root, index []byte, data map[string][]byte, required bool) error {
	dir, err := root.Lstat("previous")
	if !required && errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	if err != nil || !dir.IsDir() {
		return errIncomplete
	}
	old, err := root.OpenRoot("previous")
	if err != nil {
		return errIncomplete
	}
	defer func() { _ = old.Close() }()
	previous, assets, err := buildFiles(old)
	if err != nil || bytes.Equal(index, previous) || !matchesManifest(old, previous, assets, "") {
		return errIncomplete
	}
	for name, content := range assets {
		if current, ok := data[name]; ok && !bytes.Equal(current, content) {
			return errors.New("different web builds use the same asset name for different files")
		}
		data[name] = content
	}
	return nil
}

// The previous index only mentions the entry bundle. Check the complete
// inventory captured on the old server, including every lazy chunk. Manifest
// names are lookup keys only; never open paths supplied by this file.
func matchesManifest(root *os.Root, index []byte, assets map[string][]byte, digest string) bool {
	manifest, err := read(root, "SHA256SUMS")
	if err != nil {
		return false
	}
	if digest != "" {
		sum := sha256.Sum256(manifest)
		if hex.EncodeToString(sum[:]) != digest {
			return false
		}
	}
	files := make(map[string][]byte, len(assets)+1)
	files["index.html"] = index
	for name, content := range assets {
		files[name] = content
	}
	for line := range strings.SplitSeq(strings.TrimSuffix(string(manifest), "\n"), "\n") {
		want, name, ok := strings.Cut(line, "  ")
		data, found := files[name]
		if !ok || !found {
			return false
		}
		sum := sha256.Sum256(data)
		if hex.EncodeToString(sum[:]) != want {
			return false
		}
		delete(files, name)
	}
	return len(files) == 0
}

// The client router handles page paths. A stale chunk, a misspelled API
// endpoint or an unknown download must never return HTML.
func pagePath(name string) bool {
	if name == "" || name == "index.html" {
		return true
	}
	first, _, _ := strings.Cut(name, "/")
	switch first {
	case "assets", "api", "edge", "healthz":
		return false
	}
	return fs.ValidPath(strings.TrimSuffix(name, "/")) && !strings.ContainsAny(name, ".\\")
}

func read(root *os.Root, name string) ([]byte, error) {
	entry, err := root.Lstat(name)
	if err != nil || !entry.Mode().IsRegular() || entry.Size() == 0 {
		return nil, errIncomplete
	}
	return root.ReadFile(name)
}

func serve(data []byte, kind, cache string) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", cache)
		w.Header().Set("Content-Type", kind)
		w.Header().Set("X-Content-Type-Options", "nosniff")
		w.Header().Set("Content-Length", strconv.Itoa(len(data)))
		if r.Method != http.MethodHead {
			_, _ = w.Write(data)
		}
	}
}
