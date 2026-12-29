// Package webui serves the web build next to the server executable.
package webui

import (
	"bytes"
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
	root, err := os.OpenRoot(dir)
	if err != nil {
		if !required && errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, errors.New("cannot open the web directory next to the server")
	}
	defer func() { _ = root.Close() }()
	index, err := read(root, "index.html")
	beforeHead, _, found := bytes.Cut(index, []byte("<head>"))
	if err != nil || !found || resource.Match(beforeHead) || bytes.Contains(bytes.ToLower(index), []byte("<base")) {
		return nil, errors.New("missing or invalid web/index.html")
	}

	// Include lazy chunks too. Never use a request path as a file name.
	entries, err := fs.ReadDir(root.FS(), "assets")
	if err != nil {
		return nil, errIncomplete
	}
	assets := make(map[string]http.HandlerFunc)
	for _, entry := range entries {
		var kind string
		switch path.Ext(entry.Name()) {
		case ".js":
			kind = "text/javascript; charset=utf-8"
		case ".css":
			kind = "text/css; charset=utf-8"
		default:
			continue
		}
		name := "assets/" + entry.Name()
		data, err := read(root, name)
		if err != nil {
			return nil, errIncomplete
		}
		assets[name] = serve(data, kind, "public, max-age=31536000, immutable")
	}
	hasScript := false
	for _, match := range resource.FindAllSubmatch(index, -1) {
		name, ok := strings.CutPrefix(string(match[2]), "./")
		if !ok || assets[name] == nil {
			return nil, errIncomplete
		}
		if string(match[1]) == "src" && path.Ext(name) == ".js" {
			hasScript = true
		}
	}
	if !hasScript {
		return nil, errIncomplete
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
