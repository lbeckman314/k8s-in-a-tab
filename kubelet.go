package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"golang.org/x/sys/unix"
)

type running struct {
	p       M
	node    string
	dir     string
	ip      string
	stop    chan struct{} // closed when the pod is deleted
	once    sync.Once
	grace   int
	mu      sync.Mutex
	pids    map[string]int
	status  map[string]M  // container -> its status
	late    chan struct{} // closed at the pod's activeDeadlineSeconds
	timed   sync.Once
	mounted bool              // its volumes are there
	sigs    map[string]string // volume -> what its files were made of
}

var pods = struct {
	sync.Mutex
	m map[string]*running
}{m: map[string]*running{}}

// syncPods starts new pods and stops deleted ones.
func syncPods() {
	seen := map[string]bool{}
	for _, p := range st.list(res("pods"), "") {
		u := uid(p)
		seen[u] = true
		pods.Lock()
		r := pods.m[u]
		on, known := nodeOf(str(p, "spec", "nodeName"))
		if r == nil && known && !deleting(p) && !finished(p) {
			r = &running{p: p, node: str(p, "spec", "nodeName"), dir: dataDir + "/pods/" + u, stop: make(chan struct{}), late: make(chan struct{}), sigs: map[string]string{}, pids: map[string]int{}, status: map[string]M{}}
			pods.m[u] = r
			go r.run()
			r = nil
		}
		pods.Unlock()
		if r != nil && !deleting(p) && !on.stopped {
			r.refresh(p)
			if d, ok := num(p, "spec", "activeDeadlineSeconds"); ok {
				if t, err := time.Parse(time.RFC3339, str(p, "status", "startTime")); err == nil {
					if left := time.Until(t.Add(time.Duration(d) * time.Second)); left <= 0 {
						r.timed.Do(func() { close(r.late) })
					} else {
						time.AfterFunc(left, st.kick)
					}
				}
			}
		}
		if deleting(p) {
			if r != nil && on.stopped {
				continue // nobody there to end it
			} else if r != nil {
				r.end(numOr(p, 30, "metadata", "deletionGracePeriodSeconds"))
			} else {
				st.delete(res("pods"), ns(p), name(p), 0)
			}
		}
	}
	pods.Lock()
	for u, r := range pods.m {
		if !seen[u] {
			r.end(0)
		}
	}
	pods.Unlock()
}
func (r *running) end(grace int) { r.once.Do(func() { r.grace = grace; close(r.stop) }) }
func (r *running) ending() bool {
	select {
	case <-r.stop:
		return true
	default:
		return false
	}
}

// over: the pod ran for as long as it may
func (r *running) over() bool {
	select {
	case <-r.late:
		return true
	default:
		return false
	}
}

func (r *running) set(f func(s M)) {
	st.update(res("pods"), ns(r.p), name(r.p), func(o M) (M, error) {
		if uid(o) != uid(r.p) {
			return o, nil
		}
		s := obj(o, "status")
		f(s)
		var init, cs A
		n, _ := nodeOf(r.node)
		all, begun, todo := !n.down, true, []string{}
		r.mu.Lock()
		for _, c := range arr(o, "spec", "initContainers") {
			if x := r.status[str(c, "name")]; x != nil {
				init = append(init, clone(x))
				if numOr(x, 1, "state", "terminated", "exitCode") != 0 && str(c, "restartPolicy") != "Always" {
					begun, todo = false, append(todo, str(c, "name"))
				}
			} else {
				begun, todo = false, append(todo, str(c, "name"))
				init = append(init, waiting(c, "PodInitializing"))
			}
		}
		for _, c := range arr(o, "spec", "containers") {
			x := r.status[str(c, "name")]
			if x == nil {
				x = waiting(c, "ContainerCreating")
				if !begun {
					x = waiting(c, "PodInitializing")
				}
			}
			all = all && boolean(x, "ready")
			cs = append(cs, clone(x))
		}
		r.mu.Unlock()
		if init != nil {
			s["initContainerStatuses"] = init
		}
		s["containerStatuses"] = cs
		ph := str(s, "phase")
		ready := condition("Initialized", begun, "")
		if !begun {
			ready["reason"], ready["message"] = "ContainersNotInitialized", fmt.Sprintf("containers with incomplete status: %v", todo)
		}
		setConditions(o, condition("PodScheduled", true, ""), ready, condition("ContainersReady", all && ph == "Running", ""), condition("Ready", all && ph == "Running", ""))
		return o, nil
	})
}
func waiting(c any, why string) M {
	return M{"name": str(c, "name"), "image": str(c, "image"), "imageID": "", "ready": false, "started": false, "restartCount": 0, "state": M{"waiting": M{"reason": why}}}
}

func (r *running) run() {
	defer r.clean()
	os.MkdirAll(r.dir, 0o755)
	n, _ := nodeOf(r.node)
	st.update(res("pods"), ns(r.p), name(r.p), func(o M) (M, error) {
		set(o, stamp(), "status", "startTime")
		set(o, n.ip(), "status", "hostIP")
		return o, nil
	})
	ip := n.ip()
	if !boolean(r.p, "spec", "hostNetwork") {
		var err error
		ip, err = podNetwork(r.dir+"/net", n.i)
		if err != nil {
			r.fail("NetworkFailed", err)
			return
		}
	}
	r.mu.Lock()
	r.ip = ip
	r.mu.Unlock()
	r.set(func(s M) { s["podIP"] = r.ip; s["podIPs"] = A{M{"ip": r.ip}} })
	r.p = st.get(res("pods"), ns(r.p), name(r.p))
	if r.p == nil {
		return
	}
	var vols map[string]string
	for { // volumes can wait for a claim, a config map or a secret
		var err error
		if vols, err = r.volumes(); err == nil {
			break
		}
		record(r.p, "Pod", "Warning", "FailedMount", err.Error())
		select {
		case <-r.stop:
			return
		case <-time.After(time.Second):
		}
	}
	r.mu.Lock()
	r.mounted = true
	r.mu.Unlock()
	policy := str(r.p, "spec", "restartPolicy")
	side := sync.WaitGroup{}
	quit := make(chan struct{})
	for _, c := range arr(r.p, "spec", "initContainers") {
		c := c.(M)
		if str(c, "restartPolicy") == "Always" { // a sidecar: it starts first and stops last
			up := make(chan struct{})
			side.Add(1)
			go func() { defer side.Done(); r.container(c, vols, "Always", up, quit) }()
			<-up
			continue
		}
		p := policy
		if p == "Always" {
			p = "OnFailure"
		}
		if code := r.container(c, vols, p, nil, nil); code != 0 {
			close(quit)
			side.Wait()
			r.finish(false)
			return
		}
	}
	codes := make(chan int)
	cs := arr(r.p, "spec", "containers")
	for _, c := range cs {
		go func() { codes <- r.container(c.(M), vols, policy, nil, nil) }()
	}
	bad := false
	for range cs {
		bad = <-codes != 0 || bad
	}
	close(quit)
	side.Wait()
	r.finish(!bad)
}
func (r *running) finish(ok bool) {
	if r.ending() {
		return
	}
	r.set(func(s M) {
		s["phase"] = map[bool]string{true: "Succeeded", false: "Failed"}[ok]
		if r.over() {
			s["phase"], s["reason"], s["message"] = "Failed", "DeadlineExceeded", "Pod was active on the node longer than the specified deadline"
		}
	})
}
func (r *running) fail(why string, err error) {
	record(r.p, "Pod", "Warning", why, err.Error())
	r.set(func(s M) { s["phase"], s["reason"], s["message"] = "Failed", why, err.Error() })
}
func qos(o M) string {
	any, all := false, true
	for _, l := range []string{"initContainers", "containers"} {
		for _, c := range arr(o, "spec", l) {
			for _, k := range []string{"cpu", "memory"} {
				q, m := quantity(or2(get(c, "resources", "requests", k))), quantity(or2(get(c, "resources", "limits", k)))
				any = any || q > 0 || m > 0
				all = all && m > 0 && q == m
			}
		}
	}
	if !any {
		return "BestEffort"
	} else if all {
		return "Guaranteed"
	}
	return "Burstable"
}
func or2(v any) any {
	if v == nil {
		return 0
	}
	return v
}

// clean keeps the logs until the pod is deleted.
func (r *running) clean() {
	if r.ip != "" && !boolean(r.p, "spec", "hostNetwork") {
		dropNetwork(r.dir+"/net", r.ip)
	}
	fs, _ := filepath.Glob(r.dir + "/vol/*") // those in memory
	for _, f := range fs {
		unix.Unmount(f, unix.MNT_DETACH)
	}
	for _, d := range []string{"ctr", "vol"} {
		os.RemoveAll(filepath.Join(r.dir, d))
	}
	cgs, _ := filepath.Glob(cgroot + "/" + uid(r.p) + "/*/")
	for _, c := range append(cgs, cgroot+"/"+uid(r.p)) {
		syscall.Rmdir(c)
	}
	if !r.ending() {
		<-r.stop
	}
	os.RemoveAll(r.dir)
	if p := st.get(res("pods"), ns(r.p), name(r.p)); p != nil && uid(p) == uid(r.p) {
		st.delete(res("pods"), ns(p), name(p), 0)
	}
	pods.Lock()
	delete(pods.m, uid(r.p))
	pods.Unlock()
}
func dropVolume(p string) {
	if strings.HasPrefix(p, dataDir+"/volumes/pvc-") {
		os.RemoveAll(p)
	}
}

// Volumes: every one is a directory or a file on this machine.
func (r *running) volumes() (map[string]string, error) {
	out := map[string]string{}
	n := ns(r.p)
	for _, v := range arr(r.p, "spec", "volumes") {
		nm := str(v, "name")
		d := r.dir + "/vol/" + nm
		if h := obj(v, "hostPath"); h != nil {
			d = str(h, "path")
			if t := str(h, "type"); t == "DirectoryOrCreate" {
				os.MkdirAll(d, 0o755)
			}
			if _, err := os.Stat(d); err != nil {
				return nil, err
			}
			out[nm] = d
			continue
		}
		files, _, err := r.files(r.p, v)
		switch {
		case err != nil:
			return nil, err
		case files != nil:
			os.MkdirAll(d, 0o755)
			writeFiles(d, files)
		case get(v, "persistentVolumeClaim") != nil:
			c := st.get(res("persistentvolumeclaims"), n, str(v, "persistentVolumeClaim", "claimName"))
			pv := st.get(res("persistentvolumes"), "", str(c, "spec", "volumeName"))
			if c == nil || pv == nil {
				return nil, fmt.Errorf("the claim %q isn't bound", str(v, "persistentVolumeClaim", "claimName"))
			}
			d = str(pv, "spec", "hostPath", "path")
			if _, e := os.Stat(d); e != nil {
				os.MkdirAll(d, 0o777)
				os.Chmod(d, 0o777)
			}
		default: // emptyDir
			if _, e := os.Stat(d); e != nil {
				os.MkdirAll(d, 0o777)
				if str(v, "emptyDir", "medium") == "Memory" {
					data := "mode=0777"
					if l := get(v, "emptyDir", "sizeLimit"); l != nil {
						data += fmt.Sprintf(",size=%d", int(quantity(l)))
					}
					if err := unix.Mount("tmpfs", d, "tmpfs", unix.MS_NOSUID|unix.MS_NODEV, data); err != nil {
						return nil, err
					}
				}
				os.Chmod(d, 0o777)
			}
		}
		r.giveGroup(d)
		out[nm] = d
	}
	d := r.dir + "/vol/.token"
	putFile(d+"/token", []byte(podToken(r.p, nil)), 0o644)
	putFile(d+"/namespace", []byte(n), 0o644)
	putFile(d+"/ca.crt", caPEM, 0o644)
	out[".token"] = d
	return out, nil
}

// giveGroup makes a volume belong to the fsGroup of the pod.
func (r *running) giveGroup(d string) {
	fsg, ok := num(r.p, "spec", "securityContext", "fsGroup")
	if !ok {
		return
	}
	filepath.WalkDir(d, func(p string, e os.DirEntry, err error) error {
		if err == nil {
			unix.Lchown(p, -1, fsg)
			if e.IsDir() {
				os.Chmod(p, 0o2777)
			}
		}
		return nil
	})
}

type file struct {
	data []byte // nil: a token, which stays as it is once it is there
	mode int
	aud  A
	p    M
}

// files are what a volume has of config maps, secrets, the pod itself or its tokens, by path; nil if it is
// another kind of volume. The string changes with them.
func (r *running) files(p M, v any) (map[string]file, string, error) {
	out, sig := map[string]file{}, ""
	at := func(i any) string { return filepath.Clean("/" + str(i, "path")) }
	source := func(kind, plural, nm string, x any, mode int) error {
		o := st.get(res(plural), ns(p), nm)
		sig += plural + "/" + nm + "@" + str(o, "metadata", "resourceVersion") + " "
		if o == nil {
			if boolean(x, "optional") {
				return nil
			}
			return fmt.Errorf("%s %q not found", kind, nm)
		}
		items := arr(x, "items")
		if len(items) == 0 {
			for _, f := range []string{"data", "binaryData"} {
				for k := range obj(o, f) {
					items = append(items, M{"key": k, "path": k})
				}
			}
		}
		for _, i := range items {
			var b []byte
			k := str(i, "key")
			if s, ok := get(o, "data", k).(string); ok && plural == "configmaps" {
				b = []byte(s)
			} else if ok {
				b, _ = base64.StdEncoding.DecodeString(s)
			} else if s, ok := get(o, "binaryData", k).(string); ok {
				b, _ = base64.StdEncoding.DecodeString(s)
			} else if boolean(x, "optional") {
				continue
			} else {
				return fmt.Errorf("%s has no key %q", name(o), k)
			}
			out[at(i)] = file{data: append([]byte{}, b...), mode: numOr(i, mode, "mode")}
		}
		return nil
	}
	down := func(x any, mode int) {
		for _, i := range arr(x, "items") {
			var s string
			if f := obj(i, "resourceFieldRef"); f != nil {
				s = r.resource(nil, f)
			} else {
				s = r.field(p, str(i, "fieldRef", "fieldPath"))
			}
			sig += s + " "
			out[at(i)] = file{data: []byte(s), mode: numOr(i, mode, "mode")}
		}
	}
	var err error
	if x := get(v, "configMap"); x != nil {
		err = source("configmap", "configmaps", str(x, "name"), x, numOr(x, 0o644, "defaultMode"))
	} else if x := get(v, "secret"); x != nil {
		err = source("secret", "secrets", str(x, "secretName"), x, numOr(x, 0o644, "defaultMode"))
	} else if x := get(v, "downwardAPI"); x != nil {
		down(x, numOr(x, 0o644, "defaultMode"))
	} else if x := get(v, "projected"); x != nil {
		mode := numOr(x, 0o644, "defaultMode")
		for _, s := range arr(x, "sources") {
			if x := get(s, "configMap"); x != nil && err == nil {
				err = source("configmap", "configmaps", str(x, "name"), x, mode)
			}
			if x := get(s, "secret"); x != nil && err == nil {
				err = source("secret", "secrets", str(x, "name"), x, mode)
			}
			if x := get(s, "downwardAPI"); x != nil {
				down(x, mode)
			}
			if x := get(s, "serviceAccountToken"); x != nil {
				var aud A
				if s := str(x, "audience"); s != "" {
					aud = A{s}
				}
				out[at(x)] = file{mode: mode, aud: aud, p: p}
			}
		}
	} else {
		return nil, "", nil
	}
	return out, sig, err
}

// writeFiles leaves just these files in a volume. Each is replaced as a whole, so nobody reads half of one.
func writeFiles(d string, files map[string]file) {
	filepath.WalkDir(d, func(p string, e os.DirEntry, err error) error {
		if err == nil && !e.IsDir() {
			if _, ok := files[strings.TrimPrefix(p, d)]; !ok {
				os.Remove(p)
			}
		}
		return nil
	})
	for at, f := range files {
		p := d + at
		old, err := os.ReadFile(p)
		if f.data == nil {
			if err == nil {
				continue
			}
			f.data = []byte(podToken(f.p, f.aud))
		} else if err == nil && bytes.Equal(old, f.data) {
			continue
		}
		putFile(p+"..new", f.data, f.mode)
		os.Rename(p+"..new", p)
	}
}

// refresh brings the files in a running pod's volumes up to date.
func (r *running) refresh(p M) {
	r.mu.Lock()
	mounted := r.mounted
	r.mu.Unlock()
	if !mounted {
		return
	}
	for _, v := range arr(p, "spec", "volumes") {
		files, sig, err := r.files(p, v)
		if files == nil || err != nil || r.sigs[str(v, "name")] == sig {
			continue
		}
		d := r.dir + "/vol/" + str(v, "name")
		writeFiles(d, files)
		r.giveGroup(d)
		r.sigs[str(v, "name")] = sig
	}
}
func putFile(p string, b []byte, mode int) {
	os.MkdirAll(filepath.Dir(p), 0o755)
	os.WriteFile(p, b, 0o644)
	os.Chmod(p, os.FileMode(mode))
}
func (r *running) field(p M, f string) string {
	switch f {
	case "metadata.labels", "metadata.annotations":
		var s []string
		for k, v := range obj(p, strings.Split(f, ".")...) {
			s = append(s, fmt.Sprintf("%s=%q", k, v))
		}
		sort.Strings(s)
		return strings.Join(s, "\n")
	case "status.podIP", "status.podIPs":
		return r.ip
	case "status.hostIP", "status.hostIPs":
		return str(p, "status", "hostIP")
	}
	if i := strings.Index(f, "['"); i > 0 {
		return str(p, append(strings.Split(f[:i], "."), strings.Trim(f[i:], "[]'"))...)
	}
	if v := get(p, strings.Split(f, ".")...); v != nil {
		return fmt.Sprint(v)
	}
	return ""
}

// resource is a request or limit of a container, or what the node has if there is no limit, in the unit asked for.
func (r *running) resource(c M, ref any) string {
	if nm := str(ref, "containerName"); nm != "" {
		for _, l := range []string{"initContainers", "containers"} {
			for _, x := range arr(r.p, "spec", l) {
				if str(x, "name") == nm {
					c = x.(M)
				}
			}
		}
	}
	kind, what, _ := strings.Cut(str(ref, "resource"), ".")
	v := get(c, "resources", kind, what)
	if v == nil && kind == "limits" {
		v = get(st.get(res("nodes"), "", r.node), "status", "allocatable", what)
	}
	unit := quantity(ref.(M)["divisor"])
	if unit <= 0 {
		unit = 1
	}
	return strconv.Itoa(int(math.Ceil(quantity(v)/unit - 1e-9)))
}

func (r *running) env(c M, img *image) ([]string, error) {
	vals := map[string]string{"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOSTNAME": hostname(r.p), "KUBERNETES_SERVICE_HOST": apiIP, "KUBERNETES_SERVICE_PORT": "443", "KUBERNETES_SERVICE_PORT_HTTPS": "443",
		"KUBERNETES_PORT": "tcp://" + apiIP + ":443", "KUBERNETES_PORT_443_TCP": "tcp://" + apiIP + ":443", "KUBERNETES_PORT_443_TCP_ADDR": apiIP, "KUBERNETES_PORT_443_TCP_PORT": "443", "KUBERNETES_PORT_443_TCP_PROTO": "tcp"}
	if get(r.p, "spec", "enableServiceLinks") != false {
		for _, s := range st.list(res("services"), ns(r.p)) {
			if ip := str(s, "spec", "clusterIP"); ip != "" && ip != "None" && len(arr(s, "spec", "ports")) > 0 {
				k := strings.ToUpper(strings.ReplaceAll(name(s), "-", "_"))
				pt := strconv.Itoa(numOr(arr(s, "spec", "ports")[0], 0, "port"))
				vals[k+"_SERVICE_HOST"], vals[k+"_SERVICE_PORT"], vals[k+"_PORT"] = ip, pt, "tcp://"+ip+":"+pt
				for _, q := range arr(s, "spec", "ports") {
					pt, proto := strconv.Itoa(numOr(q, 0, "port")), strings.ToLower(or(str(q, "protocol"), "TCP"))
					if nm := str(q, "name"); nm != "" {
						vals[k+"_SERVICE_PORT_"+strings.ToUpper(strings.ReplaceAll(nm, "-", "_"))] = pt
					}
					one := k + "_PORT_" + pt + "_" + strings.ToUpper(proto)
					vals[one], vals[one+"_PROTO"], vals[one+"_PORT"], vals[one+"_ADDR"] = proto+"://"+ip+":"+pt, proto, pt, ip
				}
			}
		}
	}
	for _, e := range img.config.Env {
		k, v, _ := strings.Cut(e, "=")
		vals[k] = v
	}
	load := func(plural, nm string, x any, f func(string, string)) error {
		o := st.get(res(plural), ns(r.p), nm)
		if o == nil {
			if boolean(x, "optional") {
				return nil
			}
			return fmt.Errorf("%s %q not found", strings.TrimSuffix(plural, "s"), nm)
		}
		for k, v := range obj(o, "data") {
			s := fmt.Sprint(v)
			if plural == "secrets" {
				b, _ := base64.StdEncoding.DecodeString(s)
				s = string(b)
			}
			f(k, s)
		}
		return nil
	}
	for _, e := range arr(c, "envFrom") {
		for f, plural := range map[string]string{"configMapRef": "configmaps", "secretRef": "secrets"} {
			if x := get(e, f); x != nil {
				if err := load(plural, str(x, "name"), x, func(k, v string) { vals[str(e, "prefix")+k] = v }); err != nil {
					return nil, err
				}
			}
		}
	}
	for _, e := range arr(c, "env") {
		k := str(e, "name")
		switch {
		case get(e, "valueFrom", "fieldRef") != nil:
			vals[k] = r.field(r.p, str(e, "valueFrom", "fieldRef", "fieldPath"))
		case get(e, "valueFrom", "resourceFieldRef") != nil:
			vals[k] = r.resource(c, get(e, "valueFrom", "resourceFieldRef"))
		case get(e, "valueFrom") != nil:
			for f, plural := range map[string]string{"configMapKeyRef": "configmaps", "secretKeyRef": "secrets"} {
				if x := get(e, "valueFrom", f); x != nil {
					ok := false
					if err := load(plural, str(x, "name"), x, func(a, v string) {
						if a == str(x, "key") {
							vals[k] = v
							ok = true
						}
					}); err != nil {
						return nil, err
					}
					if !ok && !boolean(x, "optional") {
						return nil, fmt.Errorf("no key %q in %q", str(x, "key"), str(x, "name"))
					}
				}
			}
		default:
			vals[k] = expand(str(e, "value"), vals)
		}
	}
	var out []string
	for k, v := range vals {
		out = append(out, k+"="+v)
	}
	return out, nil
}
func expand(s string, vals map[string]string) string {
	for k, v := range vals {
		s = strings.ReplaceAll(s, "$("+k+")", v)
	}
	return s
}
func hostname(p M) string {
	h := or(str(p, "spec", "hostname"), name(p))
	return strings.TrimRight(h[:min(len(h), 63)], "-.")
}
func quantity(v any) float64 {
	s := fmt.Sprint(v)
	u := map[string]float64{"Ki": 1 << 10, "Mi": 1 << 20, "Gi": 1 << 30, "Ti": 1 << 40, "k": 1e3, "M": 1e6, "G": 1e9, "T": 1e12, "m": 1e-3}
	for _, l := range []int{2, 1} {
		if len(s) > l {
			if f, ok := u[s[len(s)-l:]]; ok {
				n, _ := strconv.ParseFloat(s[:len(s)-l], 64)
				return n * f
			}
		}
	}
	n, _ := strconv.ParseFloat(s, 64)
	return n
}

const cgroot = "/sys/fs/cgroup/mini"

func (r *running) cgroup(c M) string {
	d := cgroot + "/" + uid(r.p) + "/" + str(c, "name")
	os.MkdirAll(d, 0o755)
	os.WriteFile(cgroot+"/"+uid(r.p)+"/cgroup.subtree_control", []byte("+memory +cpu +pids"), 0)
	if v := get(c, "resources", "limits", "memory"); v != nil {
		os.WriteFile(d+"/memory.max", []byte(strconv.Itoa(int(quantity(v)))), 0)
	}
	if v := get(c, "resources", "limits", "cpu"); v != nil {
		os.WriteFile(d+"/cpu.max", []byte(fmt.Sprintf("%d 100000", max(1000, int(quantity(v)*1e5)))), 0)
	}
	if v := get(c, "resources", "requests", "cpu"); v != nil {
		os.WriteFile(d+"/cpu.weight", []byte(strconv.Itoa(max(1, min(10000, int(quantity(v)*39))))), 0)
	}
	return d
}

// notYet is an error that can go away: the container waits for it.
type notYet struct{ error }

func (r *running) spec(c M, vols map[string]string, n int) (*spec, error) {
	img, err := getImage(str(c, "image"))
	if err != nil {
		return nil, err
	}
	env, err := r.env(c, img)
	if err != nil {
		return nil, notYet{err}
	}
	vals := map[string]string{}
	for _, e := range env {
		k, v, _ := strings.Cut(e, "=")
		vals[k] = v
	}
	list := func(a A) (o []string) {
		for _, x := range a {
			o = append(o, expand(fmt.Sprint(x), vals))
		}
		return
	}
	cmd, args := list(arr(c, "command")), list(arr(c, "args"))
	if cmd == nil {
		cmd = img.config.Entrypoint
		if args == nil {
			args = img.config.Cmd
		}
	}
	argv := append(append([]string{}, cmd...), args...)
	if len(argv) == 0 {
		return nil, fmt.Errorf("no command")
	}
	w := fmt.Sprintf("%s/ctr/%s-%d", r.dir, str(c, "name"), n)
	for _, d := range []string{"upper", "work", "root"} {
		os.MkdirAll(w+"/"+d, 0o755)
	}
	var lower []string
	for i := len(img.layers) - 1; i >= 0; i-- {
		lower = append(lower, img.layers[i])
	}
	sc := func(k string) any {
		if v := get(c, "securityContext", k); v != nil {
			return v
		}
		return get(r.p, "spec", "securityContext", k)
	}
	s := &spec{Lower: strings.Join(lower, ":"), Work: w, Root: w + "/root", Args: argv, Env: env, Cwd: or(str(c, "workingDir"), img.config.WorkingDir), User: img.config.User, Group: -1, Host: hostname(r.p), TTY: boolean(c, "tty")}
	if u, ok := num(M{"u": sc("runAsUser")}, "u"); ok {
		s.User = strconv.Itoa(u)
	}
	if g, ok := num(M{"g": sc("runAsGroup")}, "g"); ok {
		s.Group = g
	}
	if g, ok := num(r.p, "spec", "securityContext", "fsGroup"); ok {
		s.Groups = append(s.Groups, g)
	}
	for _, g := range arr(r.p, "spec", "securityContext", "supplementalGroups") {
		s.Groups = append(s.Groups, int(g.(float64)))
	}
	s.Privileged = boolean(c, "securityContext", "privileged")
	s.ReadOnly = boolean(c, "securityContext", "readOnlyRootFilesystem")
	s.NoNewPrivs = get(c, "securityContext", "allowPrivilegeEscalation") == false
	for f, l := range map[string]*[]string{"add": &s.CapAdd, "drop": &s.CapDrop} {
		for _, x := range arr(c, "securityContext", "capabilities", f) {
			*l = append(*l, x.(string))
		}
	}
	putFile(w+"/said", nil, 0o666)
	s.Mounts = append(s.Mounts, mount{From: w + "/said", To: or(str(c, "terminationMessagePath"), "/dev/termination-log")})
	for _, m := range arr(c, "volumeMounts") {
		from := vols[str(m, "name")]
		if from == "" {
			return nil, fmt.Errorf("no volume %q", str(m, "name"))
		}
		sub := str(m, "subPath")
		if x := str(m, "subPathExpr"); x != "" {
			sub = expand(x, vals)
			if filepath.IsAbs(sub) || slices.Contains(strings.Split(sub, "/"), "..") {
				return nil, notYet{fmt.Errorf("subPathExpr %q must be a relative path without '..'", sub)}
			}
		}
		if sub != "" {
			root, err := os.OpenRoot(from) // a subPath stays inside of its volume
			if err != nil {
				return nil, err
			}
			if _, err := root.Stat(sub); err != nil {
				if err := root.MkdirAll(sub, 0o777); err != nil {
					root.Close()
					return nil, err
				}
				root.Chmod(sub, 0o777)
			}
			root.Close()
			from = filepath.Join(from, sub)
		}
		s.Mounts = append(s.Mounts, mount{From: from, To: str(m, "mountPath"), RO: boolean(m, "readOnly")})
	}
	sa := st.get(res("serviceaccounts"), ns(r.p), str(r.p, "spec", "serviceAccountName"))
	if get(r.p, "spec", "automountServiceAccountToken") != false && get(sa, "automountServiceAccountToken") != false {
		s.Mounts = append(s.Mounts, mount{From: vols[".token"], To: "/var/run/secrets/kubernetes.io/serviceaccount", RO: true})
	}
	if boolean(r.p, "spec", "hostNetwork") {
		b, _ := os.ReadFile("/etc/hosts")
		s.EtcHosts = string(b)
	} else {
		at := s.Host
		if sub := str(r.p, "spec", "subdomain"); sub != "" {
			at = s.Host + "." + sub + "." + ns(r.p) + ".svc.cluster.local\t" + s.Host
		}
		s.EtcHosts = "# Kubernetes-managed hosts file.\n127.0.0.1\tlocalhost\n::1\tlocalhost ip6-localhost ip6-loopback\n" + r.ip + "\t" + at + "\n"
	}
	if as := arr(r.p, "spec", "hostAliases"); len(as) > 0 {
		s.EtcHosts += "\n# Entries added by HostAliases.\n"
		for _, a := range as {
			s.EtcHosts += str(a, "ip") + "\t" + strings.Join(list(arr(a, "hostnames")), "\t") + "\n"
		}
	}
	s.Resolv = "nameserver " + dnsIP + "\nsearch " + ns(r.p) + ".svc.cluster.local svc.cluster.local cluster.local\noptions ndots:5\n"
	if p := str(r.p, "spec", "dnsPolicy"); p == "Default" || p == "ClusterFirst" && boolean(r.p, "spec", "hostNetwork") {
		b, _ := os.ReadFile("/etc/resolv.conf")
		s.Resolv = string(b)
	} else if p == "None" {
		s.Resolv = ""
	}
	if c := obj(r.p, "spec", "dnsConfig"); c != nil {
		for _, x := range list(arr(c, "nameservers")) {
			s.Resolv += "nameserver " + x + "\n"
		}
		if x := list(arr(c, "searches")); x != nil {
			if base, old, ok := strings.Cut(s.Resolv, "search "); ok { // one line has them all
				had, rest, _ := strings.Cut(old, "\n")
				s.Resolv, x = base+rest, append(strings.Fields(had), x...)
			}
			s.Resolv += "search " + strings.Join(x, " ") + "\n"
		}
		for _, o := range arr(c, "options") {
			s.Resolv += "options " + str(o, "name")
			if v := str(o, "value"); v != "" {
				s.Resolv += ":" + v
			}
			s.Resolv += "\n"
		}
	}
	return s, nil
}

// container runs one container, again and again if its policy says so, and returns the last exit code.
func (r *running) container(c M, vols map[string]string, policy string, up, quit chan struct{}) int {
	nm := str(c, "name")
	upped, isInit := false, false
	for _, x := range arr(r.p, "spec", "initContainers") {
		isInit = isInit || str(x, "name") == nm
	}
	isUp := func() {
		if up != nil && !upped {
			upped = true
			close(up)
		}
	}
	defer isUp()
	put := func(state M, ready bool, n int, last M) {
		r.mu.Lock()
		x := M{"name": nm, "image": str(c, "image"), "imageID": str(c, "image"), "containerID": fmt.Sprintf("mini://%s-%s-%d", uid(r.p), nm, n), "ready": ready, "started": state["running"] != nil, "restartCount": n, "state": state}
		if last != nil {
			x["lastState"] = last
		}
		r.status[nm] = x
		r.mu.Unlock()
		r.set(func(s M) {
			if !isInit && (state["running"] != nil || last != nil) && str(s, "phase") == "Pending" {
				s["phase"] = "Running"
			}
		})
	}
	var last M
	wait := time.Second
	for n := 0; ; n++ {
		if !r.onNode() {
			return 137
		}
		began := time.Now()
		from := stamp()
		s, err := r.spec(c, vols, n)
		var cmd *exec.Cmd
		var dir = r.dir + "/logs"
		os.MkdirAll(dir, 0o755)
		if err == nil {
			var log, null *os.File
			log, err = os.OpenFile(fmt.Sprintf("%s/%s.%d", dir, nm, n), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
			null, _ = os.Open("/dev/null")
			if err == nil {
				net := r.dir + "/net"
				if boolean(r.p, "spec", "hostNetwork") {
					net = ""
				}
				s.TTY = false // logs of a terminal are written like the others
				cmd, err = start(s, net, r.cgroup(c), null, log, log)
				log.Close()
			}
			null.Close()
			if err != nil && cmd == nil {
				err = fmt.Errorf("failed to start the container %q: %w", nm, err)
			}
		}
		code, why, said := 0, "Completed", ""
		if err != nil {
			reason := "CreateContainerError"
			if strings.HasPrefix(err.Error(), "no image") {
				reason = "ErrImageNeverPull"
			} else if _, ok := err.(notYet); ok {
				reason = "CreateContainerConfigError"
			}
			record(r.p, "Pod", "Warning", "Failed", err.Error())
			put(M{"waiting": M{"reason": reason, "message": err.Error()}}, false, n, last)
			code, why = 128, "StartError"
			if reason != "CreateContainerError" { // it can be there later
				select {
				case <-time.After(3 * time.Second):
				case <-r.late:
					return 137
				case <-r.stop:
					return 137
				}
				n--
				continue
			}
		} else {
			if n == 0 {
				record(r.p, "Pod", "Normal", "Started", "Started container "+nm)
			}
			r.mu.Lock()
			r.pids[nm] = cmd.Process.Pid
			r.mu.Unlock()
			state := M{"running": M{"startedAt": from}}
			hasProbe := get(c, "readinessProbe") != nil || get(c, "startupProbe") != nil
			exited := make(chan struct{})
			ctx, cancel := context.WithCancel(context.Background())
			kill := make(chan string, 4)
			go func() { cmd.Wait(); cancel(); close(exited) }()
			go func() {
				grace := time.Duration(numOr(r.p, 30, "spec", "terminationGracePeriodSeconds")) * time.Second
				select {
				case <-exited:
					return
				case <-kill:
				case <-quit:
				case <-r.late:
				case <-r.stop:
					grace = time.Duration(r.grace) * time.Second
				}
				if h := obj(c, "lifecycle", "preStop"); h != nil && grace > 0 {
					hc, done := context.WithTimeout(ctx, grace)
					r.try(hc, c, h)
					done()
				}
				if grace > 0 {
					syscall.Kill(cmd.Process.Pid, syscall.SIGTERM)
				}
				select {
				case <-exited:
				case <-time.After(grace):
					syscall.Kill(cmd.Process.Pid, syscall.SIGKILL)
				}
			}()
			if h := obj(c, "lifecycle", "postStart"); h != nil && !r.try(ctx, c, h) && ctx.Err() == nil {
				record(r.p, "Pod", "Warning", "FailedPostStartHook", "PostStartHook failed")
				kill <- "postStart"
			}
			put(state, !hasProbe, n, last)
			isUp()
			go r.probe(ctx, c, func(ok bool) { put(state, ok, n, last) }, kill)
			<-exited
			ws := cmd.ProcessState.Sys().(syscall.WaitStatus)
			code = ws.ExitStatus()
			if ws.Signaled() {
				code = 128 + int(ws.Signal())
			}
			if code != 0 {
				why = "Error"
			}
			if b, _ := os.ReadFile(r.cgroup(c) + "/memory.events"); strings.Contains(string(b), "oom_kill ") && !strings.Contains(string(b), "oom_kill 0") && code == 137 {
				why = "OOMKilled"
			}
			r.mu.Lock()
			delete(r.pids, nm)
			r.mu.Unlock()
		}
		if s != nil { // the container's own files go with it
			b, _ := os.ReadFile(s.Work + "/said")
			if len(b) == 0 && code != 0 && str(c, "terminationMessagePolicy") == "FallbackToLogsOnError" {
				b, _ = os.ReadFile(fmt.Sprintf("%s/%s.%d", dir, nm, n))
				b = b[max(0, len(b)-2048):]
			}
			said = string(b[:min(len(b), 4096)])
			os.RemoveAll(s.Work)
		}
		end := M{"terminated": M{"exitCode": code, "reason": why, "startedAt": from, "finishedAt": stamp(), "containerID": fmt.Sprintf("mini://%s-%s-%d", uid(r.p), nm, n)}}
		if err != nil {
			said = err.Error()
		}
		if said != "" {
			end["terminated"].(M)["message"] = said
		}
		stopped := r.ending() || r.over()
		if quit != nil {
			select {
			case <-quit:
				stopped = true
			default:
			}
		}
		if stopped || policy == "Never" || policy == "OnFailure" && code == 0 {
			put(end, isInit && code == 0, n, last)
			return code
		}
		last = end
		if time.Since(began) > time.Minute {
			wait = time.Second
		}
		record(r.p, "Pod", "Warning", "BackOff", "Back-off restarting failed container "+nm+" in pod "+name(r.p))
		put(M{"waiting": M{"reason": "CrashLoopBackOff", "message": fmt.Sprintf("back-off %s restarting failed container", wait)}}, false, n+1, last)
		select {
		case <-time.After(wait):
		case <-r.late:
			put(end, false, n, nil)
			return code
		case <-r.stop:
			put(end, false, n, nil)
			return code
		}
		wait = time.Duration(math.Min(float64(wait*2), float64(time.Minute)))
	}
}

// exec runs a command in a container, for probes and hooks.
func (r *running) exec(ctx context.Context, ctr string, cmd A) error {
	s, err := r.execSpec(ctr, cmd)
	if err != nil {
		return err
	}
	null, _ := os.OpenFile("/dev/null", os.O_RDWR, 0)
	defer null.Close()
	c, err := start(s, "", cgroot+"/"+uid(r.p)+"/"+ctr, null, null, null)
	if err != nil {
		return err
	}
	stop := context.AfterFunc(ctx, func() { c.Process.Kill() })
	defer stop()
	return c.Wait()
}
func (r *running) execSpec(ctr string, cmd A) (*spec, error) {
	if n, _ := nodeOf(r.node); n.stopped {
		return nil, n.silent()
	}
	r.mu.Lock()
	pid := r.pids[ctr]
	r.mu.Unlock()
	if pid == 0 {
		return nil, fmt.Errorf("container %q isn't running", ctr)
	}
	for _, l := range []string{"containers", "initContainers"} {
		for _, c := range arr(r.p, "spec", l) {
			if str(c, "name") != ctr {
				continue
			}
			s, err := r.spec2(c.(M))
			if err != nil {
				return nil, err
			}
			s.Enter, s.Args, s.Mounts = pid, nil, nil
			for _, a := range cmd {
				s.Args = append(s.Args, fmt.Sprint(a))
			}
			return s, nil
		}
	}
	return nil, fmt.Errorf("no container %q", ctr)
}
func (r *running) spec2(c M) (*spec, error) {
	c = cp(c)
	delete(c, "volumeMounts")
	return r.spec(c, map[string]string{".token": "/"}, 999)
}

// try does what a probe or a hook says, in the pod's network: an HTTP request, a connection, a command or a wait.
func (r *running) try(tc context.Context, c, p M) bool {
	pt := func(x any) string {
		if s := str(x, "port"); s != "" {
			for _, q := range arr(c, "ports") {
				if str(q, "name") == s {
					return strconv.Itoa(numOr(q, 0, "containerPort"))
				}
			}
			return s
		}
		return strconv.Itoa(numOr(x, 0, "port"))
	}
	if h := get(p, "httpGet"); h != nil {
		q, err := http.NewRequestWithContext(tc, "GET", strings.ToLower(or(str(h, "scheme"), "http"))+"://"+net.JoinHostPort(or(str(h, "host"), r.ip), pt(h))+or(str(h, "path"), "/"), nil)
		if err != nil {
			return false
		}
		for _, x := range arr(h, "httpHeaders") {
			q.Header.Set(str(x, "name"), str(x, "value"))
		}
		a, err := probeHTTP.Do(q)
		if err != nil {
			return false
		}
		a.Body.Close()
		return a.StatusCode < 400
	}
	if h := get(p, "tcpSocket"); h != nil {
		var d net.Dialer
		n, err := d.DialContext(tc, "tcp", net.JoinHostPort(r.ip, pt(h)))
		if err == nil {
			n.Close()
		}
		return err == nil
	}
	if h := get(p, "exec"); h != nil {
		return r.exec(tc, str(c, "name"), arr(h, "command")) == nil
	}
	if h := get(p, "grpc"); h != nil { // grpc.health.v1.Health/Check: a message is a byte, its length, and its fields
		var ask []byte
		if s := str(h, "service"); s != "" {
			ask = append([]byte{10, byte(len(s))}, s...)
		}
		q, err := http.NewRequestWithContext(tc, "POST", "http://"+net.JoinHostPort(r.ip, pt(h))+"/grpc.health.v1.Health/Check", bytes.NewReader(append([]byte{0, 0, 0, 0, byte(len(ask))}, ask...)))
		if err != nil {
			return false
		}
		q.Header.Set("Content-Type", "application/grpc")
		q.Header.Set("TE", "trailers")
		a, err := probeGRPC.Do(q)
		if err != nil {
			return false
		}
		defer a.Body.Close()
		b, err := io.ReadAll(io.LimitReader(a.Body, 100))
		return err == nil && bytes.Equal(b, []byte{0, 0, 0, 0, 2, 8, 1}) // status: SERVING
	}
	if h := get(p, "sleep"); h != nil {
		select {
		case <-time.After(time.Duration(numOr(h, 0, "seconds")) * time.Second):
		case <-tc.Done():
		}
	}
	return true
}

func (r *running) probe(ctx context.Context, c M, ready func(bool), kill chan string) {
	try := func(p M) bool {
		t := time.Duration(numOr(p, 1, "timeoutSeconds")) * time.Second
		if t < 5*time.Second {
			t = 5 * time.Second // an emulated machine is slow
		}
		tc, cancel := context.WithTimeout(ctx, t)
		defer cancel()
		return r.try(tc, c, p)
	}
	loop := func(p M, f func(ok bool, fails int) bool) {
		select {
		case <-time.After(time.Duration(numOr(p, 0, "initialDelaySeconds")) * time.Second):
		case <-ctx.Done():
			return
		}
		fails := 0
		for {
			ok := try(p)
			if ctx.Err() != nil {
				return
			}
			if n, _ := nodeOf(r.node); n.stopped { // that says nothing about the pod
				if !r.onNode() {
					return
				}
				continue
			}
			if ok {
				fails = 0
			} else {
				fails++
			}
			if f(ok, fails) {
				return
			}
			select {
			case <-time.After(time.Duration(numOr(p, 10, "periodSeconds")) * time.Second):
			case <-ctx.Done():
				return
			}
		}
	}
	if p := obj(c, "startupProbe"); p != nil {
		loop(p, func(ok bool, n int) bool {
			if n >= numOr(p, 3, "failureThreshold") {
				kill <- "startup"
				return true
			}
			return ok
		})
		if get(c, "readinessProbe") == nil && ctx.Err() == nil {
			ready(true)
		}
	}
	if p := obj(c, "livenessProbe"); p != nil {
		go loop(p, func(ok bool, n int) bool {
			if n >= numOr(p, 3, "failureThreshold") {
				record(r.p, "Pod", "Warning", "Unhealthy", "Liveness probe failed")
				kill <- "liveness"
				return true
			}
			return false
		})
	}
	if p := obj(c, "readinessProbe"); p != nil {
		was := false
		loop(p, func(ok bool, n int) bool {
			if ok != was && (ok || n >= numOr(p, 3, "failureThreshold")) {
				was = ok
				ready(ok)
			}
			return false
		})
	}
}

var probeGRPC = &http.Client{Transport: func() *http.Transport {
	t := &http.Transport{DisableKeepAlives: true, Protocols: new(http.Protocols)}
	t.Protocols.SetUnencryptedHTTP2(true)
	return t
}()}
var probeHTTP = &http.Client{Transport: &http.Transport{DisableKeepAlives: true, TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
