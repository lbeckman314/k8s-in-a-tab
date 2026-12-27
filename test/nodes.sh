# Several nodes, for docker.sh: every Node object is a machine, all of them this one Linux.
until_is() { # until_is WHAT WANT SECONDS COMMAND...: tries until it is so
  _what=$1 _want=$2 _end=$(($(date +%s) + $3)); shift 3
  until [ "$("$@" 2>&1)" = "$_want" ] || [ "$(date +%s)" -ge $_end ]; do sleep .3; done
  is "$_what" "$("$@" 2>&1)" "$_want"
}
on() { k get pods -l app="$1" -o 'jsonpath={range .items[*]}{.spec.nodeName}{"\n"}{end}' | sort | uniq -c | awk '{printf "%s%s:%s", s, $2, $1; s=" "}'; }
ready_on() { k get pods -l app="$1" -o 'jsonpath={range .items[*]}{.spec.nodeName} {.status.conditions[?(@.type=="Ready")].status} {.metadata.deletionTimestamp}{"\n"}{end}' | awk '$2=="True" && !$3 {print $1}' | sort | uniq -c | awk '{printf "%s%s:%s", s, $2, $1; s=" "}'; }
page() { docker exec "$NAME" wget -qO- -T 3 http://127.0.0.1:30099 | cut -d- -f1; }
why() { k get pod "$1" -o 'jsonpath={.status.conditions[0].message}'; }
deploy() { # deploy NAME REPLICAS EXTRA: extra is more of the pod's spec
  k apply -f - <<EOF >/dev/null
{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"$1"},"spec":{"replicas":$2,"selector":{"matchLabels":{"app":"$1"}},"template":{"metadata":{"labels":{"app":"$1"}},
 "spec":{"terminationGracePeriodSeconds":1,"containers":[{"name":"c","image":"$IMAGE","command":["sh","-c","mkdir /w; hostname > /w/index.html; exec httpd -f -p 80 -h /w"]}]$3}}}}
EOF
}
is "there is one node at first" "$(k get nodes --no-headers | awk '{print $1, $2, $3}')" "controlplane Ready control-plane"
k taint node controlplane node-role.kubernetes.io/control-plane:NoSchedule >/dev/null
for n in 1 2; do echo "{\"apiVersion\":\"v1\",\"kind\":\"Node\",\"metadata\":{\"name\":\"worker-$n\"}}"; done | k create -f - >/dev/null
until_is "new nodes join" "controlplane:Ready worker-1:Ready worker-2:Ready" 5 sh -c "docker exec $NAME kubectl get nodes --no-headers | awk '{printf \"%s%s:%s\", s, \$1, \$2; s=\" \"}'"
deploy spread 4 ''
k expose deployment spread --port 80 --type NodePort --overrides '{"spec":{"ports":[{"port":80,"nodePort":30099}]}}' >/dev/null
k rollout status deploy/spread --timeout=30s >/dev/null
is "pods are spread over the workers" "$(on spread)" "worker-1:2 worker-2:2"
is "a pod's address is of its node" "$(k get pods -l app=spread -o 'jsonpath={range .items[*]}{.spec.nodeName} {.status.podIP}{"\n"}{end}' | sed 's/\.[0-9]*$//' | sort -u | tr '\n' ' ')" "worker-1 10.42.1 worker-2 10.42.2 "
is "pods of two nodes reach each other" "$(k exec "$(k get pods -l app=spread --field-selector spec.nodeName=worker-1 -o name | head -1)" -- wget -qO- -T 3 "http://$(k get pods -l app=spread --field-selector spec.nodeName=worker-2 -o 'jsonpath={.items[0].status.podIP}')" | cut -d- -f1)" spread
k scale deploy/spread --replicas=2 >/dev/null
until_is "and stay spread with fewer" "worker-1:1 worker-2:1" 10 on spread

k apply -f - <<EOF >/dev/null
{"apiVersion":"apps/v1","kind":"DaemonSet","metadata":{"name":"agent"},"spec":{"selector":{"matchLabels":{"app":"agent"}},"template":{"metadata":{"labels":{"app":"agent"}},
 "spec":{"terminationGracePeriodSeconds":0,"tolerations":[{"operator":"Exists"}],"containers":[{"name":"c","image":"$IMAGE","command":["sleep","1000"]}]}}}}
EOF
until_is "a daemon set has a pod on every node" "controlplane:1 worker-1:1 worker-2:1" 15 ready_on agent

deploy picky 1 ',"nodeSelector":{"disk":"ssd"}'
P1=$(k get pods -l app=picky -o 'jsonpath={.items[0].metadata.name}')
until_is "a pod that no node suits waits, and says why" "0/3 nodes are available: 1 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }, 2 node(s) didn't match Pod's node affinity/selector." 5 why "$P1"
k label node worker-2 disk=ssd >/dev/null
until_is "until one does" "worker-2:1" 15 ready_on picky
deploy big 1 ''
k set resources deploy/big --requests=memory=900Gi >/dev/null
until_is "or none has room" "2 Insufficient memory." 10 sh -c "docker exec $NAME kubectl get events --field-selector reason=FailedScheduling -o 'jsonpath={.items[*].message}' | grep -o '2 Insufficient memory.' | head -1"
deploy apart 3 ',"affinity":{"podAntiAffinity":{"requiredDuringSchedulingIgnoredDuringExecution":[{"topologyKey":"kubernetes.io/hostname","labelSelector":{"matchLabels":{"app":"apart"}}}]}}'
until_is "pods can keep away from each other" "worker-1:1 worker-2:1" 15 ready_on apart
k delete deploy big apart --wait=false >/dev/null

k drain worker-1 --ignore-daemonsets --timeout=30s >/dev/null 2>&1
until_is "kubectl drain moves the pods away" "worker-2:2" 15 ready_on spread
is "and says so" "$(k get node worker-1 --no-headers | awk '{print $2}')" "Ready,SchedulingDisabled"
k uncordon worker-1 >/dev/null
k rollout restart deploy/spread >/dev/null; k rollout status deploy/spread --timeout=30s >/dev/null
until_is "kubectl uncordon lets them back" "worker-1:1 worker-2:1" 10 ready_on spread

k annotate node worker-1 k8s-in-a-tab/stopped=true >/dev/null
until_is "a node that stops is noticed" NotReady 10 sh -c "docker exec $NAME kubectl get node worker-1 --no-headers | awk '{print \$2}'"
is "its pods no longer count" "$(ready_on spread)" "worker-2:1"
is "the service goes on" "$(page) $(page) $(page)" "spread spread spread"
is "no command reaches them" "$(k logs "$(k get pods -l app=spread --field-selector spec.nodeName=worker-1 -o name)" 2>&1 | grep -c 'no route to host')" 1
until_is "others take their place" "worker-2:2" 20 ready_on spread
is "they are only marked, until their node is back" "$(k get pods -l app=spread --no-headers -o wide | awk '$3=="Terminating" {print $7}')" worker-1
is "a daemon set's pod waits there" "$(k get pods -l app=agent --field-selector spec.nodeName=worker-1 -o 'jsonpath={.items[*].status.conditions[?(@.type=="Ready")].status} {.items[*].metadata.deletionTimestamp}')" "False "
k annotate node worker-1 k8s-in-a-tab/stopped- >/dev/null
until_is "a node comes back" "controlplane:1 worker-1:1 worker-2:1" 10 ready_on agent
until_is "and its old pods go" "worker-2:2" 10 on spread
k delete node worker-1 >/dev/null
until_is "a node can be taken out" "controlplane:1 worker-2:1" 10 on agent
is "but not the control plane's" "$(k delete node controlplane >/dev/null; sleep 1; k get node controlplane --no-headers | awk '{print $1, $2}')" "controlplane Ready"
