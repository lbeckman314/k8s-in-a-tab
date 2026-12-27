# Access control, for docker.sh: k is kubectl as the administrator, is compares.
can() { k auth can-i "$@" 2>/dev/null || true; }
api() { # api TOKEN METHOD PATH [BODY]: the status of the answer
  curl -sk -o /dev/null -w '%{http_code}' ${1:+-H "Authorization: Bearer $1"} -X "$2" \
    ${4:+-H "Content-Type: ${5:-application/json}" -d "$4"} "https://$API$3"
}
API=$(docker port "$NAME" 6443)
P=/api/v1/namespaces/dev R=/apis/rbac.authorization.k8s.io/v1
k create namespace dev >/dev/null; k create namespace other >/dev/null
k create serviceaccount ann -n dev >/dev/null
TOKEN=$(k create token ann -n dev)
is "nobody gets nothing" "$(api '' GET $P/pods) $(api '' GET /healthz) $(api '' GET /apis)" "403 200 403"
is "a wrong token is refused" "$(api wrong GET $P/pods) $(api "${TOKEN}x" GET $P/pods) $(api "$(echo "$TOKEN" | cut -d. -f1,2).AAAA" GET /healthz)" "401 401 401"
is "a service account starts without rights" "$(api "$TOKEN" GET $P/pods) $(api "$TOKEN" GET /apis)" "403 200"
is "the page's stream, and the whole state, are for the administrator" "$(api "$TOKEN" GET /stream) $(api "$TOKEN" GET /state) $(api "$TOKEN" POST /state '{}')" "403 403 403"
is "whoami" "$(k --token="$TOKEN" auth whoami -o 'jsonpath={.status.userInfo.username}' 2>/dev/null || true)" "system:serviceaccount:dev:ann"
k create rolebinding ann-edits --clusterrole=edit --serviceaccount=dev:ann -n dev >/dev/null
is "a role counts in its namespace only" "$(api "$TOKEN" GET $P/pods) $(api "$TOKEN" GET /api/v1/namespaces/other/pods) $(api "$TOKEN" GET /api/v1/pods) $(api "$TOKEN" GET /api/v1/nodes)" "200 403 403 403"
A="--as=system:serviceaccount:dev:ann"
is "can-i agrees" "$(can create deployments $A -n dev) $(can create deployments $A -n other) $(can get nodes $A) $(can create pods --subresource=exec $A -n dev) $(can create roles $A -n dev)" "yes no no yes no"
cm() { echo "{\"metadata\":{\"name\":\"$1\",\"namespace\":\"$2\"}}"; }
is "the body can't name another namespace" "$(api "$TOKEN" POST $P/configmaps "$(cm a other)") $(api "$TOKEN" POST $P/configmaps "$(cm a dev)")" "400 201"
is "a name can't be a path" "$(api "$TOKEN" POST $P/configmaps "$(cm a/b dev)")" "422"

# ways to get more rights than one has
bind() { echo "{\"metadata\":{\"name\":\"x$1\"},\"subjects\":[{\"kind\":\"ServiceAccount\",\"name\":\"ann\",\"namespace\":\"dev\"}],\"roleRef\":{\"apiGroup\":\"rbac.authorization.k8s.io\",\"kind\":\"ClusterRole\",\"name\":\"$1\"}}"; }
k create rolebinding ann-admin --clusterrole=admin --serviceaccount=dev:ann -n dev >/dev/null
is "an admin of a namespace grants what they have" "$(api "$TOKEN" POST $R/namespaces/dev/rolebindings "$(bind view)")" 201
is "and no more, by a binding" "$(api "$TOKEN" POST $R/namespaces/dev/rolebindings "$(bind cluster-admin)")" 403
is "or a role" "$(api "$TOKEN" POST $R/namespaces/dev/roles '{"metadata":{"name":"r"},"rules":[{"verbs":["*"],"apiGroups":["*"],"resources":["*"]}]}')" 403
api "$TOKEN" POST $R/namespaces/dev/roles '{"metadata":{"name":"r"},"rules":[{"verbs":["get"],"apiGroups":[""],"resources":["pods"]}]}' >/dev/null
is "or a patch of one" "$(api "$TOKEN" PATCH $R/namespaces/dev/roles/r '{"rules":[{"verbs":["*"],"apiGroups":["*"],"resources":["*"]}]}' application/merge-patch+json)" 403
is "or an update of one" "$(api "$TOKEN" PUT $R/namespaces/dev/roles/r '{"metadata":{"name":"r"},"rules":[{"verbs":["get"],"apiGroups":[""],"resources":["nodes"]}]}')" 403
is "or a cluster's object under the namespace" "$(api "$TOKEN" POST $R/namespaces/dev/clusterrolebindings "$(bind cluster-admin)") $(api "$TOKEN" GET /api/v1/namespaces/dev/nodes)" "404 404"
is "or as somebody else" "$(can impersonate users $A -n dev) $(k --token="$TOKEN" --as=x --as-group=system:masters get nodes 2>&1 | grep -c 'cannot impersonate')" "no 1"
is "a subresource isn't a way to its object" "$(api "$TOKEN" DELETE $P/configmaps/a/status) $(api "$TOKEN" POST $P/pods/a/status '{}') $(api "$TOKEN" GET $P/configmaps/a)" "403 403 200"

# one object, by its name
k create role one --verb=get,list,watch --resource=configmaps --resource-name=b -n other >/dev/null
k create rolebinding one --role=one --serviceaccount=dev:ann -n other >/dev/null
k create configmap b -n other >/dev/null
O=/api/v1/namespaces/other/configmaps
is "a role for one object" "$(api "$TOKEN" GET $O/b) $(api "$TOKEN" GET $O/kube-root-ca.crt) $(api "$TOKEN" GET $O) $(api "$TOKEN" GET "$O?fieldSelector=metadata.name%3Db")" "200 403 403 200"

# a pod's own token
k run me -n dev --image=$IMAGE --overrides='{"spec":{"serviceAccountName":"ann"}}' -- sleep 300 >/dev/null
k wait --for=condition=ready pod/me -n dev --timeout=30s >/dev/null
Q=$(k exec me -n dev -- cat /var/run/secrets/kubernetes.io/serviceaccount/token)
is "a pod has its service account's rights" "$(api "$Q" GET $P/pods) $(api "$Q" GET /api/v1/nodes)" "200 403"
k delete pod me -n dev --grace-period=0 --force >/dev/null 2>&1; k wait --for=delete pod/me -n dev --timeout=30s >/dev/null 2>&1 || true
is "until the pod is gone" "$(api "$Q" GET $P/pods)" 401
k delete serviceaccount ann -n dev >/dev/null; k create serviceaccount ann -n dev >/dev/null
is "a new account doesn't take the old one's tokens" "$(api "$TOKEN" GET $P/pods)" 401
