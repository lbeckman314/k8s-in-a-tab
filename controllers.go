package main

import (
	"encoding/json"
	"fmt"
	"os"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
)

// defaults fills in what clients read back.
func defaults(rs *Res, o M) {
	if rs.crd != nil {
		return
	}
	switch rs.Plural {
	case "pods":
		podDefaults(obj(o, "spec"))
		def(o, M{"phase": "Pending", "qosClass": qos(o)}, "status")
	case "jobs":
		def(o, 1, "spec", "parallelism")
		if get(o, "spec", "completions") == nil {
			set(o, get(o, "spec", "parallelism"), "spec", "completions")
		}
		def(o, 6, "spec", "backoffLimit")
		def(o, M{}, "status")
		podDefaults(obj(o, "spec", "template", "spec"))
	case "deployments", "replicasets", "statefulsets", "daemonsets", "replicationcontrollers":
		if !rs.is("daemonsets") {
			def(o, 1, "spec", "replicas")
		}
		def(o, M{}, "status")
		podDefaults(obj(o, "spec", "template", "spec"))
	case "services":
		def(o, "ClusterIP", "spec", "type")
		def(o, "None", "spec", "sessionAffinity")
		if str(o, "spec", "sessionAffinity") == "ClientIP" {
			def(o, 10800, "spec", "sessionAffinityConfig", "clientIP", "timeoutSeconds")
		}
		if str(o, "spec", "type") != "ExternalName" {
			def(o, "Cluster", "spec", "internalTrafficPolicy")
			def(o, A{"IPv4"}, "spec", "ipFamilies")
			def(o, "SingleStack", "spec", "ipFamilyPolicy")
		}
		def(o, M{"loadBalancer": M{}}, "status")
		for _, p := range arr(o, "spec", "ports") {
			p := p.(M)
			def(p, "TCP", "protocol")
			if v := get(p, "targetPort"); v == nil || v == "" || numOr(p, 1, "targetPort") == 0 {
				p["targetPort"] = p["port"]
			}
		}
	case "secrets":
		def(o, "Opaque", "type")
		for k, v := range obj(o, "stringData") {
			set(o, b64(fmt.Sprint(v)), "data", k)
		}
		delete(o, "stringData")
	case "persistentvolumeclaims":
		def(o, "local", "spec", "storageClassName")
		def(o, "Filesystem", "spec", "volumeMode")
		def(o, M{"phase": "Pending"}, "status")
	case "namespaces":
		def(o, M{"phase": "Active"}, "status")
	}
}
func podDefaults(s M) {
	if s == nil {
		return
	}
	def(s, "Always", "restartPolicy")
	def(s, 30, "terminationGracePeriodSeconds")
	def(s, "ClusterFirst", "dnsPolicy")
	def(s, "default", "serviceAccountName")
	def(s, "default-scheduler", "schedulerName")
	def(s, M{}, "securityContext")
	for _, l := range []string{"initContainers", "containers"} {
		for _, c := range arr(s, l) {
			def(c.(M), "IfNotPresent", "imagePullPolicy")
			def(c.(M), M{}, "resources")
			def(c.(M), "/dev/termination-log", "terminationMessagePath")
			def(c.(M), "File", "terminationMessagePolicy")
			for _, k := range []string{"livenessProbe", "readinessProbe", "startupProbe"} {
				p, _ := get(c, k).(M)
				if p == nil {
					continue
				}
				for f, n := range map[string]int{"periodSeconds": 10, "timeoutSeconds": 1, "successThreshold": 1, "failureThreshold": 3} {
					if numOr(p, 0, f) == 0 { // clients in Go send 0 for what isn't set
						p[f] = n
					}
				}
			}
			for k, v := range obj(c, "resources", "limits") {
				def(c.(M), v, "resources", "requests", k)
			}
		}
	}
}

// allot gives a service the address and node ports that its type needs, and takes away the others. It is told of
// all services, as the store can be locked.
func allot(o M, all []M) {
	ips, nps := map[string]bool{}, map[int]bool{}
	for _, s := range all {
		ips[str(s, "spec", "clusterIP")] = true
		for _, p := range arr(s, "spec", "ports") {
			nps[numOr(p, 0, "nodePort")] = true
		}
	}
	t := str(o, "spec", "type")
	if t == "ExternalName" {
		delete(obj(o, "spec"), "clusterIP")
		delete(obj(o, "spec"), "clusterIPs")
	} else {
		for i := 10; str(o, "spec", "clusterIP") == ""; i++ {
			if ip := fmt.Sprintf("10.96.%d.%d", i/250, i%250+1); !ips[ip] {
				set(o, ip, "spec", "clusterIP")
			}
		}
		set(o, A{get(o, "spec", "clusterIP")}, "spec", "clusterIPs")
	}
	at := int(time.Now().UnixMilli()) % 2700
	mine := map[string]any{} // the same port for each protocol
	for _, p := range arr(o, "spec", "ports") {
		p, k := p.(M), fmt.Sprint(get(p, "port"))
		if t != "NodePort" && t != "LoadBalancer" {
			delete(p, "nodePort")
		} else if numOr(p, 0, "nodePort") == 0 && mine[k] != nil {
			p["nodePort"] = mine[k]
		} else if numOr(p, 0, "nodePort") == 0 {
			for nps[30000+at] {
				at = (at + 1) % 2700
			}
			p["nodePort"], nps[30000+at] = 30000+at, true
		}
		mine[k] = p["nodePort"]
	}
}

func condition(t string, yes bool, reason string) M {
	s := "False"
	if yes {
		s = "True"
	}
	return M{"type": t, "status": s, "reason": reason, "lastTransitionTime": stamp(), "lastUpdateTime": stamp(), "message": ""}
}

// conditions keeps the time of a condition that didn't change.
func setConditions(o M, cs ...M) {
	old := arr(o, "status", "conditions")
	var out A
	for _, c := range cs {
		for _, x := range old {
			if str(x, "type") == str(c, "type") && str(x, "status") == str(c, "status") {
				c["lastTransitionTime"], c["lastUpdateTime"] = get(x, "lastTransitionTime"), get(x, "lastUpdateTime")
			}
		}
		out = append(out, c)
	}
	set(o, out, "status", "conditions")
}
func established(c M) {
	st.update(res("customresourcedefinitions"), "", name(c), func(o M) (M, error) {
		setConditions(o, condition("NamesAccepted", true, "NoConflicts"), condition("Established", true, "InitialNamesAccepted"))
		set(o, get(o, "spec", "names"), "status", "acceptedNames")
		return o, nil
	})
}
func updateStatus(rs string, o M, s M) {
	st.update(res(rs), ns(o), name(o), func(o M) (M, error) {
		for k, v := range s {
			set(o, v, "status", k)
		}
		return o, nil
	})
}
func record(o M, kind, typ, reason, msg string) {
	n := ns(o)
	if n == "" {
		n = "default"
	}
	for _, e := range st.list(res("events"), n) {
		if about := obj(e, "involvedObject"); str(about, "uid") == uid(o) && str(e, "reason") == reason && str(e, "message") == msg {
			st.update(res("events"), n, name(e), func(e M) (M, error) { // once more
				e["count"], e["lastTimestamp"] = numOr(e, 1, "count")+1, stamp()
				return e, nil
			})
			return
		}
		if t, err := time.Parse(time.RFC3339, str(e, "lastTimestamp")); err == nil && time.Since(t) > time.Hour {
			st.delete(res("events"), n, name(e), 0)
		}
	}
	st.create(res("events"), M{"apiVersion": "v1", "kind": "Event", "metadata": M{"name": name(o) + "." + rnd(12), "namespace": n}, "type": typ, "reason": reason, "message": msg,
		"involvedObject": M{"kind": kind, "namespace": ns(o), "name": name(o), "uid": uid(o), "apiVersion": or(str(o, "apiVersion"), "v1")}, "firstTimestamp": stamp(), "lastTimestamp": stamp(), "count": 1, "source": M{"component": "mini"}})
}

func owner(o M) (string, string) {
	for _, r := range arr(o, "metadata", "ownerReferences") {
		if boolean(r, "controller") {
			return str(r, "uid"), str(r, "kind")
		}
	}
	return "", ""
}
func eachDependent(u string, f func(*Res, M)) {
	st.RLock()
	rs := resources
	st.RUnlock()
	for _, r := range rs {
		for _, o := range st.list(r, "") {
			for _, x := range arr(o, "metadata", "ownerReferences") {
				if str(x, "uid") == u {
					f(r, o)
				}
			}
		}
	}
}

// collect deletes what lost its owner, or its namespace.
func collect() {
	st.RLock()
	alive := map[string]bool{}
	rs := resources
	nss := map[string]bool{}
	seen := map[string]bool{}
	type item struct {
		r *Res
		o M
	}
	var all []item
	for _, r := range rs {
		if seen[r.key()] {
			continue
		}
		seen[r.key()] = true
		for _, o := range st.objs[r.key()] {
			alive[uid(o)] = true
			all = append(all, item{r, o})
			if r.is("namespaces") {
				nss[name(o)] = true
			}
		}
	}
	st.RUnlock()
	for _, x := range all {
		if str(x.o, "metadata", "deletionTimestamp") != "" {
			continue
		}
		gone := x.r.Namespaced && !nss[ns(x.o)]
		if refs := arr(x.o, "metadata", "ownerReferences"); len(refs) > 0 && !gone {
			gone = true
			for _, r := range refs {
				gone = gone && !alive[str(r, "uid")]
			}
		}
		if gone {
			remove(x.r, ns(x.o), name(x.o), 30, true)
		}
	}
	evs := st.list(res("events"), "")
	if len(evs) > 300 {
		sort.Slice(evs, func(i, j int) bool { return str(evs[i], "lastTimestamp") < str(evs[j], "lastTimestamp") })
		for _, e := range evs[:len(evs)-200] {
			st.delete(res("events"), ns(e), name(e), 0)
		}
	}
}

// adopt takes on the pods without an owner that match the selector, and lets go of those that don't match any more.
func adopt(what *Res, o M, kind, api string) {
	sel := get(o, "spec", "selector")
	if kind == "ReplicationController" {
		sel = M{"matchLabels": sel}
	}
	if len(obj(sel, "matchLabels"))+len(arr(sel, "matchExpressions")) == 0 {
		return
	}
	for _, p := range st.list(what, ns(o)) {
		u, _ := owner(p)
		fits := picks(sel, obj(p, "metadata", "labels"))
		if deleting(p) || (u != "" || !fits || finished(p)) && (u != uid(o) || fits) {
			continue
		}
		st.update(what, ns(p), name(p), func(p M) (M, error) {
			var refs A
			for _, r := range arr(p, "metadata", "ownerReferences") {
				if str(r, "uid") != uid(o) {
					refs = append(refs, r)
				}
			}
			if fits {
				refs = append(refs, M{"apiVersion": api, "kind": kind, "name": name(o), "uid": uid(o), "controller": true, "blockOwnerDeletion": true})
			}
			if refs == nil {
				delete(obj(p, "metadata"), "ownerReferences")
			} else {
				set(p, refs, "metadata", "ownerReferences")
			}
			return p, nil
		})
	}
}
func podsOf(o M) (all []M) {
	for _, p := range st.list(res("pods"), ns(o)) {
		if u, _ := owner(p); u == uid(o) {
			all = append(all, p)
		}
	}
	return
}
func newPod(o M, kind, api, nm string, labels M, change ...func(M)) (M, error) {
	t := cp(obj(o, "spec", "template"))
	p := M{"apiVersion": "v1", "kind": "Pod", "metadata": M{}, "spec": t["spec"]}
	if m := obj(t, "metadata"); m != nil {
		p["metadata"] = m
	}
	set(p, nm, "metadata", "name")
	set(p, ns(o), "metadata", "namespace")
	for k, v := range labels {
		set(p, v, "metadata", "labels", k)
	}
	set(p, A{M{"apiVersion": api, "kind": kind, "name": name(o), "uid": uid(o), "controller": true, "blockOwnerDeletion": true}}, "metadata", "ownerReferences")
	for _, f := range change {
		f(p)
	}
	r, err := create(res("pods"), p, false)
	if err == nil {
		record(o, kind, "Normal", "SuccessfulCreate", "Created pod: "+nm)
	}
	return r, err
}
func ready(p M) bool {
	for _, c := range arr(p, "status", "conditions") {
		if str(c, "type") == "Ready" {
			return str(c, "status") == "True"
		}
	}
	return false
}
func finished(p M) bool { x := str(p, "status", "phase"); return x == "Succeeded" || x == "Failed" }
func deleting(o M) bool { return str(o, "metadata", "deletionTimestamp") != "" }

// identify gives a new Job its selector and labels, which clients read back at once.
func identify(o M) {
	u := newUID()
	set(o, u, "metadata", "uid")
	set(o, u, "spec", "selector", "matchLabels", "batch.kubernetes.io/controller-uid")
	labels := map[string]string{"batch.kubernetes.io/controller-uid": u, "controller-uid": u, "batch.kubernetes.io/job-name": name(o), "job-name": name(o)}
	for k, v := range labels {
		set(o, v, "spec", "template", "metadata", "labels", k)
	}
	set(o, stamp(), "status", "startTime")
}

func syncJob(j M) {
	if deleting(j) || boolean(j, "spec", "suspend") {
		return
	}
	for _, c := range arr(j, "status", "conditions") {
		if str(c, "status") == "True" && (str(c, "type") == "Complete" || str(c, "type") == "Failed") {
			if ttl, ok := num(j, "spec", "ttlSecondsAfterFinished"); ok {
				if t, _ := time.Parse(time.RFC3339, str(c, "lastTransitionTime")); time.Since(t) > time.Duration(ttl)*time.Second {
					remove(res("jobs"), ns(j), name(j), 0, true)
				}
			}
			return
		}
	}
	adopt(res("pods"), j, "Job", "batch/v1")
	active, okN, bad := 0, 0, 0
	var restarts int
	for _, p := range podsOf(j) {
		_, _, n := podStatus(p)
		restarts += n
		switch {
		case str(p, "status", "phase") == "Succeeded":
			okN++
		case str(p, "status", "phase") == "Failed" || deleting(p):
			bad++
		default:
			active++
		}
	}
	want, par, limit := numOr(j, 1, "spec", "completions"), numOr(j, 1, "spec", "parallelism"), numOr(j, 6, "spec", "backoffLimit")
	s := M{"active": active, "succeeded": okN, "failed": bad, "ready": 0}
	late := false
	if d, ok := num(j, "spec", "activeDeadlineSeconds"); ok {
		t, _ := time.Parse(time.RFC3339, str(j, "status", "startTime"))
		late = time.Since(t) > time.Duration(d)*time.Second
	}
	fin := func(t, reason string) {
		c := condition(t, true, reason)
		s["conditions"] = A{c}
		for _, p := range podsOf(j) {
			if !finished(p) {
				remove(res("pods"), ns(p), name(p), 30, true)
			}
		}
		s["active"] = 0
	}
	switch {
	case okN >= want:
		s["completionTime"] = stamp()
		fin("Complete", "CompletionsReached")
		record(j, "Job", "Normal", "Completed", "Job completed")
	case late:
		fin("Failed", "DeadlineExceeded")
	case bad > limit || restarts > limit:
		fin("Failed", "BackoffLimitExceeded")
		record(j, "Job", "Warning", "BackoffLimitExceeded", "Job has reached the specified backoff limit")
	default:
		if t := lastEnd(j); bad > 0 && time.Since(t) < min(10*time.Second<<min(bad-1, 6), 6*time.Minute) {
			break // the next try waits longer each time
		}
		for i := active; i < par && i < want-okN; i++ {
			if _, err := newPod(j, "Job", "batch/v1", name(j)+"-"+rnd(5), nil); err == nil {
				active++
			}
		}
		s["active"] = active
	}
	updateStatus("jobs", j, s)
}

func lastEnd(j M) (t time.Time) {
	for _, p := range podsOf(j) {
		for _, c := range arr(p, "status", "containerStatuses") {
			if e, _ := time.Parse(time.RFC3339, str(c, "state", "terminated", "finishedAt")); e.After(t) {
				t = e
			}
		}
	}
	return
}

func hash(v any) string {
	b, _ := json.Marshal(v)
	h := uint32(2166136261)
	for _, c := range b {
		h = (h ^ uint32(c)) * 16777619
	}
	return fmt.Sprintf("%x", h)
}

// A set of pods: a ReplicaSet or a StatefulSet.
func syncSet(kind, plural string, o M) {
	if deleting(o) {
		return
	}
	want := numOr(o, 1, "spec", "replicas")
	rev := hash(get(o, "spec", "template"))
	loose := plural == "replicasets" || plural == "replicationcontrollers" // pods are alike, and stay when the template changes
	adopt(res("pods"), o, kind, res(plural).apiVersion())
	var live, stale []M
	names := map[string]bool{}
	for _, p := range podsOf(o) {
		names[name(p)] = true
		if finished(p) || deleting(p) {
			continue
		}
		if !loose && str(p, "metadata", "labels", "controller-revision-hash") != rev {
			stale = append(stale, p)
		}
		live = append(live, p)
	}
	n := 0
	for _, p := range live {
		if ready(p) {
			n++
		}
	}
	waits := 0 // new ones that aren't ready
	for _, p := range live {
		if !ready(p) && !slices.ContainsFunc(stale, func(q M) bool { return uid(q) == uid(p) }) {
			waits++
		}
	}
	if len(stale) > 0 && len(names) == len(live) && waits == 0 && len(live) >= want && str(o, "spec", "updateStrategy", "type") != "OnDelete" {
		// one after the other, from the last, each once the one before it is ready
		number := func(p M) int { i, _ := strconv.Atoi(name(p)[strings.LastIndex(name(p), "-")+1:]); return i }
		sort.Slice(stale, func(i, j int) bool { return number(stale[i]) > number(stale[j]) })
		remove(res("pods"), ns(o), name(stale[0]), 30, true)
	}
	for i := len(live); i < want; i++ {
		nm, labels, vols := name(o)+"-"+rnd(5), M{}, A{}
		if !loose {
			labels["controller-revision-hash"] = rev
		}
		if plural == "statefulsets" { // in order, one after the other
			if n < len(live) {
				break
			}
			for k := 0; ; k++ {
				if nm = fmt.Sprintf("%s-%d", name(o), k); !names[nm] {
					break
				}
			}
			if k := strings.TrimPrefix(nm, name(o)+"-"); k != "0" && k >= fmt.Sprint(want) && len(k) >= len(fmt.Sprint(want)) {
				break
			}
			for _, t := range arr(o, "spec", "volumeClaimTemplates") {
				c := cp(t.(M))
				set(c, str(t, "metadata", "name")+"-"+nm, "metadata", "name")
				set(c, ns(o), "metadata", "namespace")
				create(res("persistentvolumeclaims"), c, false)
				vols = append(vols, M{"name": get(t, "metadata", "name"), "persistentVolumeClaim": M{"claimName": name(c)}})
			}
		}
		if _, err := newPod(o, kind, res(plural).apiVersion(), nm, labels, func(p M) {
			for _, v := range arr(p, "spec", "volumes") {
				mine := false
				for _, x := range vols {
					mine = mine || str(x, "name") == str(v, "name")
				}
				if !mine {
					vols = append(vols, v)
				}
			}
			if len(vols) > 0 {
				set(p, vols, "spec", "volumes")
			}
		}); err != nil {
			break
		}
		if plural == "statefulsets" {
			break
		}
	}
	if len(live) > want && loose { // those that aren't ready go first, then those with most like them on their node
		on, rank := map[string]int{}, map[string]int{}
		for _, p := range live {
			nm := str(p, "spec", "nodeName")
			rank[uid(p)] = on[nm]
			on[nm]++
			if !ready(p) {
				rank[uid(p)] += 1000
			}
		}
		sort.SliceStable(live, func(i, j int) bool { return rank[uid(live[i])] < rank[uid(live[j])] })
	}
	for i := want; i < len(live); i++ {
		remove(res("pods"), ns(o), name(live[i]), 30, true)
	}
	s := M{"replicas": len(live), "readyReplicas": n, "availableReplicas": n, "observedGeneration": get(o, "metadata", "generation")}
	if !loose {
		cur := or(str(o, "status", "currentRevision"), rev)
		if len(stale) == 0 && len(live) >= want {
			cur = rev
		}
		s["currentRevision"], s["updateRevision"], s["updatedReplicas"], s["currentReplicas"] = cur, rev, len(live)-len(stale), len(stale)
		if cur == rev {
			s["currentReplicas"] = len(live)
		}
	}
	updateStatus(plural, o, s)
}

func syncDeployment(d M) {
	if deleting(d) {
		return
	}
	h := hash(get(d, "spec", "template"))
	want := numOr(d, 1, "spec", "replicas")
	nm := name(d) + "-" + h
	rs := res("replicasets")
	adopt(rs, d, "Deployment", "apps/v1")
	cur := st.get(rs, ns(d), nm)
	if cur == nil {
		t := cp(obj(d, "spec", "template"))
		set(t, h, "metadata", "labels", "pod-template-hash")
		sel := cp(obj(d, "spec", "selector"))
		set(sel, h, "matchLabels", "pod-template-hash")
		c, err := create(rs, M{"metadata": M{"name": nm, "namespace": ns(d), "labels": get(t, "metadata", "labels"), "ownerReferences": A{M{"apiVersion": "apps/v1", "kind": "Deployment", "name": name(d), "uid": uid(d), "controller": true, "blockOwnerDeletion": true}}},
			"spec": M{"replicas": want, "selector": sel, "template": t}}, false)
		if err != nil {
			return
		}
		cur = c
		record(d, "Deployment", "Normal", "ScalingReplicaSet", fmt.Sprintf("Scaled up replica set %s to %d", nm, want))
	}
	if numOr(cur, 0, "spec", "replicas") != want {
		cur, _ = st.update(rs, ns(d), nm, func(o M) (M, error) { set(o, want, "spec", "replicas"); return o, nil })
	}
	last := 0
	const revision = "deployment.kubernetes.io/revision"
	for _, o := range st.list(rs, ns(d)) {
		if u, _ := owner(o); u == uid(d) && name(o) != nm {
			n, _ := strconv.Atoi(str(o, "metadata", "annotations", revision))
			last = max(last, n)
		}
	}
	if n, _ := strconv.Atoi(str(cur, "metadata", "annotations", revision)); n <= last {
		mark := func(o M) (M, error) {
			set(o, strconv.Itoa(last+1), "metadata", "annotations", revision)
			return o, nil
		}
		cur, _ = st.update(rs, ns(d), nm, mark)
		st.update(res("deployments"), ns(d), name(d), mark)
	}
	avail := numOr(cur, 0, "status", "availableReplicas")
	total := numOr(cur, 0, "status", "replicas")
	recreate := str(d, "spec", "strategy", "type") == "Recreate"
	for _, o := range st.list(rs, ns(d)) {
		if u, _ := owner(o); u != uid(d) || name(o) == nm {
			continue
		}
		total += numOr(o, 0, "status", "replicas")
		if (avail >= want || recreate) && numOr(o, 0, "spec", "replicas") > 0 {
			st.update(rs, ns(d), name(o), func(o M) (M, error) { set(o, 0, "spec", "replicas"); return o, nil })
		}
	}
	st.update(res("deployments"), ns(d), name(d), func(o M) (M, error) {
		vals := M{"replicas": total, "readyReplicas": avail, "availableReplicas": avail, "updatedReplicas": numOr(cur, 0, "status", "replicas"), "unavailableReplicas": max(0, want-avail), "observedGeneration": get(o, "metadata", "generation")}
		for k, v := range vals {
			set(o, v, "status", k)
		}
		pr := condition("Progressing", true, "NewReplicaSetAvailable")
		setConditions(o, condition("Available", avail >= want, "MinimumReplicasAvailable"), pr)
		return o, nil
	})
}

func syncCronJob(c M) {
	if deleting(c) || boolean(c, "spec", "suspend") {
		return
	}
	now := time.Now().UTC().Truncate(time.Minute)
	if last := str(c, "status", "lastScheduleTime"); last == now.Format(time.RFC3339) || !cronMatch(str(c, "spec", "schedule"), now) {
		return
	}
	if str(c, "metadata", "creationTimestamp") > now.Format(time.RFC3339) {
		return
	}
	t := cp(obj(c, "spec", "jobTemplate"))
	def(t, M{}, "metadata")
	set(t, fmt.Sprintf("%s-%d", name(c), now.Unix()/60), "metadata", "name")
	set(t, ns(c), "metadata", "namespace")
	set(t, A{M{"apiVersion": "batch/v1", "kind": "CronJob", "name": name(c), "uid": uid(c), "controller": true}}, "metadata", "ownerReferences")
	create(res("jobs"), t, false)
	updateStatus("cronjobs", c, M{"lastScheduleTime": now.Format(time.RFC3339)})
}
func cronMatch(s string, t time.Time) bool {
	f := strings.Fields(s)
	if len(f) != 5 {
		return false
	}
	for i, v := range []int{t.Minute(), t.Hour(), t.Day(), int(t.Month()), int(t.Weekday())} {
		yes := false
		for _, p := range strings.Split(f[i], ",") {
			step := 1
			if a, b, ok := strings.Cut(p, "/"); ok {
				p = a
				fmt.Sscan(b, &step)
			}
			lo, hi := 0, 99
			if p != "*" {
				a, b, r := strings.Cut(p, "-")
				fmt.Sscan(a, &lo)
				hi = lo
				if r {
					fmt.Sscan(b, &hi)
				}
			}
			yes = yes || v >= lo && v <= hi && (v-lo)%max(step, 1) == 0
		}
		if !yes {
			return false
		}
	}
	return true
}

func syncService(s M) {
	n := ns(s)
	sel := obj(s, "spec", "selector")
	if len(sel) == 0 {
		mirror(s)
		return
	}
	// a pod counts for the ports that it has: those with the same ones are together
	type group struct {
		ports, yes, no, eps A
	}
	var groups []*group
	by := map[string]*group{}
	for _, p := range st.list(res("pods"), n) {
		ip := str(p, "status", "podIP")
		if ip == "" || finished(p) || deleting(p) || !matchLabels(selectorString(sel), obj(p, "metadata", "labels")) {
			continue
		}
		var ports A
		for _, q := range arr(s, "spec", "ports") {
			t := numOr(q, 0, "targetPort")
			if nm := str(q, "targetPort"); nm != "" { // a named port of the pod
				for _, c := range arr(p, "spec", "containers") {
					for _, x := range arr(c, "ports") {
						if str(x, "name") == nm {
							t = numOr(x, 0, "containerPort")
						}
					}
				}
			}
			if t != 0 {
				ports = append(ports, M{"name": str(q, "name"), "port": t, "protocol": or(str(q, "protocol"), "TCP")})
			}
		}
		if ports == nil && len(arr(s, "spec", "ports")) > 0 {
			continue
		}
		k := hash(ports)
		g := by[k]
		if g == nil {
			g = &group{ports: ports}
			by[k], groups = g, append(groups, g)
		}
		a := M{"ip": ip, "nodeName": str(p, "spec", "nodeName"), "targetRef": M{"kind": "Pod", "namespace": n, "name": name(p), "uid": uid(p)}}
		if h := str(p, "spec", "hostname"); h != "" && str(p, "spec", "subdomain") == name(s) {
			a["hostname"] = h
		}
		up := ready(p) || boolean(s, "spec", "publishNotReadyAddresses")
		if up {
			g.yes = append(g.yes, a)
		} else {
			g.no = append(g.no, a)
		}
		e := M{"addresses": A{ip}, "conditions": M{"ready": up, "serving": ready(p), "terminating": false}, "nodeName": a["nodeName"], "targetRef": a["targetRef"]}
		if h := a["hostname"]; h != nil {
			e["hostname"] = h
		}
		g.eps = append(g.eps, e)
	}
	var subs A
	for _, g := range groups {
		sub := M{"ports": g.ports}
		if g.yes != nil {
			sub["addresses"] = g.yes
		}
		if g.no != nil {
			sub["notReadyAddresses"] = g.no
		}
		subs = append(subs, sub)
	}
	ref := A{M{"apiVersion": "v1", "kind": "Service", "name": name(s), "uid": uid(s), "controller": true}}
	put := func(r *Res, nm string, f func(M)) {
		if st.get(r, n, nm) == nil {
			o := M{"apiVersion": r.apiVersion(), "kind": r.Kind, "metadata": M{"name": nm, "namespace": n, "ownerReferences": ref, "labels": M{"kubernetes.io/service-name": name(s), "endpointslice.kubernetes.io/managed-by": "endpointslice-controller.k8s.io"}}}
			f(o)
			st.create(r, o)
			return
		}
		st.update(r, n, nm, func(o M) (M, error) { f(o); return o, nil })
	}
	put(res("endpoints"), name(s), func(o M) { o["subsets"] = subs })
	if groups == nil {
		groups = []*group{{ports: A{}, eps: A{}}}
	}
	slice := func(i int) string {
		if i == 0 {
			return name(s) + "-mini"
		}
		return fmt.Sprintf("%s-mini-%d", name(s), i)
	}
	i := 0
	for _, g := range groups {
		put(res("endpointslices"), slice(i), func(o M) { o["addressType"], o["endpoints"], o["ports"] = "IPv4", g.eps, g.ports })
		i++
	}
	for ; st.get(res("endpointslices"), n, slice(i)) != nil; i++ {
		st.delete(res("endpointslices"), n, slice(i), 0)
	}
}

// syncBudget says how many of a PodDisruptionBudget's pods can go now.
func syncBudget(b M) {
	var all, up int
	for _, p := range st.list(res("pods"), ns(b)) {
		if picks(get(b, "spec", "selector"), obj(p, "metadata", "labels")) && !finished(p) && !deleting(p) {
			all++
			if ready(p) {
				up++
			}
		}
	}
	part := func(v any) (int, bool) {
		if s, ok := v.(string); ok {
			n, err := strconv.Atoi(strings.TrimSuffix(s, "%"))
			return (all*n + 99) / 100, err == nil
		}
		return num(M{"v": v}, "v")
	}
	want := all
	if n, ok := part(get(b, "spec", "minAvailable")); ok {
		want = n
	} else if n, ok := part(get(b, "spec", "maxUnavailable")); ok {
		want = max(0, all-n)
	} else {
		want = min(1, all)
	}
	can := max(0, up-want)
	st.update(res("poddisruptionbudgets"), ns(b), name(b), func(o M) (M, error) {
		for k, v := range (M{"currentHealthy": up, "desiredHealthy": want, "expectedPods": all, "disruptionsAllowed": can, "observedGeneration": get(o, "metadata", "generation")}) {
			set(o, v, "status", k)
		}
		why := map[bool]string{true: "SufficientPods", false: "InsufficientPods"}[can > 0]
		setConditions(o, condition("DisruptionAllowed", can > 0, why))
		return o, nil
	})
}

// budgeted is an error if a pod may not be evicted now.
func budgeted(p M) error {
	if !ready(p) || p == nil {
		return nil
	}
	for _, b := range st.list(res("poddisruptionbudgets"), ns(p)) {
		if picks(get(b, "spec", "selector"), obj(p, "metadata", "labels")) {
			syncBudget(b)
			if numOr(st.get(res("poddisruptionbudgets"), ns(b), name(b)), 0, "status", "disruptionsAllowed") < 1 {
				return &apiErr{429, "TooManyRequests", "Cannot evict pod as it would violate the pod's disruption budget."}
			}
		}
	}
	return nil
}

// mirror makes an endpoint slice of the endpoints that someone gave a service without a selector.
func mirror(s M) {
	r, nm := res("endpointslices"), name(s)+"-mirror"
	ep := st.get(res("endpoints"), ns(s), name(s))
	if ep == nil {
		if st.get(r, ns(s), nm) != nil {
			st.delete(r, ns(s), nm, 0)
		}
		return
	}
	eps, ports := A{}, A{}
	for _, sub := range arr(ep, "subsets") {
		for _, l := range []string{"addresses", "notReadyAddresses"} {
			for _, a := range arr(sub, l) {
				e := M{"addresses": A{str(a, "ip")}, "conditions": M{"ready": l == "addresses"}}
				for _, k := range []string{"nodeName", "targetRef"} {
					if v := get(a, k); v != nil {
						e[k] = v
					}
				}
				eps = append(eps, e)
			}
		}
		ports = arr(sub, "ports")
	}
	f := func(o M) (M, error) {
		o["addressType"], o["endpoints"], o["ports"] = "IPv4", eps, ports
		return o, nil
	}
	if st.get(r, ns(s), nm) != nil {
		st.update(r, ns(s), nm, f)
		return
	}
	by := "endpointslicemirroring-controller.k8s.io"
	if name(s) == "kubernetes" {
		by = "endpointslice-controller.k8s.io"
	}
	o, _ := f(M{"apiVersion": r.apiVersion(), "kind": r.Kind, "metadata": M{"name": nm, "namespace": ns(s), "labels": M{"kubernetes.io/service-name": name(s), "endpointslice.kubernetes.io/managed-by": by},
		"ownerReferences": A{M{"apiVersion": "v1", "kind": "Endpoints", "name": name(ep), "uid": uid(ep), "controller": true}}}})
	st.create(r, o)
}

func syncClaim(c M) {
	if str(c, "status", "phase") == "Bound" || deleting(c) {
		return
	}
	v := "pvc-" + uid(c)
	size := get(c, "spec", "resources", "requests", "storage")
	create(res("persistentvolumes"), M{"metadata": M{"name": v}, "spec": M{"capacity": M{"storage": size}, "accessModes": get(c, "spec", "accessModes"), "persistentVolumeReclaimPolicy": "Delete", "storageClassName": get(c, "spec", "storageClassName"),
		"hostPath": M{"path": dataDir + "/volumes/" + v}, "claimRef": M{"kind": "PersistentVolumeClaim", "namespace": ns(c), "name": name(c), "uid": uid(c)}}}, false)
	st.update(res("persistentvolumes"), "", v, func(o M) (M, error) { set(o, "Bound", "status", "phase"); return o, nil })
	st.update(res("persistentvolumeclaims"), ns(c), name(c), func(o M) (M, error) {
		set(o, v, "spec", "volumeName")
		o["status"] = M{"phase": "Bound", "accessModes": get(c, "spec", "accessModes"), "capacity": M{"storage": size}}
		return o, nil
	})
}

// sync is the one loop of all controllers. Everything is in memory, so to look at all of it is cheap.
func syncAll() {
	syncNodes()
	for _, n := range st.list(res("namespaces"), "") {
		if st.get(res("serviceaccounts"), name(n), "default") == nil && !deleting(n) {
			create(res("serviceaccounts"), M{"metadata": M{"name": "default", "namespace": name(n)}}, false)
			create(res("configmaps"), M{"metadata": M{"name": "kube-root-ca.crt", "namespace": name(n)}, "data": M{"ca.crt": string(caPEM)}}, false)
		}
	}
	each := func(r string, f func(M)) {
		for _, o := range st.list(res(r), "") {
			f(o)
		}
	}
	each("persistentvolumeclaims", syncClaim)
	each("cronjobs", syncCronJob)
	each("jobs", syncJob)
	each("deployments", syncDeployment)
	each("replicasets", func(o M) { syncSet("ReplicaSet", "replicasets", o) })
	each("replicationcontrollers", func(o M) { syncSet("ReplicationController", "replicationcontrollers", o) })
	each("statefulsets", func(o M) { syncSet("StatefulSet", "statefulsets", o) })
	each("daemonsets", syncDaemonSet)
	each("services", syncService)
	each("poddisruptionbudgets", syncBudget)
	each("persistentvolumes", func(v M) {
		if u := str(v, "spec", "claimRef", "uid"); u != "" && strings.HasPrefix(name(v), "pvc-") {
			if c := st.get(res("persistentvolumeclaims"), str(v, "spec", "claimRef", "namespace"), str(v, "spec", "claimRef", "name")); c == nil || uid(c) != u {
				st.delete(res("persistentvolumes"), "", name(v), 0)
				dropVolume(str(v, "spec", "hostPath", "path"))
			}
		}
	})
	collect()
	evict()
	schedule()
	syncPods()
	syncNetwork()
}
func controllers() {
	tick := time.NewTicker(5 * time.Second)
	for {
		func() {
			defer func() {
				if e := recover(); e != nil {
					fmt.Fprintln(os.Stderr, "sync:", e)
				}
			}()
			syncAll()
		}()
		select {
		case <-st.changed:
			time.Sleep(20 * time.Millisecond) // several changes at once are one
		case <-tick.C:
		}
	}
}
