// Package edgepkg checks and serves the edge program shipped with the server.
package edgepkg

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"

	"github.com/go-chi/chi/v5"
)

// Package keeps exactly the bytes checked at startup, even during an upgrade.
type Package struct {
	script, archive, checksum, manifest []byte
}

// Load checks the downloads before the server starts. Only development builds
// can run without the directory. Errors are safe to report to the operator.
func Load(dir, build string) (*Package, error) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		if build == "dev" && errors.Is(err, fs.ErrNotExist) {
			return nil, nil
		}
		return nil, errors.New("cannot open the edge directory next to the server")
	}
	defer func() { _ = root.Close() }()

	script, err := read(root, "install.sh", 1<<20)
	if err != nil {
		return nil, err
	}
	archive, err := read(root, "package.tgz", 64<<20)
	if err != nil {
		return nil, err
	}
	checksum, err := read(root, "package.sha256", 65)
	if err != nil {
		return nil, err
	}
	sum := fmt.Sprintf("%x", sha256.Sum256(archive))
	if string(checksum) != sum+"\n" {
		return nil, errors.New("package.sha256 does not match package.tgz")
	}
	version, err := check(archive)
	if err != nil {
		return nil, err
	}
	if build != "dev" && build != version {
		return nil, errors.New("the RELEASE version in package.tgz differs from the server version")
	}
	manifest, err := json.Marshal(map[string]string{"version": version, "sha256": sum})
	if err != nil {
		return nil, errors.New("cannot encode the edge version")
	}
	return &Package{script: script, archive: archive, checksum: checksum, manifest: manifest}, nil
}

func read(root *os.Root, name string, limit int64) ([]byte, error) {
	info, err := root.Lstat(name)
	if err != nil || !info.Mode().IsRegular() {
		return nil, fmt.Errorf("edge/%s is missing or is not a regular file", name)
	}
	file, err := root.Open(name)
	if err != nil {
		return nil, fmt.Errorf("cannot open edge/%s", name)
	}
	defer func() { _ = file.Close() }()
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(data) == 0 || int64(len(data)) > limit {
		return nil, fmt.Errorf("edge/%s is unreadable, empty or too large", name)
	}
	return data, nil
}

// Keep the version format and size limits in step with the edge installer.
var releaseVersion = regexp.MustCompile(`^(0|[1-9][0-9]{0,8})([.](0|[1-9][0-9]{0,8})){2}\n$`)

var errArchive = errors.New("invalid or incomplete package.tgz")

func check(archive []byte) (string, error) {
	z, err := gzip.NewReader(bytes.NewReader(archive))
	if err != nil {
		return "", errArchive
	}
	defer func() { _ = z.Close() }()
	limited := &io.LimitedReader{R: z, N: 256<<20 + 1}
	files := tar.NewReader(limited)
	seen := make(map[string]byte)
	var version string
	var manifest struct{ Version string }
	for {
		header, err := files.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil || len(seen) >= 4096 {
			return "", errArchive
		}
		name := strings.TrimSuffix(header.Name, "/")
		if !fs.ValidPath(name) || strings.Contains(name, "\\") || seen[name] != 0 {
			return "", errArchive
		}
		seen[name] = header.Typeflag
		if header.Typeflag == tar.TypeDir {
			continue
		}
		if header.Typeflag != tar.TypeReg || header.Size == 0 {
			return "", errArchive
		}
		switch name {
		case "RELEASE":
			data, err := io.ReadAll(io.LimitReader(files, 32))
			if err != nil || !releaseVersion.Match(data) {
				return "", errors.New("invalid RELEASE version in package.tgz")
			}
			version = strings.TrimSuffix(string(data), "\n")
		case "package.json":
			data, err := io.ReadAll(io.LimitReader(files, 1<<20))
			if err != nil || header.Size > 1<<20 || json.Unmarshal(data, &manifest) != nil {
				return "", errors.New("invalid package.json in package.tgz")
			}
		}
	}
	// tar ends before gzip. Read the rest to verify the gzip checksum too.
	if _, err := io.Copy(io.Discard, limited); err != nil || limited.N == 0 {
		return "", errArchive
	}
	if version == "" {
		return "", errors.New("missing RELEASE in package.tgz")
	}
	if version != manifest.Version {
		return "", errors.New("package.json and RELEASE versions differ in package.tgz")
	}
	for _, name := range []string{"dist/cli.js", "dist/checkdir-child.js", "node_modules/@agentclientprotocol/codex-acp/dist/index.js"} {
		if seen[name] != tar.TypeReg {
			return "", fmt.Errorf("missing %s in package.tgz", name)
		}
	}
	return version, nil
}

// Routes mounts only the public downloads. All four addresses are reused when
// a server is upgraded, so a cache must not keep an older release.
func (p *Package) Routes(r chi.Router) {
	serve := func(path, kind string, data []byte) {
		send := func(w http.ResponseWriter, req *http.Request) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("Content-Type", kind)
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Content-Length", strconv.Itoa(len(data)))
			if req.Method != http.MethodHead {
				_, _ = w.Write(data)
			}
		}
		r.Get(path, send)
		r.Head(path, send)
	}
	serve("/install.sh", "text/plain; charset=utf-8", p.script)
	serve("/package.tgz", "application/gzip", p.archive)
	serve("/package.sha256", "text/plain; charset=utf-8", p.checksum)
	serve("/version", "application/json", p.manifest)
}
