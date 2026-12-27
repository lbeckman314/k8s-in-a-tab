package main

// Images that are brought in while the cluster runs: the web page has no registry to pull
// from, so people drop in what "docker save" wrote.

import (
	"archive/tar"
	"bufio"
	"compress/gzip"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"runtime"
	"sort"
	"strings"

	"golang.org/x/sys/unix"
)

const mostJSON = 4 << 20 // bytes of a manifest or an image's configuration

var tagName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./:@-]*$`) // the page puts it in a command
var layerName = regexp.MustCompile(`^(blobs/sha256/)?[A-Za-z0-9_.+-]{1,200}(/layer\.tar|\.tar)?$`)

// layerDir is where a layer goes: its name in the archive is a hash of what is in it
func layerDir(member string) string {
	return dataDir + "/layers/" + strings.NewReplacer("blobs/sha256/", "", "/layer.tar", "").Replace(member)
}

func freeBytes() int64 {
	var s unix.Statfs_t
	if unix.Statfs(dataDir, &s) != nil {
		return 0
	}
	return int64(s.Bavail) * int64(s.Bsize)
}

// loadImage reads an archive once, as it comes: its layers are unpacked right away, as there
// is no room to keep the archive too. Which files are layers is known only at the end.
func loadImage(r io.Reader) (names []string, err error) {
	b := bufio.NewReaderSize(r, 1<<16)
	r = b
	if m, _ := b.Peek(2); len(m) == 2 && m[0] == 0x1f && m[1] == 0x8b {
		z, err := gzip.NewReader(b)
		if err != nil {
			return nil, bad("this file is damaged: %v", err)
		}
		r = z
	}
	fresh := map[string]string{} // layer in the archive -> where it is unpacked
	small := map[string][]byte{}
	defer func() {
		for _, d := range fresh {
			os.RemoveAll(d)
		}
		if errors.Is(err, unix.ENOSPC) {
			err = &apiErr{413, "RequestEntityTooLarge", fmt.Sprintf("the image does not fit: unpacked it can take %d MiB here", freeBytes()>>20)}
		}
	}()
	t := tar.NewReader(r)
	for {
		h, err := t.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, bad("this is not an image archive, or it is damaged: %v", err)
		}
		if h.Typeflag != tar.TypeReg || !layerName.MatchString(h.Name) || h.Name == "repositories" {
			continue
		}
		b := bufio.NewReaderSize(t, 1<<10)
		if m, _ := b.Peek(1); len(m) == 0 || m[0] == '{' || m[0] == '[' {
			if h.Size <= mostJSON {
				if small[h.Name], err = io.ReadAll(b); err != nil {
					return nil, bad("this file is damaged: %v", err)
				}
			}
			continue
		}
		if m, _ := b.Peek(512); h.Name == "VERSION" || len(m) < 2 || len(m) < 512 && m[0] != 0x1f {
			continue
		}
		d := layerDir(h.Name)
		if _, err := os.Stat(d); err == nil || fresh[h.Name] != "" {
			continue
		}
		fresh[h.Name] = d + ".new"
		if err := unpack(d+".new", b); err != nil {
			if errors.Is(err, unix.ENOSPC) {
				return nil, err
			}
			return nil, bad("a layer can't be unpacked: %v", err)
		}
	}
	var m manifest
	if json.Unmarshal(small["manifest.json"], &m) != nil || len(m) == 0 {
		return nil, bad("this is not an image archive: make one with docker save")
	}
	for _, e := range m {
		i := &image{}
		c := struct {
			Architecture string
			Config       any
		}{Config: &i.config}
		if json.Unmarshal(small[e.Config], &c) != nil {
			return nil, bad("the image has no configuration")
		}
		if c.Architecture != "" && c.Architecture != runtime.GOARCH {
			return nil, bad("this image is for %s, and here it has to be for %s: get it with docker pull --platform linux/%s", c.Architecture, runtime.GOARCH, runtime.GOARCH)
		}
		if len(e.RepoTags) == 0 {
			return nil, bad("the image has no name: give docker save its name and tag, not its ID")
		}
		for _, tag := range e.RepoTags {
			if !tagName.MatchString(tag) {
				return nil, bad("the image has an odd name: %q", tag)
			}
		}
		for _, l := range e.Layers {
			if !layerName.MatchString(l) {
				return nil, bad("the image has a layer with an odd name: %q", l)
			}
			d := layerDir(l)
			if n := fresh[l]; n != "" {
				if err := os.Rename(n, d); err != nil {
					return nil, err
				}
				delete(fresh, l)
			} else if _, err := os.Stat(d); err != nil {
				return nil, bad("the archive has no layer %q", l)
			}
			i.layers = append(i.layers, d)
		}
		images_.Lock()
		for _, tag := range e.RepoTags {
			images_.m[imageName(tag)] = i
			names = append(names, imageName(tag))
		}
		images_.Unlock()
	}
	return names, nil
}

// images: GET lists them, and how much room there is; POST adds those of an archive
func imageFiles(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "GET":
		images_.Lock()
		set := map[string]bool{}
		for n := range images_.m {
			set[n] = true
		}
		for n := range images_.tars {
			set[n] = true
		}
		images_.Unlock()
		names := []string{}
		for n := range set {
			names = append(names, n)
		}
		sort.Strings(names)
		send(w, 200, M{"images": names, "freeBytes": freeBytes()})
	case "POST":
		names, err := loadImage(r.Body)
		if err != nil {
			fail(w, err)
			return
		}
		send(w, 200, M{"images": names, "freeBytes": freeBytes()})
	default:
		fail(w, &apiErr{405, "MethodNotAllowed", "the server does not allow this method on the requested resource"})
	}
}

