package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"
)

// What the pods and the node use, from their control groups. It is what Kubernetes'
// metrics server answers with, for kubectl top and K9s.

type use struct {
	cpu, memory int // billionths of a CPU, and bytes
	total       int // microseconds of CPU so far
}

const metricsGroup, sampleEvery = "metrics.k8s.io", 3 * time.Second

var usage = struct {
	sync.Mutex
	at   time.Time
	node use
	pods map[string]map[string]use // uid of the pod -> container
}{pods: map[string]map[string]use{}}

func field(file, name string) int {
	b, _ := os.ReadFile(file)
	for _, l := range strings.Split(string(b), "\n") {
		if f := strings.Fields(l); len(f) > 1 && strings.TrimSuffix(f[0], ":") == name {
			n, _ := strconv.Atoi(f[1])
			return n
		}
	}
	return 0
}

// nodeCPU is the time that the CPUs have worked, in microseconds.
func nodeCPU() (busy int) {
	b, _ := os.ReadFile("/proc/stat")
	l, _, _ := strings.Cut(string(b), "\n")
	for i, x := range strings.Fields(l) {
		if n, err := strconv.Atoi(x); err == nil && i != 4 && i != 5 && i < 9 { // all but idle and iowait
			busy += n * 10000
		}
	}
	return
}

func sample() {
	now, all := time.Now(), map[string]map[string]use{}
	usage.Lock()
	past := now.Sub(usage.at)
	rate := func(total, before int) int {
		if before == 0 || total < before || past <= 0 {
			return 0
		}
		return int(float64(total-before) * 1000 / past.Seconds())
	}
	for _, p := range st.list(res("pods"), "") {
		if str(p, "status", "phase") != "Running" {
			continue
		}
		m := map[string]use{}
		for _, c := range arr(p, "spec", "containers") {
			nm := str(c, "name")
			d := cgroot + "/" + uid(p) + "/" + nm
			b, err := os.ReadFile(d + "/memory.current")
			if err != nil {
				continue
			}
			mem, _ := strconv.Atoi(strings.TrimSpace(string(b)))
			u := use{memory: max(0, mem-field(d+"/memory.stat", "inactive_file")), total: field(d+"/cpu.stat", "usage_usec")}
			u.cpu = rate(u.total, usage.pods[uid(p)][nm].total)
			m[nm] = u
		}
		all[uid(p)] = m
	}
	n := use{total: nodeCPU(), memory: 1024 * (field("/proc/meminfo", "MemTotal") - field("/proc/meminfo", "MemAvailable"))}
	n.cpu = rate(n.total, usage.node.total)
	usage.at, usage.node, usage.pods = now, n, all
	usage.Unlock()
}
func sampler() {
	for {
		sample()
		time.Sleep(sampleEvery)
	}
}

// nodeUse is what the pods of a node use; the control plane's node has all the rest of the machine.
func nodeUse(nm string) (u use) {
	if nm == nodeName {
		u = usage.node
	}
	for _, p := range st.list(res("pods"), "") {
		on := str(p, "spec", "nodeName")
		for _, c := range usage.pods[uid(p)] {
			if nm == nodeName && on != nm {
				u.cpu, u.memory = max(0, u.cpu-c.cpu), max(0, u.memory-c.memory)
			} else if nm != nodeName && on == nm {
				u.cpu, u.memory = u.cpu+c.cpu, u.memory+c.memory
			}
		}
	}
	return
}

func quantities(u use) M {
	return M{"cpu": fmt.Sprintf("%dn", u.cpu), "memory": fmt.Sprintf("%dKi", u.memory/1024)}
}

func metricsDiscovery() A {
	verbs := A{"get", "list"}
	return A{M{"name": "nodes", "singularName": "", "namespaced": false, "kind": "NodeMetrics", "verbs": verbs},
		M{"name": "pods", "singularName": "", "namespaced": true, "kind": "PodMetrics", "verbs": verbs}}
}

func metricsAPI(w http.ResponseWriter, r *http.Request, n string, p []string) {
	kind := map[string]string{"nodes": "NodeMetrics", "pods": "PodMetrics"}[p[0]]
	if kind == "" || len(p) > 2 || n != "" && p[0] == "nodes" {
		fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
		return
	}
	a := access{verb: "list", group: metricsGroup, resource: p[0], ns: n}
	if len(p) == 2 {
		a.verb, a.name = "get", p[1]
	}
	err := authorize(who(r), a)
	if err == nil && r.Method != "GET" {
		err = &apiErr{405, "MethodNotAllowed", "metrics are only read"}
	}
	if err != nil {
		fail(w, err)
		return
	}
	const version = metricsGroup + "/v1beta1"
	items := A{}
	usage.Lock()
	for _, o := range st.list(res(p[0]), n) {
		if a.name != "" && name(o) != a.name || !matches(r, o) {
			continue
		}
		m := M{"kind": kind, "apiVersion": version, "metadata": M{"name": name(o), "namespace": ns(o), "labels": obj(o, "metadata", "labels"), "creationTimestamp": usage.at.UTC().Format(time.RFC3339)},
			"timestamp": usage.at.UTC().Format(time.RFC3339), "window": sampleEvery.String()}
		if p[0] == "nodes" {
			u, n, known := nodeUse(name(o)), node{}, false
			if n, known = nodeOf(name(o)); !known || n.stopped {
				continue
			}
			m["usage"] = quantities(u)
		} else {
			cs, seen := A{}, usage.pods[uid(o)]
			if len(seen) == 0 {
				continue
			}
			for nm, u := range seen {
				cs = append(cs, M{"name": nm, "usage": quantities(u)})
			}
			m["containers"] = cs
		}
		items = append(items, m)
	}
	usage.Unlock()
	if a.name == "" {
		send(w, 200, M{"kind": kind + "List", "apiVersion": version, "metadata": M{}, "items": items})
	} else if len(items) == 0 {
		fail(w, &apiErr{404, "NotFound", fmt.Sprintf("%s.%s %q not found", p[0], metricsGroup, a.name)})
	} else {
		send(w, 200, items[0])
	}
}

// stream tells the web page of every object, every change, and what the pods use, a line of
// JSON for each. It isn't Kubernetes': there, it would take a watch for each kind of object.
func stream(w http.ResponseWriter, r *http.Request) {
	c := make(chan event, 600)
	st.Lock()
	var first []event
	for _, rs := range resources {
		if len(first) == 0 || rs.key() != first[len(first)-1].res.key() { // not once for each version
			for _, o := range st.listLocked(rs, "") {
				first = append(first, event{"ADDED", rs, o, nil, st.rv})
			}
		}
	}
	st.subs[c] = true
	st.Unlock()
	defer func() {
		st.Lock()
		delete(st.subs, c)
		st.Unlock()
	}()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(200)
	bw := bufio.NewWriter(w)
	enc := json.NewEncoder(bw)
	flush := func() error {
		err := bw.Flush()
		w.(http.Flusher).Flush()
		return err
	}
	put := func(e event) {
		o := e.obj
		if e.res.is("leases") {
			return
		}
		if e.res.is("secrets") { // their keys, without what they hold
			keys := M{}
			for k := range obj(o, "data") {
				keys[k] = ""
			}
			o = cp(o)
			o["data"] = keys
			delete(o, "stringData")
			delete(obj(o, "metadata"), "annotations") // kubectl apply keeps a copy there
		}
		enc.Encode(M{"type": e.typ, "path": e.res.path(), "namespaced": e.res.Namespaced, "object": o})
	}
	for _, e := range first {
		put(e)
	}
	enc.Encode(M{"type": "SYNCED"})
	tick := time.NewTicker(sampleEvery)
	defer tick.Stop()
	metrics := func() {
		usage.Lock()
		ps := M{}
		for u, cs := range usage.pods {
			var cpu, memory int
			for _, x := range cs {
				cpu, memory = cpu+x.cpu, memory+x.memory
			}
			ps[u] = A{cpu, memory}
		}
		enc.Encode(M{"type": "METRICS", "node": A{usage.node.cpu, usage.node.memory}, "pods": ps})
		usage.Unlock()
	}
	metrics()
	for flush() == nil {
		select {
		case e, ok := <-c:
			if !ok {
				return
			}
			put(e)
			for more := true; more; { // what came with it
				select {
				case e, ok = <-c:
					if !ok {
						return
					}
					put(e)
				default:
					more = false
				}
			}
		case <-tick.C:
			metrics()
		case <-r.Context().Done():
			return
		}
	}
}
