package main

// Nodes and the scheduler. All nodes are this one Linux: each has a name, labels, taints, a
// range of pod addresses, and an address of its own, and shares CPU and memory with the
// others. A node that is stopped has its pods frozen and cut off from the network, so the
// rest of the cluster sees what it would see of a machine that is gone.

import (
	"fmt"
	"math"
	"os"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"
)

const (
	stopKey       = "k8s-in-a-tab/stopped" // the annotation that stops a node
	hostnameLabel = "kubernetes.io/hostname"
	controlRole   = "node-role.kubernetes.io/control-plane"
	unreachable   = "node.kubernetes.io/unreachable"
	cordoned      = "node.kubernetes.io/unschedulable"
	// Kubernetes waits 40 seconds and 5 minutes. Here, somebody is watching.
	notReadyAfter = 4 * time.Second
	evictAfter    = 10 * time.Second
)

type node struct {
	i       int // the third part of its pods' addresses
	stopped bool
	since   time.Time
	down    bool // and the cluster has noticed
}

var nodes = struct {
	sync.Mutex
	m map[string]*node
}{m: map[string]*node{}}

func nodeOf(nm string) (node, bool) {
	nodes.Lock()
	defer nodes.Unlock()
	if n := nodes.m[nm]; n != nil {
		return *n, true
	}
	return node{}, false
}
func (n node) ip() string { return fmt.Sprintf("10.42.%d.1", n.i) }

func (n node) silent() error {
	return &apiErr{500, "InternalError", fmt.Sprintf("error dialing backend: dial tcp %s:10250: connect: no route to host", n.ip())}
}

func addNodes(workers int) {
	o := M{"metadata": M{"name": nodeName, "labels": M{controlRole: ""}}, "spec": M{}}
	if workers > 0 {
		set(o, A{M{"key": controlRole, "effect": "NoSchedule"}}, "spec", "taints")
	}
	create(res("nodes"), o, false)
	for i := 1; i <= workers; i++ {
		create(res("nodes"), M{"metadata": M{"name": fmt.Sprintf("worker-%d", i)}, "spec": M{}}, false)
	}
	syncNodes()
}

var capacity = sync.OnceValue(func() M {
	var si unix.Sysinfo_t
	unix.Sysinfo(&si)
	return M{"cpu": fmt.Sprint(runtime.NumCPU()), "memory": fmt.Sprintf("%dKi", uint64(si.Totalram)*uint64(si.Unit)/1024), "pods": "250"}
})
var kernel = sync.OnceValue(func() string {
	var u unix.Utsname
	unix.Uname(&u)
	return unix.ByteSliceToString(u.Release[:])
})

// syncNodes gives every Node object its machine, and notices those that stop.
func syncNodes() {
	if st.get(res("nodes"), "", nodeName) == nil { // the API server runs there
		create(res("nodes"), M{"metadata": M{"name": nodeName, "labels": M{controlRole: ""}}, "spec": M{}}, false)
	}
	here := map[string]bool{}
	for _, o := range st.list(res("nodes"), "") {
		nm := name(o)
		here[nm] = true
		nodes.Lock()
		n := nodes.m[nm]
		if n == nil {
			used := map[int]bool{}
			for _, x := range nodes.m {
				used[x.i] = true
			}
			n = &node{}
			for nm != nodeName && (used[n.i] || n.i == 0) {
				n.i++
			}
			if n.i > 254 {
				nodes.Unlock()
				continue
			}
			nodes.m[nm] = n
			bridgeIP(n.ip(), true)
		}
		stop, was := nm != nodeName && str(o, "metadata", "annotations", stopKey) == "true", *n
		if stop && !n.stopped {
			n.stopped, n.since = true, time.Now()
			time.AfterFunc(notReadyAfter+50*time.Millisecond, st.kick)
		} else if !stop {
			n.stopped = false
		}
		n.down = n.stopped && time.Since(n.since) >= notReadyAfter
		now := *n
		nodes.Unlock()
		if was.stopped != now.stopped {
			freeze(nm, now)
		}
		st.update(res("nodes"), "", nm, func(o M) (M, error) { describeNode(o, now); return o, nil })
		if was.down != now.down {
			if now.down {
				record(o, "Node", "Normal", "NodeNotReady", "Node "+nm+" status is now: NodeNotReady")
			} else {
				record(o, "Node", "Normal", "NodeReady", "Node "+nm+" status is now: NodeReady")
			}
			for _, r := range runningOn(nm) {
				r.set(func(M) {}) // whether it is ready depends on the node
			}
		}
	}
	nodes.Lock()
	var gone []string
	for nm, n := range nodes.m {
		if !here[nm] {
			gone = append(gone, nm)
			bridgeIP(n.ip(), false)
			delete(nodes.m, nm)
		}
	}
	nodes.Unlock()
	for _, nm := range gone {
		for _, p := range st.list(res("pods"), "") {
			if str(p, "spec", "nodeName") == nm {
				st.delete(res("pods"), ns(p), name(p), 0)
			}
		}
	}
}

func describeNode(o M, n node) {
	nm := name(o)
	for k, v := range map[string]string{hostnameLabel: nm, "kubernetes.io/os": "linux", "kubernetes.io/arch": runtime.GOARCH} {
		set(o, v, "metadata", "labels", k)
	}
	set(o, fmt.Sprintf("10.42.%d.0/24", n.i), "spec", "podCIDR")
	taints := A{}
	was := map[string]any{}
	for _, t := range arr(o, "spec", "taints") {
		k := str(t, "key")
		if k == cordoned || k == unreachable {
			was[k+str(t, "effect")] = t
			continue
		}
		if str(t, "effect") == "NoExecute" && str(t, "timeAdded") == "" {
			t = cp(t.(M))
			t.(M)["timeAdded"] = stamp()
		}
		taints = append(taints, t)
	}
	add := func(k, effect string) {
		if t := was[k+effect]; t != nil {
			taints = append(taints, t)
		} else {
			taints = append(taints, M{"key": k, "effect": effect, "timeAdded": stamp()})
		}
	}
	if boolean(o, "spec", "unschedulable") {
		add(cordoned, "NoSchedule")
	}
	if n.down {
		add(unreachable, "NoSchedule")
		add(unreachable, "NoExecute")
	}
	if len(taints) > 0 {
		set(o, taints, "spec", "taints")
	} else {
		delete(obj(o, "spec"), "taints")
	}
	c := capacity()
	set(o, c, "status", "capacity")
	set(o, c, "status", "allocatable")
	set(o, A{M{"type": "InternalIP", "address": n.ip()}, M{"type": "Hostname", "address": nm}}, "status", "addresses")
	set(o, M{"architecture": runtime.GOARCH, "operatingSystem": "linux", "kernelVersion": kernel(), "osImage": "Linux", "containerRuntimeVersion": "mini://0", "kubeletVersion": "v1.34.0+mini"}, "status", "nodeInfo")
	ready := M{"type": "Ready", "status": "True", "reason": "KubeletReady", "message": "mini is ready", "lastHeartbeatTime": stamp(), "lastTransitionTime": stamp()}
	if n.down {
		ready["status"], ready["reason"], ready["message"] = "Unknown", "NodeStatusUnknown", "Kubelet stopped posting node status."
		ready["lastHeartbeatTime"] = n.since.UTC().Format(time.RFC3339)
	}
	setConditions(o, ready)
}

func runningOn(nm string) (all []*running) {
	pods.Lock()
	defer pods.Unlock()
	for _, r := range pods.m {
		if r.node == nm {
			all = append(all, r)
		}
	}
	return
}

// freeze stops the pods of a node where they are, and takes them off the network; or lets them go on.
func freeze(nm string, n node) {
	bridgeIP(n.ip(), !n.stopped)
	for _, r := range runningOn(nm) {
		r.hold(n.stopped)
	}
}
func (r *running) hold(stop bool) {
	os.WriteFile(cgroot+"/"+uid(r.p)+"/cgroup.freeze", []byte(map[bool]string{true: "1", false: "0"}[stop]), 0)
	r.mu.Lock()
	ip := r.ip
	r.mu.Unlock()
	if ip != "" && !boolean(r.p, "spec", "hostNetwork") {
		podLink(ip, !stop)
	}
}

// waits until the node runs; false if the pod ends first
func (r *running) onNode() bool {
	for {
		if n, _ := nodeOf(r.node); !n.stopped {
			return !r.ending()
		}
		select {
		case <-r.stop:
			return false
		case <-time.After(200 * time.Millisecond):
		}
	}
}

// evict deletes the pods that don't tolerate a NoExecute taint of their node.
func evict() {
	taints := map[string]A{}
	for _, o := range st.list(res("nodes"), "") {
		for _, t := range arr(o, "spec", "taints") {
			if str(t, "effect") == "NoExecute" {
				taints[name(o)] = append(taints[name(o)], t)
			}
		}
	}
	if len(taints) == 0 {
		return
	}
	for _, p := range st.list(res("pods"), "") {
		if deleting(p) || finished(p) {
			continue
		}
		for _, t := range taints[str(p, "spec", "nodeName")] {
			wait, forever := time.Duration(0), false
			if str(t, "key") == unreachable {
				wait = evictAfter
			}
			if tol := tolerating(arr(p, "spec", "tolerations"), t); tol != nil {
				s, ok := num(tol, "tolerationSeconds")
				wait, forever = time.Duration(s)*time.Second, !ok
			}
			if forever {
				continue
			}
			from, _ := time.Parse(time.RFC3339, str(t, "timeAdded"))
			if left := wait - time.Since(from); left > 0 {
				time.AfterFunc(left+50*time.Millisecond, st.kick)
				continue
			}
			record(p, "Pod", "Normal", "TaintManagerEviction", "Marking for deletion Pod "+ns(p)+"/"+name(p))
			remove(res("pods"), ns(p), name(p), 30, true)
			break
		}
	}
}

// Taints, labels and affinities

func tolerating(tols A, t any) any {
	for _, x := range tols {
		if e := str(x, "effect"); e != "" && e != str(t, "effect") {
			continue
		}
		k, exists := str(x, "key"), str(x, "operator") == "Exists"
		if k == "" && exists || k != "" && k == str(t, "key") && (exists || str(x, "value") == str(t, "value")) {
			return x
		}
	}
	return nil
}

func expressions(list A, labels M) bool {
	for _, e := range list {
		k, op := str(e, "key"), str(e, "operator")
		v, has := labels[k]
		in := false
		for _, x := range arr(e, "values") {
			in = in || has && fmt.Sprint(x) == fmt.Sprint(v)
		}
		a, err := strconv.Atoi(fmt.Sprint(v))
		b, err2 := strconv.Atoi(fmt.Sprint(first(arr(e, "values"))))
		if !map[string]bool{"In": in, "NotIn": !in, "Exists": has, "DoesNotExist": !has, "Gt": err == nil && err2 == nil && a > b, "Lt": err == nil && err2 == nil && a < b}[op] {
			return false
		}
	}
	return true
}

// picks applies a labelSelector
func picks(sel any, labels M) bool {
	return sel != nil && matchLabels(selectorString(obj(sel, "matchLabels")), labels) && expressions(arr(sel, "matchExpressions"), labels)
}
func term(t any, n M) bool {
	es, fs := arr(t, "matchExpressions"), arr(t, "matchFields")
	return len(es)+len(fs) > 0 && expressions(es, obj(n, "metadata", "labels")) && expressions(fs, M{"metadata.name": name(n)})
}
func nodeMatches(p, n M) bool {
	if !matchLabels(selectorString(obj(p, "spec", "nodeSelector")), obj(n, "metadata", "labels")) {
		return false
	}
	need := obj(p, "spec", "affinity", "nodeAffinity", "requiredDuringSchedulingIgnoredDuringExecution")
	if need == nil {
		return true
	}
	for _, t := range arr(need, "nodeSelectorTerms") {
		if term(t, n) {
			return true
		}
	}
	return false
}
func untolerated(p, n M, soft bool) any {
	for _, t := range arr(n, "spec", "taints") {
		if (str(t, "effect") == "PreferNoSchedule") == soft && str(t, "key") != cordoned && tolerating(arr(p, "spec", "tolerations"), t) == nil {
			return t
		}
	}
	return nil
}

// requests of a pod: what its containers ask for together, or its hungriest init container
func requests(p M) (cpu, mem float64) {
	of := func(c any, k string) float64 {
		for _, w := range []string{"requests", "limits"} {
			if v := get(c, "resources", w, k); v != nil {
				return quantity(v)
			}
		}
		return 0
	}
	for _, c := range arr(p, "spec", "containers") {
		cpu, mem = cpu+of(c, "cpu"), mem+of(c, "memory")
	}
	for _, c := range arr(p, "spec", "initContainers") {
		cpu, mem = math.Max(cpu, of(c, "cpu")), math.Max(mem, of(c, "memory"))
	}
	return
}

// schedule gives each new pod a node: of those that can take it, the one with the fewest like it.
func schedule() {
	var todo, placed []M
	for _, p := range st.list(res("pods"), "") {
		if finished(p) {
			continue
		}
		if str(p, "spec", "nodeName") != "" {
			placed = append(placed, p)
		} else if s := str(p, "spec", "schedulerName"); !deleting(p) && (s == "" || s == "default-scheduler") {
			todo = append(todo, p)
		}
	}
	sort.SliceStable(todo, func(i, j int) bool {
		return str(todo[i], "metadata", "creationTimestamp") < str(todo[j], "metadata", "creationTimestamp")
	})
	for _, p := range todo {
		all := st.list(res("nodes"), "")
		best, most, why := "", 0, map[string]int{}
		for _, n := range all {
			if _, ok := nodeOf(name(n)); !ok {
				continue
			}
			if no := unfit(p, n, all, placed); no != "" {
				why[no]++
			} else if s := score(p, n, placed); best == "" || s > most {
				best, most = name(n), s
			}
		}
		if best == "" {
			noPlace(p, len(all), why)
			continue
		}
		o, err := st.update(res("pods"), ns(p), name(p), func(o M) (M, error) {
			set(o, best, "spec", "nodeName")
			setConditions(o, condition("PodScheduled", true, ""))
			return o, nil
		})
		if err != nil {
			continue
		}
		placed = append(placed, o)
		record(o, "Pod", "Normal", "Scheduled", "Successfully assigned "+ns(o)+"/"+name(o)+" to "+best)
	}
}

func noPlace(p M, n int, why map[string]int) {
	var parts []string
	for w, k := range why {
		parts = append(parts, fmt.Sprintf("%d %s", k, w))
	}
	sort.Strings(parts)
	msg := fmt.Sprintf("0/%d nodes are available: %s.", n, strings.Join(parts, ", "))
	for _, c := range arr(p, "status", "conditions") {
		if str(c, "type") == "PodScheduled" && str(c, "message") == msg {
			return
		}
	}
	st.update(res("pods"), ns(p), name(p), func(o M) (M, error) {
		c := condition("PodScheduled", false, "Unschedulable")
		c["message"] = msg
		set(o, A{c}, "status", "conditions")
		return o, nil
	})
	record(p, "Pod", "Warning", "FailedScheduling", msg)
}

// unfit says why a pod can't run on a node, in the scheduler's words
func unfit(p, n M, all, placed []M) string {
	if boolean(n, "spec", "unschedulable") && tolerating(arr(p, "spec", "tolerations"), M{"key": cordoned, "effect": "NoSchedule"}) == nil {
		return "node(s) were unschedulable"
	}
	if t := untolerated(p, n, false); t != nil {
		return fmt.Sprintf("node(s) had untolerated taint {%s: %s}", str(t, "key"), str(t, "value"))
	}
	if !nodeMatches(p, n) {
		return "node(s) didn't match Pod's node affinity/selector"
	}
	cpu, mem := requests(p)
	count := 0
	for _, q := range placed {
		if str(q, "spec", "nodeName") == name(n) {
			c, m := requests(q)
			cpu, mem, count = cpu+c, mem+m, count+1
		}
	}
	room := obj(n, "status", "allocatable")
	wantCPU, wantMem := requests(p)
	switch {
	case count >= int(quantity(room["pods"])):
		return "Too many pods"
	case wantCPU > 0 && cpu > quantity(room["cpu"])+1e-9:
		return "Insufficient cpu"
	case wantMem > 0 && mem > quantity(room["memory"]):
		return "Insufficient memory"
	}
	byName := map[string]M{}
	for _, x := range all {
		byName[name(x)] = x
	}
	labels := obj(n, "metadata", "labels")
	near := func(p M, t any) (here, anywhere bool) { // is a pod that the term means in this node's zone?
		k := str(t, "topologyKey")
		for _, q := range placed {
			if !inTerm(p, q, t) {
				continue
			}
			anywhere = true
			if v := get(byName[str(q, "spec", "nodeName")], "metadata", "labels", k); v != nil && v == labels[k] {
				here = true
			}
		}
		return
	}
	const required = "requiredDuringSchedulingIgnoredDuringExecution"
	for _, t := range arr(p, "spec", "affinity", "podAffinity", required) {
		if here, anywhere := near(p, t); !here && (anywhere || !inTerm(p, p, t)) { // the first of a group may start anywhere
			return "node(s) didn't match pod affinity rules"
		}
	}
	for _, t := range arr(p, "spec", "affinity", "podAntiAffinity", required) {
		if here, _ := near(p, t); here {
			return "node(s) didn't match pod anti-affinity rules"
		}
	}
	for _, q := range placed { // and those of the pods that are there
		for _, t := range arr(q, "spec", "affinity", "podAntiAffinity", required) {
			k := str(t, "topologyKey")
			if v := get(byName[str(q, "spec", "nodeName")], "metadata", "labels", k); v != nil && v == labels[k] && inTerm(q, p, t) {
				return "node(s) didn't satisfy existing pods anti-affinity rules"
			}
		}
	}
	for _, t := range arr(p, "spec", "topologySpreadConstraints") {
		if str(t, "whenUnsatisfiable") == "ScheduleAnyway" {
			continue
		}
		k, per := str(t, "topologyKey"), map[string]int{}
		if labels[k] == nil {
			return "node(s) didn't match pod topology spread constraints (missing required label)"
		}
		for _, x := range all {
			if v := get(x, "metadata", "labels", k); v != nil && nodeMatches(p, x) {
				per[fmt.Sprint(v)] += 0
			}
		}
		for _, q := range placed {
			v := get(byName[str(q, "spec", "nodeName")], "metadata", "labels", k)
			if v != nil && !deleting(q) && ns(q) == ns(p) && picks(get(t, "labelSelector"), obj(q, "metadata", "labels")) {
				if _, ok := per[fmt.Sprint(v)]; ok {
					per[fmt.Sprint(v)]++
				}
			}
		}
		least := math.MaxInt
		for _, c := range per {
			least = min(least, c)
		}
		self := 0
		if picks(get(t, "labelSelector"), obj(p, "metadata", "labels")) {
			self = 1
		}
		if per[fmt.Sprint(labels[k])]+self-least > numOr(t, 1, "maxSkew") {
			return "node(s) didn't match pod topology spread constraints"
		}
	}
	return ""
}

// inTerm: does the term of pod p's affinity mean pod q?
func inTerm(p, q M, t any) bool {
	in := ns(q) == ns(p)
	if list := arr(t, "namespaces"); len(list) > 0 {
		in = false
		for _, x := range list {
			in = in || x == ns(q)
		}
	}
	return in && picks(get(t, "labelSelector"), obj(q, "metadata", "labels"))
}

func score(p, n M, placed []M) (s int) {
	own, _ := owner(p)
	for _, q := range placed {
		if str(q, "spec", "nodeName") == name(n) {
			s--
			if u, _ := owner(q); u == own && u != "" && !deleting(q) {
				s -= 50
			}
		}
	}
	for _, t := range arr(p, "spec", "affinity", "nodeAffinity", "preferredDuringSchedulingIgnoredDuringExecution") {
		if term(get(t, "preference"), n) {
			s += 10 * numOr(t, 1, "weight")
		}
	}
	if untolerated(p, n, true) != nil {
		s -= 1000
	}
	return
}

// syncDaemonSet keeps one pod on every node that takes it.
func syncDaemonSet(o M) {
	if deleting(o) {
		return
	}
	rev := hash(get(o, "spec", "template"))
	tols := append(A{}, arr(o, "spec", "template", "spec", "tolerations")...)
	for _, k := range []string{"not-ready", "unreachable"} {
		tols = append(tols, M{"key": "node.kubernetes.io/" + k, "operator": "Exists", "effect": "NoExecute"})
	}
	for _, k := range []string{"disk-pressure", "memory-pressure", "pid-pressure", "unschedulable"} {
		tols = append(tols, M{"key": "node.kubernetes.io/" + k, "operator": "Exists", "effect": "NoSchedule"})
	}
	want := map[string]bool{}
	like := M{"spec": cp(obj(o, "spec", "template", "spec"))}
	set(like, tols, "spec", "tolerations")
	for _, n := range st.list(res("nodes"), "") {
		if _, ok := nodeOf(name(n)); ok && nodeMatches(like, n) {
			t := untolerated(like, n, false)
			want[name(n)] = t == nil || str(t, "key") == unreachable // it stays where it is, but none is started there
			if t != nil && !want[name(n)] {
				delete(want, name(n))
			}
		}
	}
	has, old, ok, updated, wrong, busy := map[string]bool{}, []M{}, 0, 0, 0, false
	for _, p := range podsOf(o) {
		nm := str(p, "spec", "nodeName")
		if n, known := nodeOf(nm); known && !n.down {
			busy = busy || deleting(p) || !ready(p) && !finished(p)
		}
		if deleting(p) {
			has[nm] = true // one at a time on a node
			continue
		}
		if finished(p) || !want[nm] || has[nm] {
			wrong++
			remove(res("pods"), ns(p), name(p), 30, true)
			continue
		}
		has[nm] = true
		if ready(p) {
			ok++
		}
		if str(p, "metadata", "labels", "controller-revision-hash") == rev {
			updated++
		} else {
			old = append(old, p)
		}
	}
	if len(old) > 0 && !busy && str(o, "spec", "updateStrategy", "type") != "OnDelete" { // one after the other
		remove(res("pods"), ns(o), name(old[0]), 30, true)
	}
	for nm := range want {
		if n, _ := nodeOf(nm); has[nm] || n.down {
			continue
		}
		p, err := newPod(o, "DaemonSet", "apps/v1", name(o)+"-"+rnd(5), M{"controller-revision-hash": rev}, func(p M) {
			set(p, nm, "spec", "nodeName")
			set(p, tols, "spec", "tolerations")
		})
		if err != nil {
			break
		}
		has[nm] = true
		record(p, "Pod", "Normal", "Scheduled", "Successfully assigned "+ns(p)+"/"+name(p)+" to "+nm)
	}
	n := 0
	for nm := range has {
		if want[nm] {
			n++
		}
	}
	updateStatus("daemonsets", o, M{"desiredNumberScheduled": len(want), "currentNumberScheduled": n, "numberReady": ok, "numberAvailable": ok, "numberUnavailable": len(want) - ok, "updatedNumberScheduled": updated, "numberMisscheduled": wrong, "observedGeneration": get(o, "metadata", "generation")})
}
