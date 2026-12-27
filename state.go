package main

// The cluster as a file: its objects, and what is in its volumes. The web page keeps one in
// the browser, for after a reload. There, pods start again, as after a machine's restart.

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
)

const (
	stateFormat = 1
	mostVolumes = 16 << 20 // bytes in volumes that are kept
)

type saved struct {
	Format  int            `json:"format"`
	Objects map[string][]M `json:"objects"` // resource key -> objects
}

// kept: what isn't made anew by the controllers, or at each start
func kept(rs *Res, o M) bool {
	return !rs.is("events") && !(rs.is("endpoints") && arr(o, "metadata", "ownerReferences") != nil) && !rs.is("endpointslices") && !rs.is("leases") && !deleting(o) &&
		!(rs.is("configmaps") && name(o) == "kube-root-ca.crt") && str(o, "metadata", "labels", "kubernetes.io/bootstrapping") == ""
}

func saveState(volumes bool) ([]byte, error) {
	s := saved{stateFormat, map[string][]M{}}
	st.RLock()
	for _, rs := range resources {
		if s.Objects[rs.key()] != nil {
			continue // another version of the same
		}
		for _, o := range st.listLocked(rs, "") {
			if kept(rs, o) {
				s.Objects[rs.key()] = append(s.Objects[rs.key()], o)
			}
		}
	}
	b, err := json.Marshal(s)
	st.RUnlock()
	if err != nil {
		return nil, err
	}
	var out bytes.Buffer
	z := gzip.NewWriter(&out)
	t := tar.NewWriter(z)
	t.WriteHeader(&tar.Header{Name: "state.json", Mode: 0o600, Size: int64(len(b))})
	t.Write(b)
	total := 0
	if volumes {
		err = filepath.WalkDir(dataDir+"/volumes", func(p string, d fs.DirEntry, err error) error {
			rel, _ := filepath.Rel(dataDir, p)
			if err != nil || rel == "volumes" {
				return nil // it went while we looked
			}
			i, err := d.Info()
			if err != nil {
				return nil
			}
			link, body := "", []byte(nil)
			switch {
			case i.Mode()&fs.ModeSymlink != 0:
				link, _ = os.Readlink(p)
			case i.Mode().IsRegular():
				if total += int(i.Size()); total > mostVolumes {
					return &apiErr{413, "RequestEntityTooLarge", fmt.Sprintf("the volumes hold more than %d MiB", mostVolumes>>20)}
				}
				if body, err = os.ReadFile(p); err != nil {
					return nil
				}
			case !i.IsDir():
				return nil // a socket or the like
			}
			h, err := tar.FileInfoHeader(i, link)
			if err != nil {
				return nil
			}
			h.Name, h.Size = rel, int64(len(body))
			if err := t.WriteHeader(h); err != nil {
				return err
			}
			_, err = t.Write(body)
			return err
		})
		if err != nil {
			return nil, err
		}
	}
	t.Close()
	z.Close()
	return out.Bytes(), nil
}

func loadState(r io.Reader) error {
	z, err := gzip.NewReader(r)
	if err != nil {
		return bad("this is not a saved cluster: %v", err)
	}
	t := tar.NewReader(z)
	var s saved
	for {
		h, err := t.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			return bad("the saved cluster is damaged: %v", err)
		}
		if h.Name == "state.json" {
			if err := json.NewDecoder(t).Decode(&s); err != nil || s.Format != stateFormat {
				return bad("this version can't read that saved cluster")
			}
			continue
		}
		if s.Format == 0 || !filepath.IsLocal(h.Name) || filepath.Dir(h.Name) == "." {
			return bad("the saved cluster has a file out of place: %q", h.Name)
		}
		p := filepath.Join(dataDir, h.Name)
		switch h.Typeflag {
		case tar.TypeDir:
			os.MkdirAll(p, 0o755)
		case tar.TypeSymlink:
			os.Symlink(h.Linkname, p)
			os.Lchown(p, h.Uid, h.Gid)
			continue
		case tar.TypeReg:
			f, err := os.OpenFile(p, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
			if err != nil {
				return err
			}
			_, err = io.Copy(f, t)
			f.Close()
			if err != nil {
				return bad("the saved cluster is damaged: %v", err)
			}
		default:
			continue
		}
		os.Chown(p, h.Uid, h.Gid)
		os.Chmod(p, h.FileInfo().Mode())
		os.Chtimes(p, h.ModTime, h.ModTime)
	}
	if s.Format == 0 {
		return bad("this is not a saved cluster")
	}
	crds := res("customresourcedefinitions")
	put(crds, s.Objects[crds.key()]) // first, for the resources that they make
	syncCRDs()
	st.RLock()
	rss := append([]*Res(nil), resources...)
	st.RUnlock()
	for _, rs := range rss {
		if l := s.Objects[rs.key()]; l != nil && !rs.is("customresourcedefinitions") && !rs.is("pods") {
			put(rs, l)
			delete(s.Objects, rs.key())
		}
	}
	put(res("pods"), s.Objects[res("pods").key()]) // last: what they need is there
	return nil
}

// put adds objects as they were. What is there already stays, but for the nodes.
func put(rs *Res, list []M) {
	st.Lock()
	defer st.Unlock()
	now := st.objs[rs.key()]
	if now == nil {
		now = map[string]M{}
		st.objs[rs.key()] = now
	}
	is := map[string]bool{}
	for _, o := range list {
		k := key(ns(o), name(o))
		is[k] = true
		old, typ := now[k], "ADDED"
		if old != nil && !rs.is("nodes") {
			continue
		}
		if old != nil {
			typ = "MODIFIED"
			set(o, uid(old), "metadata", "uid")
		}
		if rs.is("nodes") {
			delete(o, "status")
		}
		if rs.is("pods") && !finished(o) {
			o["status"] = M{"phase": "Pending", "qosClass": qos(o)}
		}
		st.rv++
		set(o, strconv.Itoa(st.rv), "metadata", "resourceVersion")
		now[k] = o
		st.emit(event{typ, rs, o, old, st.rv})
	}
	if rs.is("nodes") { // those that were taken out
		for k, o := range now {
			if !is[k] {
				st.rv++
				delete(now, k)
				st.emit(event{"DELETED", rs, o, o, st.rv})
			}
		}
	}
}

func state(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case "GET":
		b, err := saveState(r.URL.Query().Get("volumes") != "no")
		if err != nil {
			fail(w, err)
			return
		}
		w.Header().Set("Content-Type", "application/gzip")
		w.Write(b)
	case "POST":
		if err := loadState(r.Body); err != nil {
			fail(w, err)
			return
		}
		send(w, 200, M{"kind": "Status", "apiVersion": "v1", "status": "Success"})
	default:
		fail(w, &apiErr{405, "MethodNotAllowed", "the server does not allow this method on the requested resource"})
	}
}
