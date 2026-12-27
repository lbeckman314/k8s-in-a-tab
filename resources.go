package main

import "strings"

type Res struct {
	Group, Version, Kind, Plural, Short string
	Namespaced                          bool
	Subs                                string // subresources
	crd                                 M
}

func (r *Res) key() string { return r.Group + "/" + r.Plural }
func (r *Res) full() string {
	if r.Group == "" {
		return r.Plural
	}
	return r.Plural + "." + r.Group
}
func (r *Res) is(p string) bool { return r.Plural == p && r.crd == nil }
func (r *Res) apiVersion() string {
	if r.Group == "" {
		return r.Version
	}
	return r.Group + "/" + r.Version
}

// path is where the API serves the resource, without a namespace.
func (r *Res) path() string {
	if r.Group == "" {
		return "/api/" + r.Version + "|" + r.Plural
	}
	return "/apis/" + r.apiVersion() + "|" + r.Plural
}

var resources []*Res

func init() {
	for _, l := range strings.Split(strings.TrimSpace(`
 v1 Namespace namespaces ns C status,finalize
 v1 Node nodes no C status
 v1 Pod pods po N status,log,exec,proxy
 v1 Service services svc N status,proxy
 v1 Endpoints endpoints ep N -
 v1 ConfigMap configmaps cm N -
 v1 Secret secrets - N -
 v1 ServiceAccount serviceaccounts sa N -
 v1 Event events ev N -
 v1 PersistentVolumeClaim persistentvolumeclaims pvc N status
 v1 PersistentVolume persistentvolumes pv C status
 v1 ReplicationController replicationcontrollers rc N status,scale
 v1 ResourceQuota resourcequotas quota N status
 v1 LimitRange limitranges limits N -
 v1 PodTemplate podtemplates - N -
apps v1 Deployment deployments deploy N status,scale
apps v1 ReplicaSet replicasets rs N status,scale
apps v1 StatefulSet statefulsets sts N status,scale
apps v1 DaemonSet daemonsets ds N status
batch v1 Job jobs - N status
batch v1 CronJob cronjobs cj N status
discovery.k8s.io v1 EndpointSlice endpointslices - N -
events.k8s.io v1 Event events ev N -
networking.k8s.io v1 Ingress ingresses ing N status
networking.k8s.io v1 NetworkPolicy networkpolicies netpol N -
networking.k8s.io v1 IngressClass ingressclasses - C -
rbac.authorization.k8s.io v1 Role roles - N -
rbac.authorization.k8s.io v1 RoleBinding rolebindings - N -
rbac.authorization.k8s.io v1 ClusterRole clusterroles - C -
rbac.authorization.k8s.io v1 ClusterRoleBinding clusterrolebindings - C -
storage.k8s.io v1 StorageClass storageclasses sc C -
policy v1 PodDisruptionBudget poddisruptionbudgets pdb N status
autoscaling v2 HorizontalPodAutoscaler horizontalpodautoscalers hpa N status
coordination.k8s.io v1 Lease leases - N -
scheduling.k8s.io v1 PriorityClass priorityclasses pc C -
admissionregistration.k8s.io v1 ValidatingWebhookConfiguration validatingwebhookconfigurations - C -
admissionregistration.k8s.io v1 MutatingWebhookConfiguration mutatingwebhookconfigurations - C -
apiextensions.k8s.io v1 CustomResourceDefinition customresourcedefinitions crd,crds C status`), "\n") {
		f := strings.Fields(l)
		if f[0] == "v1" {
			f = append([]string{""}, f...)
		}
		r := &Res{Group: f[0], Version: f[1], Kind: f[2], Plural: f[3], Short: strings.Trim(f[4], "-"), Namespaced: f[5] == "N", Subs: strings.Trim(f[6], "-")}
		resources = append(resources, r)
	}
}

func res(plural string) *Res {
	for _, r := range resources {
		if r.is(plural) {
			return r
		}
	}
	panic(plural)
}
func findRes(g, v, p string) *Res {
	st.RLock()
	defer st.RUnlock()
	for _, r := range resources {
		if r.Group == g && r.Version == v && r.Plural == p {
			return r
		}
	}
	return nil
}

// A CustomResourceDefinition adds its resources, one for each served version.
func syncCRDs() {
	crds := st.list(res("customresourcedefinitions"), "")
	st.Lock()
	var keep []*Res
	for _, r := range resources {
		if r.crd == nil {
			keep = append(keep, r)
		}
	}
	for _, c := range crds {
		var short []string
		for _, s := range arr(c, "spec", "names", "shortNames") {
			short = append(short, s.(string))
		}
		for _, v := range arr(c, "spec", "versions") {
			if !boolean(v, "served") {
				continue
			}
			subs := ""
			if get(v, "subresources", "status") != nil {
				subs = "status"
			}
			keep = append(keep, &Res{Group: str(c, "spec", "group"), Version: str(v, "name"), Kind: str(c, "spec", "names", "kind"), Plural: str(c, "spec", "names", "plural"),
				Short: strings.Join(short, ","), Namespaced: str(c, "spec", "scope") == "Namespaced", Subs: subs, crd: c})
		}
	}
	resources = keep
	st.Unlock()
}
