package edgepkg_test

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/open-nerve/nerveagents/server/internal/edgepkg"
	"github.com/open-nerve/nerveagents/server/internal/httpx"
)

const (
	version = "1.2.3"
	script  = "#!/bin/sh\nexit 0\n"
)

// Build each fixture in isolation. The server tests also run before the edge is built.
func archive(t *testing.T, release, manifest string, extra ...tar.Header) []byte {
	t.Helper()
	return fixture(t, release, manifest, "", extra...)
}
func fixture(t *testing.T, release, manifest, empty string, extra ...tar.Header) []byte {
	t.Helper()
	var data bytes.Buffer
	zipped := gzip.NewWriter(&data)
	files := tar.NewWriter(zipped)
	add := func(name, body string, kind byte) {
		if name == empty {
			body = ""
		}
		t.Helper()
		require.NoError(t, files.WriteHeader(&tar.Header{Name: name, Typeflag: kind, Size: int64(len(body))}))
		_, err := files.Write([]byte(body))
		require.NoError(t, err)
	}
	if release != "" {
		add("RELEASE", release+"\n", tar.TypeReg)
	}
	add("package.json", fmt.Sprintf("{\"version\":%q}", manifest), tar.TypeReg)
	add("dist/", "", tar.TypeDir)
	add("dist/cli.js", "program", tar.TypeReg)
	add("dist/checkdir-child.js", "child", tar.TypeReg)
	add("node_modules/@agentclientprotocol/codex-acp/dist/index.js", "adapter", tar.TypeReg)
	for _, header := range extra {
		require.NoError(t, files.WriteHeader(&header))
	}
	require.NoError(t, files.Close())
	require.NoError(t, zipped.Close())
	return data.Bytes()
}

func prepare(t *testing.T, data []byte) string {
	t.Helper()
	dir := t.TempDir()
	write(t, dir, "install.sh", []byte(script))
	write(t, dir, "package.tgz", data)
	write(t, dir, "package.sha256", []byte(fmt.Sprintf("%x\n", sha256.Sum256(data))))
	return dir
}

func write(t *testing.T, dir, name string, data []byte) {
	t.Helper()
	require.NoError(t, os.WriteFile(filepath.Join(dir, name), data, 0600))
}

func TestDownloads_Release(t *testing.T) {
	for _, build := range []string{version, "dev"} {
		t.Run(build, func(t *testing.T) {
			data := archive(t, version, version)
			dir := prepare(t, data)
			pkg, err := edgepkg.Load(dir, build)
			require.NoError(t, err)
			require.NotNil(t, pkg)
			// Changing the installation on disk must not mix two releases.
			write(t, dir, "package.tgz", []byte("replaced"))
			write(t, dir, "install.sh", []byte("replaced"))
			for _, base := range []string{"", "/team/lab"} {
				r := chi.NewRouter()
				r.NotFound(httpx.NotFound)
				r.MethodNotAllowed(httpx.MethodNotAllowed)
				r.Route(base+"/edge", pkg.Routes)
				send := func(method, path string) *httptest.ResponseRecorder {
					w := httptest.NewRecorder()
					r.ServeHTTP(w, httptest.NewRequest(method, base+"/edge/"+path, nil))
					return w
				}
				read := func(path, kind string) []byte {
					t.Helper()
					w := send("GET", path)
					require.Equal(t, 200, w.Code)
					assert.Equal(t, kind, w.Header().Get("Content-Type"))
					assert.Empty(t, w.Header().Get("Content-Encoding"))
					assert.Equal(t, "nosniff", w.Header().Get("X-Content-Type-Options"))
					assert.Equal(t, "no-store", w.Header().Get("Cache-Control"))
					assert.Equal(t, strconv.Itoa(w.Body.Len()), w.Header().Get("Content-Length"))
					head := send("HEAD", path)
					require.Equal(t, 200, head.Code)
					assert.Equal(t, w.Header(), head.Header())
					assert.Zero(t, head.Body.Len())
					post := send("POST", path)
					assert.Equal(t, http.StatusMethodNotAllowed, post.Code)
					assert.Equal(t, "GET, HEAD", post.Header().Get("Allow"))
					return w.Body.Bytes()
				}
				assert.Equal(t, script, string(read("install.sh", "text/plain; charset=utf-8")))
				got := read("package.tgz", "application/gzip")
				require.Equal(t, data, got)
				sum := fmt.Sprintf("%x", sha256.Sum256(got))
				assert.Equal(t, sum+"\n", string(read("package.sha256", "text/plain; charset=utf-8")))
				var meta map[string]string
				require.NoError(t, json.Unmarshal(read("version", "application/json"), &meta))
				assert.Equal(t, map[string]string{"version": version, "sha256": sum}, meta)
				for _, path := range []string{"", "version/", "package.json", "../install.sh", "%2e%2e/install.sh"} {
					assert.Equal(t, http.StatusNotFound, send("GET", path).Code)
				}
			}
		})
	}
}

func TestDownloads_Absent(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "edge")
	pkg, err := edgepkg.Load(missing, "dev")
	require.NoError(t, err)
	assert.Nil(t, pkg)
	pkg, err = edgepkg.Load(missing, version)
	require.Error(t, err)
	assert.Nil(t, pkg)
	assert.Contains(t, err.Error(), "edge")
	assert.NotContains(t, err.Error(), missing)
	_, err = edgepkg.Load(t.TempDir(), "dev")
	require.Error(t, err)
}

func TestDownloads_Incomplete(t *testing.T) {
	data := archive(t, version, version)
	for _, name := range []string{"install.sh", "package.tgz", "package.sha256"} {
		t.Run(name, func(t *testing.T) {
			dir := prepare(t, data)
			file := filepath.Join(dir, name)
			require.NoError(t, os.Remove(file))
			check := func() {
				t.Helper()
				pkg, err := edgepkg.Load(dir, version)
				require.Error(t, err)
				assert.Nil(t, pkg)
				assert.Contains(t, err.Error(), name)
				assert.NotContains(t, err.Error(), dir)
			}
			check()
			write(t, dir, name, nil)
			check()
			require.NoError(t, os.Remove(file))
			require.NoError(t, os.Symlink("other", file))
			write(t, dir, "other", []byte(script))
			check()
		})
	}
}

func TestDownloads_Checksum(t *testing.T) {
	data := archive(t, version, version)
	sum := fmt.Sprintf("%x", sha256.Sum256(data))
	dir := prepare(t, data)
	for _, bad := range []string{sum, strings.ToUpper(sum) + "\n", sum + "\n\n", strings.Repeat("a", 64) + "\n", "hidden"} {
		write(t, dir, "package.sha256", []byte(bad))
		_, err := edgepkg.Load(dir, version)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "package.sha256")
		assert.NotContains(t, err.Error(), "hidden")
	}
}

func TestDownloads_InvalidArchive(t *testing.T) {
	valid := archive(t, version, version)
	for _, tc := range []struct {
		problem     string
		data        []byte
		build, hint string
	}{
		{"wrong build", valid, "1.2.4", "version"},
		{"missing release", archive(t, "", version), version, "RELEASE"},
		{"different manifest", archive(t, version, "hidden"), version, "version"},
		{"invalid version", archive(t, "01.2.3", "01.2.3"), "dev", "version"},
		{"duplicate", archive(t, version, version, tar.Header{Name: "RELEASE", Typeflag: tar.TypeReg}), version, "package.tgz"},
		{"unsafe name", archive(t, version, version, tar.Header{Name: "../hidden", Typeflag: tar.TypeReg}), version, "package.tgz"},
		{"duplicate directory", archive(t, version, version, tar.Header{Name: "dist/", Typeflag: tar.TypeDir}), version, "package.tgz"},
		{"link", archive(t, version, version, tar.Header{Name: "link", Typeflag: tar.TypeSymlink, Linkname: "hidden"}), version, "package.tgz"},
		{"not gzip", []byte("hidden"), version, "package.tgz"},
		{"truncated", valid[:len(valid)-2], version, "package.tgz"},
	} {
		t.Run(tc.problem, func(t *testing.T) {
			dir := prepare(t, tc.data)
			pkg, err := edgepkg.Load(dir, tc.build)
			require.Error(t, err)
			assert.Nil(t, pkg)
			assert.Contains(t, err.Error(), tc.hint)
			assert.NotContains(t, err.Error(), dir)
			assert.NotContains(t, err.Error(), "hidden")
		})
	}
}

func TestRefuseEmptyProgram(t *testing.T) {
	for _, path := range []string{"dist/cli.js", "dist/checkdir-child.js", "node_modules/@agentclientprotocol/codex-acp/dist/index.js"} {
		_, err := edgepkg.Load(prepare(t, fixture(t, version, version, path)), version)
		require.Error(t, err, path)
	}
}
