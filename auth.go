package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"math/big"
	"net/http"
	"strings"
	"time"
)

// Who asks: the administrator, whose token is in the kubeconfig, a service account, or nobody.

type user struct {
	name, uid string
	groups    []string
}

const (
	issuer     = "https://kubernetes.default.svc.cluster.local"
	saPrefix   = "system:serviceaccount:"
	masters    = "system:masters"
	rbacGroup  = "rbac.authorization.k8s.io"
	aggregates = "rbac.authorization.k8s.io/aggregate-to-"
)

var (
	adminToken = "mini-" + rnd(48)
	signer, _  = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	errToken   = &apiErr{401, "Unauthorized", "Unauthorized"}
)

type userKey struct{}

func who(r *http.Request) *user { return r.Context().Value(userKey{}).(*user) }

func (u *user) has(group string) bool {
	for _, g := range u.groups {
		if g == group {
			return true
		}
	}
	return false
}

func authenticate(r *http.Request) (*http.Request, error) {
	u := &user{name: "system:anonymous", groups: []string{"system:unauthenticated"}}
	if h := r.Header.Get("Authorization"); h != "" {
		scheme, token, _ := strings.Cut(h, " ")
		if u = tokenUser(strings.TrimSpace(token)); u == nil || !strings.EqualFold(scheme, "bearer") {
			return nil, errToken
		}
	}
	u, err := impersonate(r, u)
	if err != nil {
		return nil, err
	}
	return r.WithContext(context.WithValue(r.Context(), userKey{}, u)), nil
}

func tokenUser(token string) *user {
	if subtle.ConstantTimeCompare([]byte(token), []byte(adminToken)) == 1 {
		return &user{name: "admin", groups: []string{masters, "system:authenticated"}}
	}
	p := strings.Split(token, ".")
	if len(p) != 3 {
		return nil
	}
	sig, err := base64.RawURLEncoding.DecodeString(p[2])
	h := sha256.Sum256([]byte(p[0] + "." + p[1]))
	if err != nil || len(sig) != 64 || !ecdsa.Verify(&signer.PublicKey, h[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		return nil
	}
	var c any
	b, _ := base64.RawURLEncoding.DecodeString(p[1])
	json.Unmarshal(b, &c)
	exp, ok := num(c, "exp")
	forUs := false
	for _, a := range arr(c, "aud") {
		forUs = forUs || a == issuer
	}
	if !ok || time.Now().Unix() >= int64(exp) || !forUs {
		return nil
	}
	k := obj(c, "kubernetes.io")
	n, sa := str(k, "namespace"), str(k, "serviceaccount", "name")
	if id := str(k, "serviceaccount", "uid"); id == "" || id != uid(st.get(res("serviceaccounts"), n, sa)) {
		return nil
	}
	if pod := obj(k, "pod"); pod != nil && uid(st.get(res("pods"), n, str(pod, "name"))) != str(pod, "uid") {
		return nil // the token ends with the pod
	}
	return &user{saPrefix + n + ":" + sa, str(k, "serviceaccount", "uid"), saGroups(n)}
}
func saGroups(n string) []string {
	return []string{"system:serviceaccounts", "system:serviceaccounts:" + n, "system:authenticated"}
}

// saToken signs a token (a JWT) for a service account, and for as long as the pod exists if there is one.
func saToken(sa, pod M, audiences A, life time.Duration) (string, time.Time) {
	if len(audiences) == 0 {
		audiences = A{issuer}
	}
	now := time.Now()
	exp := now.Add(life)
	k := M{"namespace": ns(sa), "serviceaccount": M{"name": name(sa), "uid": uid(sa)}}
	if pod != nil {
		k["pod"] = M{"name": name(pod), "uid": uid(pod)}
	}
	part := func(v any) string { b, _ := json.Marshal(v); return base64.RawURLEncoding.EncodeToString(b) }
	t := part(M{"alg": "ES256", "typ": "JWT"}) + "." + part(M{"iss": issuer, "aud": audiences, "sub": saPrefix + ns(sa) + ":" + name(sa),
		"iat": now.Unix(), "nbf": now.Unix(), "exp": exp.Unix(), "jti": newUID(), "kubernetes.io": k})
	h := sha256.Sum256([]byte(t))
	r, s, err := ecdsa.Sign(rand.Reader, signer, h[:])
	if err != nil {
		return "", exp
	}
	sig := make([]byte, 64)
	r.FillBytes(sig[:32])
	s.FillBytes(sig[32:])
	return t + "." + base64.RawURLEncoding.EncodeToString(sig), exp
}

// podToken is the token that a pod finds in its files. Nothing renews it there, so it is a long one, as in Kubernetes.
func podToken(p M, audiences A) string {
	n := str(p, "spec", "serviceAccountName")
	sa := st.get(res("serviceaccounts"), ns(p), n)
	if sa == nil {
		return ""
	}
	t, _ := saToken(sa, p, audiences, 365*24*time.Hour)
	return t
}

func tokenRequest(w http.ResponseWriter, r *http.Request, n, nm string) {
	sa := st.get(res("serviceaccounts"), n, nm)
	if sa == nil {
		fail(w, notFound(res("serviceaccounts"), nm))
		return
	}
	b, err := body(r)
	if err != nil {
		fail(w, err)
		return
	}
	secs := numOr(b, 3600, "spec", "expirationSeconds")
	if secs < 600 || secs > 365*24*3600 {
		fail(w, &apiErr{422, "Invalid", "spec.expirationSeconds: must be from 10 minutes to a year"})
		return
	}
	var pod M
	if ref := obj(b, "spec", "boundObjectRef"); ref != nil {
		if pod = st.get(res("pods"), n, str(ref, "name")); str(ref, "kind") != "Pod" || pod == nil || str(pod, "spec", "serviceAccountName") != nm {
			fail(w, &apiErr{422, "Invalid", "spec.boundObjectRef: must be a pod of the service account"})
			return
		}
	}
	t, exp := saToken(sa, pod, arr(b, "spec", "audiences"), time.Duration(secs)*time.Second)
	send(w, 201, M{"kind": "TokenRequest", "apiVersion": "authentication.k8s.io/v1", "metadata": M{"name": nm, "namespace": n}, "spec": get(b, "spec"),
		"status": M{"token": t, "expirationTimestamp": exp.UTC().Format(time.RFC3339)}})
}

// impersonate is kubectl's --as and --as-group.
func impersonate(r *http.Request, u *user) (*user, error) {
	for h := range r.Header {
		if h == "Impersonate-Uid" || strings.HasPrefix(h, "Impersonate-Extra-") {
			return nil, bad("%s is not supported", h)
		}
	}
	as, groups := r.Header.Get("Impersonate-User"), r.Header.Values("Impersonate-Group")
	if as == "" {
		if len(groups) > 0 {
			return nil, bad("requested groups without impersonating a user")
		}
		return u, nil
	}
	a := access{verb: "impersonate", resource: "users", name: as}
	n, sa, isSA := strings.Cut(strings.TrimPrefix(as, saPrefix), ":")
	if isSA = isSA && strings.HasPrefix(as, saPrefix); isSA {
		a = access{verb: "impersonate", resource: "serviceaccounts", ns: n, name: sa}
	}
	if err := authorize(u, a); err != nil {
		return nil, err
	}
	for _, g := range groups {
		if err := authorize(u, access{verb: "impersonate", resource: "groups", name: g}); err != nil {
			return nil, err
		}
	}
	if isSA && len(groups) == 0 {
		groups = saGroups(n)
	}
	o := &user{name: as, groups: append([]string(nil), groups...)}
	if as != "system:anonymous" && !o.has("system:authenticated") {
		o.groups = append(o.groups, "system:authenticated")
	}
	return o, nil
}

// What they may do: Kubernetes' roles and bindings. Nothing is allowed unless a rule allows it.

type access struct {
	verb, group, resource, ns, name string // resource with its subresource: pods/log
	path                            string // instead, for what isn't a resource
}

func holds(l A, want string) bool {
	for _, x := range l {
		if x == "*" || x == want {
			return true
		}
	}
	return false
}
func (a access) allowedBy(rule any) bool {
	if !holds(arr(rule, "verbs"), a.verb) {
		return false
	}
	if a.path != "" {
		for _, x := range arr(rule, "nonResourceURLs") {
			s, _ := x.(string)
			if s == a.path || strings.HasSuffix(s, "*") && strings.HasPrefix(a.path, strings.TrimSuffix(s, "*")) {
				return true
			}
		}
		return false
	}
	_, sub, isSub := strings.Cut(a.resource, "/")
	if !holds(arr(rule, "apiGroups"), a.group) || !holds(arr(rule, "resources"), a.resource) && !(isSub && holds(arr(rule, "resources"), "*/"+sub)) {
		return false
	}
	names := arr(rule, "resourceNames")
	if len(names) == 0 {
		return true
	}
	for _, x := range names {
		if x == a.name && a.name != "" {
			return true
		}
	}
	return false
}
func anyAllows(rules A, a access) bool {
	for _, r := range rules {
		if a.allowedBy(r) {
			return true
		}
	}
	return false
}

// These need the store's lock to be held, because changes to roles are checked as they are made.

func rulesOfRole(kind, n, nm string) (A, bool) {
	if kind == "Role" {
		o := st.objs[res("roles").key()][key(n, nm)]
		return arr(o, "rules"), o != nil
	}
	o := st.objs[res("clusterroles").key()][key("", nm)]
	rules := append(A(nil), arr(o, "rules")...)
	for _, s := range arr(o, "aggregationRule", "clusterRoleSelectors") {
		for _, c := range st.objs[res("clusterroles").key()] {
			if name(c) != nm && selects(s, obj(c, "metadata", "labels")) {
				rules = append(rules, arr(c, "rules")...)
			}
		}
	}
	return rules, o != nil
}
func selects(sel any, labels M) bool {
	want := obj(sel, "matchLabels")
	for k, v := range want {
		if labels[k] != v {
			return false
		}
	}
	return len(want) > 0 && len(arr(sel, "matchExpressions")) == 0
}
func (u *user) subject(b M) bool {
	for _, s := range arr(b, "subjects") {
		switch nm := str(s, "name"); str(s, "kind") {
		case "User":
			if nm == u.name {
				return true
			}
		case "Group":
			if u.has(nm) {
				return true
			}
		case "ServiceAccount":
			n := str(s, "namespace")
			if n == "" {
				n = ns(b)
			}
			if u.name == saPrefix+n+":"+nm {
				return true
			}
		}
	}
	return false
}
func (u *user) rules(n string) A {
	if u.has(masters) {
		return A{M{"verbs": A{"*"}, "apiGroups": A{"*"}, "resources": A{"*"}}, M{"verbs": A{"*"}, "nonResourceURLs": A{"*"}}}
	}
	var out A
	for _, b := range st.objs[res("clusterrolebindings").key()] {
		if u.subject(b) {
			r, _ := rulesOfRole("ClusterRole", "", str(b, "roleRef", "name"))
			out = append(out, r...)
		}
	}
	if n != "" {
		for _, b := range st.objs[res("rolebindings").key()] {
			if ns(b) == n && u.subject(b) {
				r, _ := rulesOfRole(str(b, "roleRef", "kind"), n, str(b, "roleRef", "name"))
				out = append(out, r...)
			}
		}
	}
	return out
}

func allowed(u *user, a access) bool {
	st.RLock()
	defer st.RUnlock()
	return anyAllows(u.rules(a.ns), a)
}
func forbidden(u *user, a access) error {
	if a.path != "" {
		return &apiErr{403, "Forbidden", fmt.Sprintf("forbidden: User %q cannot %s path %q", u.name, a.verb, a.path)}
	}
	full, nm, where := a.resource, "", "at the cluster scope"
	if a.group != "" {
		p, sub, isSub := strings.Cut(a.resource, "/")
		if full = p + "." + a.group; isSub {
			full += "/" + sub
		}
	}
	if a.name != "" {
		nm = fmt.Sprintf(" %q", a.name)
	}
	if a.ns != "" {
		where = fmt.Sprintf("in the namespace %q", a.ns)
	}
	return &apiErr{403, "Forbidden", fmt.Sprintf("%s%s is forbidden: User %q cannot %s resource %q in API group %q %s", full, nm, u.name, a.verb, a.resource, a.group, where)}
}
func authorize(u *user, a access) error {
	if allowed(u, a) {
		return nil
	}
	return forbidden(u, a)
}

// mayGrant refuses a role, or a binding to one, that has more rights than who makes it, so that nobody can
// give themselves more. It needs the store's lock, too.
func mayGrant(u *user, rs *Res, o M) error {
	n := ns(o)
	var rules A
	a := access{group: rbacGroup, resource: rs.Plural, ns: n, name: name(o)}
	switch {
	case rs.is("roles") || rs.is("clusterroles"):
		a.verb = "escalate"
		rules = append(rules, arr(o, "rules")...)
		if o["aggregationRule"] != nil { // it can come to hold anything
			rules = append(rules, M{"verbs": A{"*"}, "apiGroups": A{"*"}, "resources": A{"*"}}, M{"verbs": A{"*"}, "nonResourceURLs": A{"*"}})
		}
	case rs.is("rolebindings") || rs.is("clusterrolebindings"):
		kind, nm := str(o, "roleRef", "kind"), str(o, "roleRef", "name")
		if kind != "ClusterRole" && (kind != "Role" || rs.is("clusterrolebindings")) || nm == "" {
			return &apiErr{422, "Invalid", "roleRef: must name a ClusterRole, or for a RoleBinding also a Role"}
		}
		a.verb, a.resource, a.name = "bind", strings.ToLower(kind)+"s", nm
		var found bool
		if rules, found = rulesOfRole(kind, n, nm); !found && !anyAllows(u.rules(n), a) {
			return notFound(res(a.resource), nm)
		}
	default:
		return nil
	}
	mine := u.rules(n)
	if anyAllows(mine, a) {
		return nil
	}
	for _, r := range rules {
		for _, x := range spread(r) {
			if x.ns = n; !anyAllows(mine, x) {
				return &apiErr{403, "Forbidden", fmt.Sprintf("%s %q is forbidden: user %q is attempting to grant RBAC permissions not currently held: %s %s%s",
					rs.full(), name(o), u.name, x.verb, x.resource, x.path)}
			}
		}
	}
	return nil
}

// spread makes of a rule all that it allows, one by one.
func spread(rule any) (out []access) {
	names := arr(rule, "resourceNames")
	if len(names) == 0 {
		names = A{""}
	}
	for _, v := range arr(rule, "verbs") {
		for _, p := range arr(rule, "nonResourceURLs") {
			out = append(out, access{verb: fmt.Sprint(v), path: fmt.Sprint(p)})
		}
		for _, g := range arr(rule, "apiGroups") {
			for _, r := range arr(rule, "resources") {
				for _, n := range names {
					out = append(out, access{verb: fmt.Sprint(v), group: fmt.Sprint(g), resource: fmt.Sprint(r), name: fmt.Sprint(n)})
				}
			}
		}
	}
	return
}

// reviews answers questions about access, such as those of kubectl auth can-i and whoami.
func reviews(w http.ResponseWriter, r *http.Request, g, n, kind string) {
	u := who(r)
	if err := authorize(u, access{verb: "create", group: g, resource: kind, ns: n}); err != nil || r.Method != "POST" {
		if err == nil {
			err = &apiErr{405, "MethodNotAllowed", "reviews are only created"}
		}
		fail(w, err)
		return
	}
	b, err := body(r)
	o, isObj := b.(M)
	if err != nil || !isObj {
		fail(w, bad("no object in the body (%v)", err))
		return
	}
	info := func(u *user) M {
		gs := A{}
		for _, g := range u.groups {
			gs = append(gs, g)
		}
		return M{"username": u.name, "uid": u.uid, "groups": gs}
	}
	switch g + "/" + kind {
	case "authorization.k8s.io/subjectaccessreviews", "authorization.k8s.io/localsubjectaccessreviews":
		u = &user{name: str(o, "spec", "user")}
		for _, g := range arr(o, "spec", "groups") {
			u.groups = append(u.groups, fmt.Sprint(g))
		}
		if n != "" && str(o, "spec", "resourceAttributes", "namespace") != n {
			fail(w, bad("spec.resourceAttributes.namespace: must be the namespace of the request"))
			return
		}
		fallthrough
	case "authorization.k8s.io/selfsubjectaccessreviews":
		x := obj(o, "spec", "resourceAttributes")
		a := access{verb: str(x, "verb"), group: str(x, "group"), resource: str(x, "resource"), ns: str(x, "namespace"), name: str(x, "name")}
		if s := str(x, "subresource"); s != "" {
			a.resource += "/" + s
		}
		if x == nil {
			a = access{verb: str(o, "spec", "nonResourceAttributes", "verb"), path: str(o, "spec", "nonResourceAttributes", "path")}
			if a.path == "" {
				fail(w, bad("spec: resourceAttributes or nonResourceAttributes is needed"))
				return
			}
		}
		o["status"] = M{"allowed": allowed(u, a)}
	case "authorization.k8s.io/selfsubjectrulesreviews":
		st.RLock()
		rs, urls := A{}, A{}
		for _, x := range u.rules(str(o, "spec", "namespace")) {
			if arr(x, "nonResourceURLs") != nil {
				urls = append(urls, x)
			} else {
				rs = append(rs, x)
			}
		}
		st.RUnlock()
		o["status"] = M{"incomplete": false, "resourceRules": rs, "nonResourceRules": urls}
	case "authentication.k8s.io/selfsubjectreviews":
		o["status"] = M{"userInfo": info(u)}
	case "authentication.k8s.io/tokenreviews":
		o["status"] = M{"authenticated": false}
		if t := tokenUser(str(o, "spec", "token")); t != nil {
			o["status"] = M{"authenticated": true, "user": info(t), "audiences": A{issuer}}
		}
		delete(obj(o, "spec"), "token")
	default:
		fail(w, &apiErr{404, "NotFound", "the server could not find the requested resource"})
		return
	}
	send(w, 201, o)
}

var reviewKinds = map[string][]string{
	"authorization.k8s.io":  {"SelfSubjectAccessReview", "SelfSubjectRulesReview", "SubjectAccessReview", "LocalSubjectAccessReview"},
	"authentication.k8s.io": {"SelfSubjectReview", "TokenReview"},
}

// The roles that Kubernetes comes with.
func defaultRoles() {
	list := func(s string) A {
		out := A{}
		for _, x := range strings.Fields(s) {
			out = append(out, strings.Trim(x, "-"))
		}
		return out
	}
	rule := func(verbs, group, resources string) M {
		return M{"verbs": list(verbs), "apiGroups": A{group}, "resources": list(resources)}
	}
	role := func(nm string, labels M, aggregate string, rules ...any) {
		o := M{"metadata": M{"name": nm, "labels": labels}, "rules": append(A{}, rules...)}
		if aggregate != "" {
			o["aggregationRule"] = M{"clusterRoleSelectors": A{M{"matchLabels": M{aggregates + aggregate: "true"}}}}
		}
		create(res("clusterroles"), o, false)
	}
	bind := func(nm string, groups ...string) {
		var to A
		for _, g := range groups {
			to = append(to, M{"kind": "Group", "apiGroup": rbacGroup, "name": g})
		}
		create(res("clusterrolebindings"), M{"metadata": M{"name": nm}, "subjects": to, "roleRef": M{"kind": "ClusterRole", "apiGroup": rbacGroup, "name": nm}}, false)
	}
	const read, write = "get list watch", "create delete deletecollection patch update"
	const all = read + " " + write
	const core = "configmaps endpoints persistentvolumeclaims pods replicationcontrollers replicationcontrollers/scale serviceaccounts services"
	const apps = "daemonsets deployments deployments/scale replicasets replicasets/scale statefulsets statefulsets/scale"
	sets := func(verbs string) A {
		return A{rule(verbs, "", core), rule(verbs, "apps", apps), rule(verbs, "batch", "cronjobs jobs"), rule(verbs, "autoscaling", "horizontalpodautoscalers"),
			rule(verbs, "networking.k8s.io", "ingresses networkpolicies"), rule(verbs, "policy", "poddisruptionbudgets")}
	}
	role("cluster-admin", nil, "", M{"verbs": A{"*"}, "apiGroups": A{"*"}, "resources": A{"*"}}, M{"verbs": A{"*"}, "nonResourceURLs": A{"*"}})
	bind("cluster-admin", masters)
	role("view", M{aggregates + "edit": "true"}, "view")
	role("edit", M{aggregates + "admin": "true"}, "edit")
	role("admin", nil, "admin")
	to := func(s ...string) M {
		o := M{}
		for _, x := range s {
			o[aggregates+x] = "true"
		}
		return o
	}
	role("system:aggregate-to-view", to("view", "edit", "admin"), "", append(sets(read),
		rule(read, "", "bindings events limitranges namespaces namespaces/status persistentvolumeclaims/status pods/log pods/status replicationcontrollers/status resourcequotas resourcequotas/status services/status"),
		rule(read, "apps", "daemonsets/status deployments/status replicasets/status statefulsets/status"), rule(read, "batch", "cronjobs/status jobs/status"),
		rule(read, "discovery.k8s.io", "endpointslices"), rule(read, metricsGroup, "pods nodes"), rule(read, "events.k8s.io", "events"))...)
	role("system:aggregate-to-edit", to("edit", "admin"), "", append(sets(write), rule(all, "", "secrets"), rule("get create", "", "pods/exec pods/attach pods/portforward"),
		rule("create", "", "pods/eviction serviceaccounts/token"), rule("impersonate", "", "serviceaccounts"), rule("create patch update", "", "events"), rule(all, "coordination.k8s.io", "leases"))...)
	role("system:aggregate-to-admin", to("admin"), "", rule(all, rbacGroup, "roles rolebindings"), rule("create", "authorization.k8s.io", "localsubjectaccessreviews"))
	role("system:basic-user", nil, "", rule("create", "authorization.k8s.io", "selfsubjectaccessreviews selfsubjectrulesreviews"), rule("create", "authentication.k8s.io", "selfsubjectreviews"))
	bind("system:basic-user", "system:authenticated")
	open := list("/healthz /livez /readyz /version")
	role("system:discovery", nil, "", M{"verbs": A{"get"}, "nonResourceURLs": append(list("/api /api/* /apis /apis/* /openapi /openapi/*"), open...)})
	bind("system:discovery", "system:authenticated")
	role("system:public-info-viewer", nil, "", M{"verbs": A{"get"}, "nonResourceURLs": open})
	bind("system:public-info-viewer", "system:authenticated", "system:unauthenticated")
}
