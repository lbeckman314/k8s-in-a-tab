package main

import (
	"bufio"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

func send(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	json.NewEncoder(w).Encode(v)
}
func fail(w http.ResponseWriter, err error) {
	e, ok := err.(*apiErr)
	if !ok {
		e = &apiErr{500, "InternalError", err.Error()}
	}
	if os.Getenv("MINI_DEBUG") != "" {
		fmt.Fprintln(os.Stderr, stamp(), e.code, e.msg)
	}
	s := M{"kind": "Status", "apiVersion": "v1", "metadata": M{}, "status": "Failure", "message": e.msg, "reason": e.reason, "code": e.code}
	if e.code == 429 {
		s["details"] = M{"causes": A{M{"reason": "DisruptionBudget", "message": e.msg}}}
	}
	send(w, e.code, s)
}
func bad(f string, a ...any) error { return &apiErr{400, "BadRequest", fmt.Sprintf(f, a...)} }

func body(r *http.Request) (any, error) {
	b, err := io.ReadAll(io.LimitReader(r.Body, 16<<20))
	if err != nil {
		return nil, err
	}
	ct := r.Header.Get("Content-Type")
	if strings.Contains(ct, "protobuf") {
		if v, ok := fromProto(b); ok {
			return v, nil
		}
		return nil, &apiErr{415, "UnsupportedMediaType", "this protobuf object isn't supported; use JSON"}
	}
	var v any
	if strings.Contains(ct, "yaml") {
		if err = yaml.Unmarshal(b, &v); err == nil { // through JSON, for the same types of numbers
			b, err = json.Marshal(v)
		}
	}
	if err == nil {
		err = json.Unmarshal(b, &v)
	}
	if err != nil {
		return nil, bad("the body can't be read: %v", err)
	}
	return v, nil
}

func group(r *Res) M {
	var vs A
	seen := map[string]bool{}
	for _, x := range resources {
		if x.Group == r.Group && !seen[x.Version] {
			seen[x.Version] = true
			vs = append(vs, M{"groupVersion": x.apiVersion(), "version": x.Version})
		}
	}
	return M{"name": r.Group, "versions": vs, "preferredVersion": vs[0]}
}

func handle(w http.ResponseWriter, r *http.Request) {
	p := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
	r, err := authenticate(r)
	if err != nil {
		fail(w, err)
		return
	}
	// serve checks the access to resources
	if resource := p[0] == "api" && len(p) > 2 || p[0] == "apis" && len(p) > 3; !resource {
		if err := authorize(who(r), access{verb: strings.ToLower(r.Method), path: "/" + strings.Join(p, "/")}); err != nil {
			fail(w, err)
			return
		}
	}
	switch p[0] {
	case "healthz", "readyz", "livez":
		io.WriteString(w, "ok")
		return
	case "version":
		send(w, 200, M{"major": "1", "minor": "34", "gitVersion": "v1.34.0+mini", "platform": "linux/arm64", "goVersion": "go", "compiler": "gc", "gitCommit": "", "gitTreeState": "clean", "buildDate": "2026-12-27T00:00:00Z"})
		return
	case "state":
		if len(p) == 1 {
			state(w, r)
			return
		}
	case "images":
		if len(p) == 1 {
			imageFiles(w, r)
			return
		}
	case "stream":
		if r.Method == "GET" && len(p) == 1 {
			stream(w, r)
			return
		}
	case "openapi":
		openapi(w, p)
		return
	case "api":
		if len(p) == 1 {
			send(w, 200, M{"kind": "APIVersions", "versions": A{"v1"}, "serverAddressByClientCIDRs": A{}})
			return
		}
		serve(w, r, "", p[1], p[2:])
		return
	case "apis":
		st.RLock()
		var gs A
		seen := map[string]bool{"": true}
		var one M
		for _, x := range resources {
			if !seen[x.Group] {
				seen[x.Group] = true
				g := group(x)
				gs = append(gs, g)
				if len(p) == 2 && p[1] == x.Group {
					one = g
				}
			}
		}
		for _, g := range []string{"authentication.k8s.io", "authorization.k8s.io"} {
			v := M{"groupVersion": g + "/v1", "version": "v1"}
			gs = append(gs, M{"name": g, "versions": A{v}, "preferredVersion": v})
		}
		mv := M{"groupVersion": metricsGroup + "/v1beta1", "version": "v1beta1"}
		gs = append(gs, M{"name": metricsGroup, "versions": A{mv}, "preferredVersion": mv})
		st.RUnlock()
		if len(p) == 1 {
			send(w, 200, M{"kind": "APIGroupList", "apiVersion": "v1", "groups": gs})
			return
		}
		if len(p) == 2 && one != nil {
			one["kind"], one["apiVersion"] = "APIGroup", "v1"
			send(w, 200, one)
			return
		}
		if len(p) > 2 {
			serve(w, r, p[1], p[2], p[3:])
			return
		}
	}
	fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
}

func discovery(w http.ResponseWriter, g, v string) {
	st.RLock()
	defer st.RUnlock()
	rs := A{}
	gv := strings.Trim(g+"/"+v, "/")
	verbs := A{"create", "delete", "deletecollection", "get", "list", "patch", "update", "watch"}
	for _, x := range resources {
		if x.Group != g || x.Version != v {
			continue
		}
		m := M{"name": x.Plural, "singularName": strings.ToLower(x.Kind), "namespaced": x.Namespaced, "kind": x.Kind, "verbs": verbs}
		if x.Short != "" {
			var s A
			for _, n := range strings.Split(x.Short, ",") {
				s = append(s, n)
			}
			m["shortNames"] = s
		}
		if strings.Contains(" pods services deployments replicasets statefulsets daemonsets jobs cronjobs ", " "+x.Plural+" ") {
			m["categories"] = A{"all"}
		}
		rs = append(rs, m)
		if x.Subs == "" {
			continue
		}
		for _, s := range strings.Split(x.Subs, ",") {
			sv := A{"get", "patch", "update"}
			if s == "exec" {
				sv = A{"create", "get"}
			} else if s == "log" {
				sv = A{"get"}
			}
			rs = append(rs, M{"name": x.Plural + "/" + s, "singularName": "", "namespaced": x.Namespaced, "kind": x.Kind, "verbs": sv})
		}
	}
	if g == metricsGroup && v == "v1beta1" {
		rs = metricsDiscovery()
	}
	for _, k := range reviewKinds[g] {
		rs = append(rs, M{"name": strings.ToLower(k) + "s", "singularName": strings.ToLower(k), "namespaced": strings.HasPrefix(k, "Local"), "kind": k, "verbs": A{"create"}})
	}
	if len(rs) == 0 {
		fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
		return
	}
	send(w, 200, M{"kind": "APIResourceList", "apiVersion": "v1", "groupVersion": gv, "resources": rs})
}

// Just enough of OpenAPI for kubectl to leave the validation to the server.
func openapi(w http.ResponseWriter, p []string) {
	if len(p) < 2 || p[1] != "v3" {
		fail(w, &apiErr{404, "NotFound", "not served"})
		return
	}
	st.RLock()
	defer st.RUnlock()
	paths := M{}
	want := strings.Join(p[2:], "/")
	for _, x := range resources {
		base := "api/" + x.Version
		if x.Group != "" {
			base = "apis/" + x.apiVersion()
		}
		if want == "" {
			paths[base] = M{"serverRelativeURL": "/openapi/v3/" + base}
		} else if want == base {
			q := A{M{"name": "fieldValidation", "in": "query", "schema": M{"type": "string"}}, M{"name": "dryRun", "in": "query", "schema": M{"type": "string"}}}
			paths["/"+base+"/"+x.Plural+"/{name}"] = M{"parameters": A{}, "patch": M{"parameters": q, "responses": M{}, "x-kubernetes-group-version-kind": M{"group": x.Group, "version": x.Version, "kind": x.Kind}}}
		}
	}
	if want == "" {
		send(w, 200, M{"paths": paths})
		return
	}
	send(w, 200, M{"openapi": "3.0.0", "info": M{"title": "mini", "version": "1"}, "paths": paths})
}

func serve(w http.ResponseWriter, r *http.Request, g, v string, p []string) {
	if len(p) == 0 {
		discovery(w, g, v)
		return
	}
	n := ""
	if p[0] == "namespaces" && len(p) > 2 && p[2] != "status" && p[2] != "finalize" {
		n, p = p[1], p[2:]
	}
	if len(p) > 2 && p[2] == "proxy" && g == "" && (p[0] == "pods" || p[0] == "services") {
		forward(w, r, n, p[0], p[1], strings.Join(p[3:], "/"))
		return
	}
	if reviewKinds[g] != nil {
		reviews(w, r, g, n, p[0])
		return
	}
	if g == metricsGroup && v == "v1beta1" {
		metricsAPI(w, r, n, p)
		return
	}
	rs := findRes(g, v, p[0])
	if rs == nil || n != "" && !rs.Namespaced || len(p) > 3 {
		fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
		return
	}
	nm, sub := "", ""
	if len(p) > 1 {
		nm = p[1]
	}
	if len(p) > 2 {
		sub = p[2]
	}
	q := r.URL.Query()
	dry := q.Get("dryRun") != ""
	u := who(r)
	a := access{verb: verbOf(r, nm, sub), group: g, resource: rs.Plural, ns: n, name: nm}
	if sub != "" {
		a.resource += "/" + sub
	}
	if rs.is("namespaces") {
		a.ns = nm // rights in a namespace are also rights to it
	}
	if one, ok := strings.CutPrefix(q.Get("fieldSelector"), "metadata.name="); ok && nm == "" && !strings.ContainsAny(one, ",=!") {
		a.name = one
	}
	if err := authorize(u, a); err != nil {
		fail(w, err)
		return
	}
	// what the switches below don't expect: a subresource is not a way to its object
	if nm == "" && (r.Method == "PUT" || r.Method == "PATCH") || nm != "" && sub == "" && r.Method == "POST" ||
		(sub == "status" || sub == "finalize") && (r.Method == "POST" || r.Method == "DELETE") || sub != "" && r.Method == "DELETE" ||
		sub == "log" && r.Method != "GET" || (sub == "token" || sub == "eviction") && r.Method != "POST" {
		fail(w, &apiErr{405, "MethodNotAllowed", "the server does not allow this method on the requested resource"})
		return
	}
	ok := func(code int, o M, err error) {
		if err != nil {
			fail(w, err)
			return
		}
		out(w, r, code, rs, o)
	}
	if nm != "" && r.Method != "DELETE" && sub != "" {
		switch sub {
		case "log":
			podLogs(w, r, n, nm)
			return
		case "attach":
			fail(w, bad("attach is not supported; use logs or exec"))
			return
		case "exec":
			podExec(w, r, n, nm)
			return
		case "scale":
			scale(w, r, rs, n, nm)
			return
		case "token":
			if !rs.is("serviceaccounts") {
				fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
				return
			}
			tokenRequest(w, r, n, nm)
			return
		case "eviction":
			if !rs.is("pods") {
				fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
				return
			}
			err := budgeted(st.get(rs, n, nm))
			if err == nil {
				_, err = remove(rs, n, nm, 30, true)
			}
			if err != nil {
				fail(w, err)
				return
			}
			send(w, 201, M{"kind": "Status", "apiVersion": "v1", "status": "Success"})
			return
		case "status", "finalize":
		default:
			fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
			return
		}
	}
	switch r.Method {
	case "GET":
		if nm == "" {
			if q.Get("watch") == "true" || q.Get("watch") == "1" {
				watch(w, r, rs, n)
			} else {
				list(w, r, rs, n)
			}
			return
		}
		o := st.get(rs, n, nm)
		if o == nil {
			fail(w, notFound(rs, nm))
			return
		}
		out(w, r, 200, rs, o)
	case "POST":
		b, err := body(r)
		o, isObj := b.(M)
		if err != nil || !isObj {
			fail(w, bad("no object in the body (%v)", err))
			return
		}
		if !rs.Namespaced {
			delete(obj(o, "metadata"), "namespace")
		} else if n != "" {
			def(o, n, "metadata", "namespace")
			if ns(o) != n {
				fail(w, bad("the namespace of the provided object does not match the namespace sent on the request"))
				return
			}
		}
		if rs.Namespaced && n == "" && ns(o) == "" {
			fail(w, bad("a namespace is needed"))
			return
		}
		if g := str(o, "metadata", "generateName"); g != "" && name(o) == "" {
			set(o, g+rnd(5), "metadata", "name")
		}
		if name(o) == "" {
			fail(w, &apiErr{422, "Invalid", "name or generateName is required"})
			return
		}
		if err = grant(u, rs, o); err == nil {
			o, err = create(rs, o, dry)
		}
		ok(201, o, err)
	case "PUT":
		b, err := body(r)
		in, isObj := b.(M)
		if err != nil || !isObj {
			fail(w, bad("no object in the body (%v)", err))
			return
		}
		if rv := str(in, "metadata", "resourceVersion"); rv != "" {
			if live := st.get(rs, n, nm); live != nil && str(live, "metadata", "resourceVersion") != rv {
				fail(w, conflict(rs, nm))
				return
			}
		}
		if dry {
			in = cp(in)
			set(in, nm, "metadata", "name")
			if rs.Namespaced {
				set(in, n, "metadata", "namespace")
			}
			ok(200, in, grant(u, rs, in))
			return
		}
		o, err := st.update(rs, n, nm, func(o M) (M, error) { return changed(u, rs, o, merge(rs, o, in, sub)) })
		ok(200, o, err)
	case "PATCH":
		b, err := body(r)
		if err != nil {
			fail(w, err)
			return
		}
		ct := r.Header.Get("Content-Type")
		apply := strings.Contains(ct, "apply-patch")
		if apply && st.get(rs, n, nm) == nil {
			o, isObj := b.(M)
			if !isObj || sub != "" {
				fail(w, notFound(rs, nm))
				return
			}
			set(o, nm, "metadata", "name")
			delete(obj(o, "metadata"), "namespace")
			if rs.Namespaced {
				set(o, n, "metadata", "namespace")
			}
			a.verb = "create"
			if err = authorize(u, a); err == nil {
				err = grant(u, rs, o)
			}
			if err == nil {
				o, err = create(rs, o, dry)
			}
			ok(201, o, err)
			return
		}
		f := func(o M) (M, error) {
			var x any
			var err error
			before := cp(o)
			switch {
			case strings.Contains(ct, "json-patch"):
				ops, _ := b.(A)
				x, err = jsonPatch(o, ops)
			case strings.Contains(ct, "strategic") || apply:
				x = strategic(o, b, "")
			default:
				x = mergePatch(o, b)
			}
			if err != nil {
				return nil, err
			}
			after, isObj := x.(M)
			if !isObj {
				return nil, bad("the patch doesn't leave an object")
			}
			return changed(u, rs, before, merge(rs, before, after, sub))
		}
		if dry {
			live := st.get(rs, n, nm)
			if live == nil {
				fail(w, notFound(rs, nm))
				return
			}
			st.RLock()
			o, err := f(cp(live))
			st.RUnlock()
			ok(200, o, err)
			return
		}
		o, err := st.update(rs, n, nm, f)
		ok(200, o, err)
	case "DELETE":
		grace, background := 30, true
		if b, err := body(r); err == nil {
			if v, ok := num(b, "gracePeriodSeconds"); ok {
				grace = v
			}
			background = str(b, "propagationPolicy") != "Orphan" && !boolean(b, "orphanDependents")
		}
		if v, err := strconv.Atoi(q.Get("gracePeriodSeconds")); err == nil {
			grace = v
		}
		if nm != "" {
			o, err := remove(rs, n, nm, grace, background)
			ok(200, o, err)
			return
		}
		items, _ := selected(r, rs, n)
		for _, o := range items {
			remove(rs, ns(o), name(o), grace, background)
		}
		send(w, 200, M{"kind": "Status", "apiVersion": "v1", "metadata": M{}, "status": "Success"})
	default:
		fail(w, &apiErr{405, "MethodNotAllowed", "the server does not allow this method on the requested resource"})
	}
}

// verbOf is what a request does, in the words of the roles.
func verbOf(r *http.Request, nm, sub string) string {
	q := r.URL.Query()
	switch {
	case sub == "exec" || sub == "attach":
		return "create" // a WebSocket starts with a GET, but this isn't one that only reads
	case r.Method == "GET" && nm != "":
		return "get"
	case r.Method == "GET" && (q.Get("watch") == "true" || q.Get("watch") == "1"):
		return "watch"
	case r.Method == "GET":
		return "list"
	case r.Method == "DELETE" && nm == "":
		return "deletecollection"
	}
	return map[string]string{"POST": "create", "PUT": "update", "PATCH": "patch", "DELETE": "delete"}[r.Method]
}

func grant(u *user, rs *Res, o M) error {
	st.RLock()
	defer st.RUnlock()
	return mayGrant(u, rs, o)
}

// changed checks a role or binding as it will be, with the store's lock held.
func changed(u *user, rs *Res, old, o M) (M, error) {
	c := M{"metadata": M{"name": name(old), "namespace": ns(old)}, "rules": o["rules"], "aggregationRule": o["aggregationRule"], "roleRef": o["roleRef"]}
	if err := valid(rs, old, o); err != nil {
		return nil, err
	}
	return o, mayGrant(u, rs, c)
}

var keys = regexp.MustCompile(`^[-._a-zA-Z0-9]+$`)

// valid checks config maps and secrets: the names of their keys, and that one that is immutable stays the same.
func valid(rs *Res, old, o M) error {
	if !rs.is("configmaps") && !rs.is("secrets") {
		return nil
	}
	no := func(f string, a ...any) error {
		return &apiErr{422, "Invalid", fmt.Sprintf("%s %q is invalid: ", rs.Kind, name(o)) + fmt.Sprintf(f, a...)}
	}
	for _, f := range []string{"data", "binaryData", "stringData"} {
		for k := range obj(o, f) {
			if !keys.MatchString(k) || len(k) > 253 || k == "." || strings.HasPrefix(k, "..") {
				return no("%s[%s]: Invalid value: %q: a valid config key must consist of alphanumeric characters, '-', '_' or '.'", f, k, k)
			}
		}
	}
	if boolean(old, "immutable") {
		for _, f := range []string{"immutable", "data", "binaryData"} {
			if hash(old[f]) != hash(o[f]) {
				return no("%s: Forbidden: field is immutable when `immutable` is set", f)
			}
		}
	}
	return nil
}

// merge keeps what the request may not change: the status, or all but the status.
func merge(rs *Res, old, in M, sub string) M {
	in["apiVersion"], in["kind"] = old["apiVersion"], old["kind"] // clients leave these out
	hasStatus := strings.Contains(rs.Subs, "status")
	if sub == "status" {
		o := cp(old)
		o["status"] = in["status"]
		if a := obj(in, "metadata", "annotations"); a != nil {
			set(o, a, "metadata", "annotations")
		}
		return o
	}
	if hasStatus {
		if old["status"] != nil {
			in["status"] = old["status"]
		} else {
			delete(in, "status")
		}
	}
	defaults(rs, in)
	if rs.is("services") {
		if str(in, "spec", "clusterIP") == "" && str(old, "spec", "clusterIP") != "" {
			set(in, str(old, "spec", "clusterIP"), "spec", "clusterIP")
		}
		allot(in, st.listLocked(rs, "")) // the store is locked here
	}
	return in
}

func create(rs *Res, o M, dry bool) (M, error) {
	o["apiVersion"], o["kind"] = rs.apiVersion(), rs.Kind
	if rs.Namespaced && st.get(res("namespaces"), "", ns(o)) == nil {
		return nil, &apiErr{404, "NotFound", fmt.Sprintf("namespaces %q not found", ns(o))}
	}
	if nm := name(o); strings.ContainsAny(nm, "/%\x00") || nm == "." || nm == ".." {
		return nil, &apiErr{422, "Invalid", fmt.Sprintf("metadata.name: Invalid value: %q", nm)}
	}
	delete(obj(o, "metadata"), "resourceVersion")
	delete(obj(o, "metadata"), "managedFields")
	if strings.Contains(rs.Subs, "status") && rs.crd == nil && !rs.is("nodes") {
		delete(o, "status")
	}
	if err := valid(rs, nil, o); err != nil {
		return nil, err
	}
	defaults(rs, o)
	if rs.is("jobs") {
		identify(o)
	}
	if rs.is("services") {
		allot(o, st.list(rs, ""))
	}
	if dry {
		set(o, stamp(), "metadata", "creationTimestamp")
		return o, nil
	}
	c, err := st.create(rs, o)
	if err == nil && rs.is("customresourcedefinitions") {
		syncCRDs()
		established(c)
	}
	return c, err
}

func remove(rs *Res, n, nm string, grace int, background bool) (M, error) {
	o := st.get(rs, n, nm)
	if o == nil {
		return nil, notFound(rs, nm)
	}
	if !background { // the dependents stay
		eachDependent(uid(o), func(r *Res, d M) {
			st.update(r, ns(d), name(d), func(d M) (M, error) {
				delete(obj(d, "metadata"), "ownerReferences")
				return d, nil
			})
		})
	}
	if rs.is("pods") {
		if g, ok := num(o, "spec", "terminationGracePeriodSeconds"); ok && grace > g {
			grace = g
		}
	}
	d, err := st.delete(rs, n, nm, grace)
	if rs.is("customresourcedefinitions") {
		syncCRDs()
	}
	return d, err
}

func scale(w http.ResponseWriter, r *http.Request, rs *Res, n, nm string) {
	o := st.get(rs, n, nm)
	if r.Method != "GET" {
		b, err := body(r)
		want, ok := num(b, "spec", "replicas")
		if err != nil || !ok {
			fail(w, bad("spec.replicas is needed"))
			return
		}
		if o, err = st.update(rs, n, nm, func(o M) (M, error) { set(o, want, "spec", "replicas"); return o, nil }); err != nil {
			fail(w, err)
			return
		}
	}
	if o == nil {
		fail(w, notFound(rs, nm))
		return
	}
	send(w, 200, M{"kind": "Scale", "apiVersion": "autoscaling/v1", "metadata": M{"name": nm, "namespace": n, "uid": uid(o), "resourceVersion": str(o, "metadata", "resourceVersion"), "creationTimestamp": str(o, "metadata", "creationTimestamp")},
		"spec": M{"replicas": get(o, "spec", "replicas")}, "status": M{"replicas": numOr(o, 0, "status", "replicas"), "selector": selectorString(obj(o, "spec", "selector", "matchLabels"))}})
}

// Selectors

func matchLabels(sel string, labels M) bool {
	if sel == "" {
		return true
	}
	var terms []string
	depth, from := 0, 0
	for i, c := range sel + "," {
		switch c {
		case '(':
			depth++
		case ')':
			depth--
		case ',':
			if depth == 0 {
				terms = append(terms, strings.TrimSpace((sel + ",")[from:i]))
				from = i + 1
			}
		}
	}
	for _, t := range terms {
		has := func(k string) (string, bool) { v, ok := labels[strings.TrimSpace(k)].(string); return v, ok }
		in := func(k, l string) bool {
			v, ok := has(k)
			for _, x := range strings.Split(strings.Trim(strings.TrimSpace(l), "()"), ",") {
				if ok && strings.TrimSpace(x) == v {
					return true
				}
			}
			return false
		}
		var yes bool
		if k, l, ok := strings.Cut(t, " notin "); ok {
			yes = !in(k, l)
		} else if k, l, ok := strings.Cut(t, " in "); ok {
			yes = in(k, l)
		} else if k, v, ok := strings.Cut(t, "!="); ok {
			x, _ := has(k)
			yes = x != strings.TrimSpace(v)
		} else if k, v, ok := strings.Cut(strings.Replace(t, "==", "=", 1), "="); ok {
			x, h := has(k)
			yes = h && x == strings.TrimSpace(v)
		} else if k, ok := strings.CutPrefix(t, "!"); ok {
			_, h := has(k)
			yes = !h
		} else {
			_, yes = has(t)
		}
		if !yes {
			return false
		}
	}
	return true
}
func matchFields(sel string, o M) bool {
	if sel == "" {
		return true
	}
	for _, t := range strings.Split(sel, ",") {
		not := strings.Contains(t, "!=")
		k, v, _ := strings.Cut(strings.NewReplacer("!=", "=", "==", "=").Replace(t), "=")
		x := get(o, strings.Split(k, ".")...)
		s := ""
		if x != nil {
			s = fmt.Sprint(x)
		} else if v == "false" { // such as spec.unschedulable, which is left out unless it is true
			s = v
		}
		if (s == v) == not {
			return false
		}
	}
	return true
}
func selectorString(m M) string {
	var s []string
	for k, v := range m {
		s = append(s, fmt.Sprintf("%s=%v", k, v))
	}
	sort.Strings(s)
	return strings.Join(s, ",")
}
func matches(r *http.Request, o M) bool {
	q := r.URL.Query()
	return matchLabels(q.Get("labelSelector"), obj(o, "metadata", "labels")) && matchFields(q.Get("fieldSelector"), o)
}
func selected(r *http.Request, rs *Res, n string) ([]M, int) {
	st.RLock()
	defer st.RUnlock()
	var out []M
	for _, o := range st.listLocked(rs, n) {
		if matches(r, o) {
			out = append(out, o)
		}
	}
	return out, st.rv
}

// Output, as objects or as the table that kubectl get prints

func out(w http.ResponseWriter, r *http.Request, code int, rs *Res, o M) {
	if strings.Contains(r.Header.Get("Accept"), "as=Table") {
		send(w, code, table(r, rs, []M{o}, 0, true))
		return
	}
	send(w, code, versioned(rs, o))
}

// versioned gives an object of a custom resource the version that was asked for.
func versioned(rs *Res, o M) M {
	if rs.crd == nil || str(o, "apiVersion") == rs.apiVersion() {
		return o
	}
	c := make(M, len(o))
	for k, v := range o {
		c[k] = v
	}
	c["apiVersion"] = rs.apiVersion()
	return c
}
func list(w http.ResponseWriter, r *http.Request, rs *Res, n string) {
	items, rv := selected(r, rs, n)
	meta := M{"resourceVersion": strconv.Itoa(rv)}
	// pages: the objects are in order of their names, so a page goes on after the last name
	q := r.URL.Query()
	if after, err := base64.RawURLEncoding.DecodeString(q.Get("continue")); err == nil && len(after) > 0 {
		was, last, _ := strings.Cut(string(after), "|") // all pages are of the first one's version
		rv, _ = strconv.Atoi(was)
		meta["resourceVersion"] = was
		at := sort.Search(len(items), func(i int) bool { return key(ns(items[i]), name(items[i])) > last })
		items = items[at:]
	}
	if l, _ := strconv.Atoi(q.Get("limit")); l > 0 && len(items) > l {
		meta["remainingItemCount"] = len(items) - l
		items = items[:l]
		meta["continue"] = base64.RawURLEncoding.EncodeToString([]byte(strconv.Itoa(rv) + "|" + key(ns(items[l-1]), name(items[l-1]))))
	}
	if strings.Contains(r.Header.Get("Accept"), "as=Table") {
		t := table(r, rs, items, rv, true)
		t["metadata"] = meta
		send(w, 200, t)
		return
	}
	is := make(A, len(items))
	for i, o := range items {
		is[i] = versioned(rs, o)
	}
	send(w, 200, M{"kind": rs.Kind + "List", "apiVersion": rs.apiVersion(), "metadata": meta, "items": is})
}

func watch(w http.ResponseWriter, r *http.Request, rs *Res, n string) {
	q := r.URL.Query()
	from, _ := strconv.Atoi(q.Get("resourceVersion"))
	initial := from == 0 || q.Get("sendInitialEvents") == "true"
	c := make(chan event, 400)
	st.Lock()
	var first []event
	if initial {
		for _, o := range st.listLocked(rs, n) {
			first = append(first, event{"ADDED", rs, o, nil, st.rv})
		}
	} else {
		if len(st.log) > 0 && st.log[0].rv > from+1 && len(st.log) >= 300 {
			st.Unlock()
			fail(w, &apiErr{410, "Expired", "too old resource version"})
			return
		}
		for _, e := range st.log {
			if e.rv > from {
				first = append(first, e)
			}
		}
	}
	rv := st.rv
	st.subs[c] = true
	st.Unlock()
	defer func() {
		st.Lock()
		if st.subs[c] {
			delete(st.subs, c)
		}
		st.Unlock()
	}()
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(200)
	fl := w.(http.Flusher)
	bw := bufio.NewWriter(w)
	enc := json.NewEncoder(bw)
	asTable := strings.Contains(r.Header.Get("Accept"), "as=Table")
	header := true
	put := func(e event) {
		if e.res.key() != rs.key() || n != "" && ns(e.obj) != n {
			return
		}
		now, was := matches(r, e.obj), e.old != nil && matches(r, e.old)
		typ := e.typ
		switch {
		case typ == "MODIFIED" && now && !was:
			typ = "ADDED"
		case typ == "MODIFIED" && !now && was:
			typ = "DELETED"
		case !now:
			return
		}
		var o any = versioned(rs, e.obj)
		if asTable {
			o = table(r, rs, []M{e.obj}, e.rv, header)
			header = false
		}
		enc.Encode(M{"type": typ, "object": o})
	}
	for _, e := range first {
		put(e)
	}
	if q.Get("sendInitialEvents") == "true" {
		enc.Encode(M{"type": "BOOKMARK", "object": M{"kind": rs.Kind, "apiVersion": rs.apiVersion(), "metadata": M{"resourceVersion": strconv.Itoa(rv), "annotations": M{"k8s.io/initial-events-end": "true"}}}})
	}
	bw.Flush()
	fl.Flush()
	var end <-chan time.Time
	if t, err := strconv.Atoi(q.Get("timeoutSeconds")); err == nil {
		end = time.After(time.Duration(t) * time.Second)
	}
	for {
		select {
		case e, ok := <-c:
			if !ok {
				return
			}
			put(e)
			bw.Flush()
			fl.Flush()
		case <-end:
			return
		case <-r.Context().Done():
			return
		}
	}
}

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }
