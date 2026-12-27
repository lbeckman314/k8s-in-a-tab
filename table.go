package main

import (
	"fmt"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

func age(t string) string {
	x, err := time.Parse(time.RFC3339, t)
	if err != nil {
		return "<unknown>"
	}
	return dur(time.Since(x))
}
func dur(d time.Duration) string {
	s := int(d.Seconds())
	switch {
	case s < 0:
		return "0s"
	case s < 120:
		return fmt.Sprintf("%ds", s)
	case s < 600:
		return strings.TrimSuffix(fmt.Sprintf("%dm%ds", s/60, s%60), "m0s") + map[bool]string{true: "m"}[s%60 == 0]
	case s < 10800:
		return fmt.Sprintf("%dm", s/60)
	case s < 172800:
		return fmt.Sprintf("%dh", s/3600)
	}
	return fmt.Sprintf("%dd", s/86400)
}
func or(s, d string) string {
	if s == "" {
		return d
	}
	return s
}
func frac(o M, a, b string) string {
	return fmt.Sprintf("%d/%d", numOr(o, 0, "status", a), numOr(o, 0, "spec", b))
}
func podStatus(o M) (ready string, status string, restarts int) {
	n, all := 0, len(arr(o, "spec", "containers"))
	status = or(str(o, "status", "reason"), str(o, "status", "phase"))
	for i, c := range arr(o, "status", "initContainerStatuses") {
		if t := obj(c, "state", "terminated"); t != nil {
			if numOr(t, 0, "exitCode") == 0 {
				continue
			}
			return fmt.Sprintf("0/%d", all), "Init:" + or(str(t, "reason"), "Error"), restarts
		}
		status = fmt.Sprintf("Init:%d/%d", i, len(arr(o, "spec", "initContainers")))
		break
	}
	for _, c := range arr(o, "status", "containerStatuses") {
		restarts += numOr(c, 0, "restartCount")
		if boolean(c, "ready") {
			n++
		}
		if r := str(c, "state", "waiting", "reason"); r != "" && !strings.HasPrefix(status, "Init") {
			status = r
		} else if r := str(c, "state", "terminated", "reason"); r != "" {
			status = r
		}
	}
	if str(o, "metadata", "deletionTimestamp") != "" {
		status = "Terminating"
	}
	return fmt.Sprintf("%d/%d", n, all), status, restarts
}

type col struct {
	name string
	wide bool
	f    func(M) any
}

func path(p ...string) func(M) any {
	return func(o M) any {
		if v := get(o, p...); v != nil {
			return fmt.Sprint(v)
		}
		return "<none>"
	}
}
func images(o M) any {
	var s []string
	for _, c := range arr(o, "spec", "template", "spec", "containers") {
		s = append(s, str(c, "image"))
	}
	return strings.Join(s, ",")
}
func ports(o M) any {
	var s []string
	for _, p := range arr(o, "spec", "ports") {
		x := fmt.Sprint(get(p, "port"))
		if n, ok := num(p, "nodePort"); ok {
			x += ":" + strconv.Itoa(n)
		}
		s = append(s, x+"/"+or(str(p, "protocol"), "TCP"))
	}
	return or(strings.Join(s, ","), "<none>")
}
func modes(o M) any {
	s := fmt.Sprint(arr(o, "spec", "accessModes"))
	return strings.Trim(strings.NewReplacer("ReadWriteOnce", "RWO", "ReadOnlyMany", "ROX", "ReadWriteMany", "RWX").Replace(s), "[]")
}

func nodeStatus(o M) any {
	s := "NotReady"
	if ready(o) {
		s = "Ready"
	}
	if boolean(o, "spec", "unschedulable") {
		s += ",SchedulingDisabled"
	}
	return s
}
func nodeRoles(o M) any {
	var s []string
	for k := range obj(o, "metadata", "labels") {
		if r, ok := strings.CutPrefix(k, "node-role.kubernetes.io/"); ok {
			s = append(s, r)
		}
	}
	sort.Strings(s)
	return or(strings.Join(s, ","), "<none>")
}

var columns = map[string][]col{
	"pods": {{"Ready", false, func(o M) any { r, _, _ := podStatus(o); return r }}, {"Status", false, func(o M) any { _, s, _ := podStatus(o); return s }},
		{"Restarts", false, func(o M) any { _, _, n := podStatus(o); return strconv.Itoa(n) }}, {"Age", false, nil}, {"IP", true, path("status", "podIP")}, {"Node", true, path("spec", "nodeName")},
		{"Nominated Node", true, path("x")}, {"Readiness Gates", true, path("x")}},
	"nodes": {{"Status", false, nodeStatus}, {"Roles", false, nodeRoles}, {"Age", false, nil}, {"Version", false, path("status", "nodeInfo", "kubeletVersion")},
		{"Internal-IP", true, func(o M) any { return str(first(arr(o, "status", "addresses")), "address") }}, {"OS-Image", true, path("status", "nodeInfo", "osImage")}, {"Kernel-Version", true, path("status", "nodeInfo", "kernelVersion")}, {"Container-Runtime", true, path("status", "nodeInfo", "containerRuntimeVersion")}},
	"namespaces":   {{"Status", false, path("status", "phase")}, {"Age", false, nil}},
	"deployments":  {{"Ready", false, func(o M) any { return frac(o, "readyReplicas", "replicas") }}, {"Up-to-date", false, func(o M) any { return numOr(o, 0, "status", "updatedReplicas") }}, {"Available", false, func(o M) any { return numOr(o, 0, "status", "availableReplicas") }}, {"Age", false, nil}, {"Images", true, images}, {"Selector", true, func(o M) any { return selectorString(obj(o, "spec", "selector", "matchLabels")) }}},
	"replicasets":  {{"Desired", false, path("spec", "replicas")}, {"Current", false, func(o M) any { return numOr(o, 0, "status", "replicas") }}, {"Ready", false, func(o M) any { return numOr(o, 0, "status", "readyReplicas") }}, {"Age", false, nil}},
	"statefulsets": {{"Ready", false, func(o M) any { return frac(o, "readyReplicas", "replicas") }}, {"Age", false, nil}},
	"daemonsets":   {{"Desired", false, func(o M) any { return numOr(o, 0, "status", "desiredNumberScheduled") }}, {"Current", false, func(o M) any { return numOr(o, 0, "status", "currentNumberScheduled") }}, {"Ready", false, func(o M) any { return numOr(o, 0, "status", "numberReady") }}, {"Age", false, nil}},
	"jobs": {{"Status", false, func(o M) any {
		for _, c := range arr(o, "status", "conditions") {
			if t := str(c, "type"); t == "Complete" || t == "Failed" {
				return t
			}
		}
		return "Running"
	}}, {"Completions", false, func(o M) any { return frac(o, "succeeded", "completions") }}, {"Duration", false, func(o M) any {
		a, err := time.Parse(time.RFC3339, str(o, "status", "startTime"))
		if err != nil {
			return ""
		}
		b, err := time.Parse(time.RFC3339, str(o, "status", "completionTime"))
		if err != nil {
			b = time.Now()
		}
		return dur(b.Sub(a))
	}}, {"Age", false, nil}},
	"services":               {{"Type", false, path("spec", "type")}, {"Cluster-IP", false, path("spec", "clusterIP")}, {"External-IP", false, path("x")}, {"Port(s)", false, ports}, {"Age", false, nil}, {"Selector", true, func(o M) any { return or(selectorString(obj(o, "spec", "selector")), "<none>") }}},
	"configmaps":             {{"Data", false, func(o M) any { return len(obj(o, "data")) + len(obj(o, "binaryData")) }}, {"Age", false, nil}},
	"secrets":                {{"Type", false, path("type")}, {"Data", false, func(o M) any { return len(obj(o, "data")) }}, {"Age", false, nil}},
	"persistentvolumeclaims": {{"Status", false, path("status", "phase")}, {"Volume", false, path("spec", "volumeName")}, {"Capacity", false, path("status", "capacity", "storage")}, {"Access Modes", false, modes}, {"StorageClass", false, path("spec", "storageClassName")}, {"Age", false, nil}},
	"events": {{"Last Seen", false, func(o M) any { return age(str(o, "lastTimestamp")) }}, {"Type", false, path("type")}, {"Reason", false, path("reason")}, {"Object", false, func(o M) any {
		return strings.ToLower(str(o, "involvedObject", "kind")) + "/" + str(o, "involvedObject", "name")
	}}, {"Message", false, path("message")}},
}

func table(r *http.Request, rs *Res, items []M, rv int, header bool) M {
	cols := columns[rs.Plural]
	if cols == nil || rs.crd != nil {
		cols = []col{{"Age", false, nil}}
	}
	var defs, rows A
	if !rs.is("events") {
		defs = append(defs, M{"name": "Name", "type": "string", "format": "name", "priority": 0, "description": ""})
	}
	for _, c := range cols {
		pr := 0
		if c.wide {
			pr = 1
		}
		defs = append(defs, M{"name": c.name, "type": "string", "format": "", "priority": pr, "description": ""})
	}
	inc := r.URL.Query().Get("includeObject")
	for _, o := range items {
		var cells A
		if !rs.is("events") {
			cells = append(cells, name(o))
		}
		for _, c := range cols {
			if c.f == nil {
				cells = append(cells, age(str(o, "metadata", "creationTimestamp")))
			} else {
				cells = append(cells, c.f(o))
			}
		}
		row := M{"cells": cells}
		switch inc {
		case "Object":
			row["object"] = versioned(rs, o)
		case "None":
		default:
			row["object"] = M{"kind": "PartialObjectMetadata", "apiVersion": "meta.k8s.io/v1", "metadata": o["metadata"]}
		}
		rows = append(rows, row)
	}
	if rows == nil {
		rows = A{}
	}
	if !header {
		defs = nil
	}
	return M{"kind": "Table", "apiVersion": "meta.k8s.io/v1", "metadata": M{"resourceVersion": strconv.Itoa(rv)}, "columnDefinitions": defs, "rows": rows}
}
