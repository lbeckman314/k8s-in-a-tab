package main

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

type image struct {
	layers []string // directories, lowest first
	config struct {
		User       string
		Env        []string
		Entrypoint []string
		Cmd        []string
		WorkingDir string
	}
}

var images_ = struct {
	sync.Mutex
	m    map[string]*image
	tars map[string]string // name -> archive that holds it
}{m: map[string]*image{}, tars: map[string]string{}}

func imageName(s string) string {
	s, _, _ = strings.Cut(s, "@")
	s = strings.TrimPrefix(strings.TrimPrefix(s, "docker.io/"), "library/")
	if !strings.Contains(s[strings.LastIndex(s, "/")+1:], ":") {
		s += ":latest"
	}
	return s
}

type manifest []struct {
	Config   string
	RepoTags []string
	Layers   []string
}

func members(file string, f func(h *tar.Header, r io.Reader) error) error {
	fd, err := os.Open(file)
	if err != nil {
		return err
	}
	defer fd.Close()
	t := tar.NewReader(fd)
	for {
		h, err := t.Next()
		if err == io.EOF {
			return nil
		}
		if err == nil {
			err = f(h, t)
		}
		if err != nil {
			return err
		}
	}
}
func readManifest(file string) (m manifest) {
	members(file, func(h *tar.Header, r io.Reader) error {
		if h.Name == "manifest.json" {
			return json.NewDecoder(r).Decode(&m)
		}
		return nil
	})
	return
}

// findImages looks which images are in the archives; they are unpacked when a pod needs them.
func findImages(dir string) {
	fs, _ := filepath.Glob(dir + "/*.tar")
	images_.Lock()
	defer images_.Unlock()
	for _, f := range fs {
		for _, m := range readManifest(f) {
			for _, t := range m.RepoTags {
				images_.tars[imageName(t)] = f
			}
		}
	}
}

func getImage(ref string) (*image, error) {
	n := imageName(ref)
	images_.Lock()
	defer images_.Unlock()
	if i := images_.m[n]; i != nil {
		return i, nil
	}
	file := images_.tars[n]
	if file == "" {
		return nil, fmt.Errorf("no image %q on this node", ref)
	}
	i := &image{}
	want := map[string]string{} // member of the archive -> directory
	for _, m := range readManifest(file) {
		for _, t := range m.RepoTags {
			if imageName(t) != n {
				continue
			}
			for _, l := range m.Layers {
				d := dataDir + "/layers/" + strings.NewReplacer("blobs/sha256/", "", "/layer.tar", "").Replace(l)
				i.layers = append(i.layers, d)
				if _, err := os.Stat(d); err != nil {
					want[l] = d
				}
			}
			want[m.Config] = ""
		}
	}
	err := members(file, func(h *tar.Header, r io.Reader) error {
		d, ok := want[h.Name]
		if !ok {
			return nil
		}
		if d == "" {
			return json.NewDecoder(r).Decode(&struct{ Config any }{&i.config})
		}
		if err := unpack(d+".tmp", r); err != nil {
			return err
		}
		return os.Rename(d+".tmp", d)
	})
	if err != nil {
		return nil, err
	}
	images_.m[n] = i
	return i, nil
}

func unpack(dir string, r io.Reader) error {
	b := bufio.NewReaderSize(r, 1<<16)
	r = b
	if m, _ := b.Peek(2); len(m) == 2 && m[0] == 0x1f && m[1] == 0x8b {
		g, err := gzip.NewReader(b)
		if err != nil {
			return err
		}
		r = g
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	root, err := os.OpenRoot(dir) // nothing in a layer gets out of its directory
	if err != nil {
		return err
	}
	defer root.Close()
	t := tar.NewReader(r)
	for {
		h, err := t.Next()
		if err == io.EOF {
			return nil
		}
		if err != nil {
			return err
		}
		n := strings.TrimPrefix(filepath.Clean("/"+h.Name), "/")
		if n == "" {
			continue
		}
		base := filepath.Base(n)
		root.MkdirAll(filepath.Dir(n), 0o755)
		if base == ".wh..wh..opq" {
			if f, err := root.Open(filepath.Dir(n)); err == nil {
				unix.Fsetxattr(int(f.Fd()), "trusted.overlay.opaque", []byte("y"), 0)
				f.Close()
			}
			continue
		}
		parent, err := root.Open(filepath.Dir(n))
		if err != nil {
			return err
		}
		at := int(parent.Fd())
		mode := uint32(h.Mode & 0o7777)
		if w, ok := strings.CutPrefix(base, ".wh."); ok {
			unix.Mknodat(at, w, unix.S_IFCHR, 0)
			parent.Close()
			continue
		}
		switch h.Typeflag {
		case tar.TypeDir:
			root.Mkdir(n, 0o755)
		case tar.TypeSymlink:
			err = unix.Symlinkat(h.Linkname, at, base)
		case tar.TypeLink:
			err = root.Link(strings.TrimPrefix(filepath.Clean("/"+h.Linkname), "/"), n)
		case tar.TypeReg:
			var f *os.File
			if f, err = root.OpenFile(n, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600); err == nil {
				_, err = io.Copy(f, t)
				f.Close()
			}
		case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
			parent.Close()
			continue
		}
		if err == nil && h.Typeflag != tar.TypeLink {
			unix.Fchownat(at, base, h.Uid, h.Gid, unix.AT_SYMLINK_NOFOLLOW)
			if h.Typeflag != tar.TypeSymlink {
				unix.Fchmodat(at, base, mode, 0)
			}
			ts := unix.NsecToTimespec(h.ModTime.UnixNano())
			unix.UtimesNanoAt(at, base, []unix.Timespec{ts, ts}, unix.AT_SYMLINK_NOFOLLOW)
			if c := h.PAXRecords["SCHILY.xattr.security.capability"]; c != "" {
				unix.Setxattr(filepath.Join(dir, n), "security.capability", []byte(c), 0)
			}
		}
		parent.Close()
		if err != nil {
			return fmt.Errorf("%s: %w", h.Name, err)
		}
	}
}

var _ = time.Now
