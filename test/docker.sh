#!/bin/sh
# Runs k8s-in-a-tab in a container and puts it through a job, a failing job and a
# deployment with a service. Needs Go, Docker, curl, and kubectl for Linux:
#   KUBECTL=/path/to/kubectl test/docker.sh [pods|nodes]
# Without a part it runs both, at the same time, each in a container of its own.
set -eu
cd "$(dirname "$0")/.."
: "${KUBECTL:?set KUBECTL to a kubectl for Linux on this machine architecture}"
IMAGE=busybox:1.36.1
docker image inspect $IMAGE >/dev/null 2>&1 || docker pull -q $IMAGE
if [ $# = 0 ]; then
  O=$(mktemp); sh test/docker.sh nodes >"$O" 2>&1 &
  N=$! bad=0
  sh test/docker.sh pods || bad=1
  wait $N || bad=1
  cat "$O"; rm "$O"; exit $bad
fi
NAME=k8s-in-a-tab-test-$1-$$ T=$(mktemp -d)
CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags='-s -w' -o "$T/k8s-in-a-tab" .
mkdir "$T/images"; docker save $IMAGE -o "$T/images/busybox.tar"; chmod -R a+rX "$T"
docker run -d --name "$NAME" --privileged --cgroupns private -p 127.0.0.1::6443 -v "$T/k8s-in-a-tab:/k8s-in-a-tab:ro" \
  -v "$KUBECTL:/bin/kubectl:ro" -v "$T/images:/images:ro" -v /var/lib/mini \
  -e KUBECONFIG=/etc/mini/kubeconfig --entrypoint /k8s-in-a-tab $IMAGE -images /images -listen 0.0.0.0:6443 >/dev/null
trap '[ $? = 0 ] || k describe pods | tail -40; docker logs "$NAME" 2>&1 | tail -5; docker stop -t 1 "$NAME" >/dev/null; echo "stopped $NAME (files in $T)"' EXIT
k() { timeout 60 docker exec -i "$NAME" kubectl "$@"; }
is() { [ "$2" = "$3" ] && echo "ok     $1" || { echo "FAILED $1: got '$2', not '$3'"; exit 1; }; }
n=0; until k get nodes >/dev/null 2>&1; do n=$((n+1)); [ $n -lt 50 ] || { echo 'FAILED kubectl gets an answer:'; k get nodes; exit 1; }; sleep .2; done

if [ "$1" = nodes ]; then . test/nodes.sh; exit; fi

k create job one --image=$IMAGE -- echo hi >/dev/null
k wait --for=condition=complete job/one --timeout=30s >/dev/null
is "a job runs" "$(k logs job/one)" hi
k create job bad --image=$IMAGE -- sh -c 'exit 4' >/dev/null; sleep 3
is "a failing job reports its exit code" "$(k get pods -l job-name=bad -o 'jsonpath={.items[0].status.containerStatuses[0].state.terminated.exitCode}')" 4
k apply -f - < test/web.yaml >/dev/null
k rollout status deploy/web --timeout=30s >/dev/null
k run c --image=$IMAGE --restart=Never -- wget -qO- http://web >/dev/null
k wait --for=jsonpath='{.status.phase}'=Succeeded pod/c --timeout=30s >/dev/null
is "a service answers by name" "$(k logs c)" "hello from a config map"
is "a node port answers" "$(docker exec "$NAME" wget -qO- http://127.0.0.1:30080)" "hello from a config map"
is "exec works" "$(k exec deploy/web -c web -- cat /data/sub/x)" prepared
if docker exec "$NAME" test -f /sys/fs/cgroup/cgroup.controllers; then # web.yaml limits it to 32 MiB
  is "a memory limit is set" "$(docker exec "$NAME" sh -c 'cat /sys/fs/cgroup/mini/*/web/memory.max' | sort -u)" 33554432
  n=0; until k top pods 2>/dev/null | grep -q '^web-'; do n=$((n+1)); [ $n -lt 50 ] || break; sleep .2; done
  is "kubectl top shows what pods and the node use" "$(k top pods --no-headers | grep -cE '^web-.* [0-9]+m +[1-9][0-9]*Mi|^web-.* [0-9]+m +0Mi') $(k top nodes --no-headers | grep -cE ' [1-9][0-9]*Mi ')" "$(k get pods -l app=web --no-headers | wc -l | tr -d ' ') 1"
else echo "skip   a memory limit is set, and kubectl top: need cgroups v2"; fi
k delete -f - --timeout=30s < test/web.yaml >/dev/null
k wait --for=delete pod -l app=web --timeout=45s >/dev/null
is "deleting cleans up" "$(k get pods -l app=web -o name)" ""
k apply -f - >/dev/null <<EOF
{"apiVersion":"apps/v1","kind":"StatefulSet","metadata":{"name":"keep"},"spec":{"replicas":2,"selector":{"matchLabels":{"app":"keep"}},
 "template":{"metadata":{"labels":{"app":"keep"}},"spec":{"terminationGracePeriodSeconds":0,"containers":[{"name":"c","image":"$IMAGE","command":["sh","-c","echo x >> /data/starts; sleep 1000"],"volumeMounts":[{"name":"data","mountPath":"/data"}]}]}},
 "volumeClaimTemplates":[{"metadata":{"name":"data"},"spec":{"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"1Mi"}}}}]}}
EOF
n=0; until [ "$(k get sts keep -o 'jsonpath={.status.readyReplicas}')" = 2 ]; do n=$((n+1)); [ $n -lt 80 ] || break; sleep .2; done
k delete pod keep-1 >/dev/null; n=0
until k exec keep-1 -- true 2>/dev/null; do n=$((n+1)); [ $n -lt 80 ] || break; sleep .2; done
is "a stateful set's pod gets its storage back" "$(k exec keep-0 -- wc -l /data/starts) $(k exec keep-1 -- wc -l /data/starts)" "1 /data/starts 2 /data/starts"
k delete sts keep >/dev/null
k run loop --image=$IMAGE -- false >/dev/null; n=0
until [ "$(k get events -o 'jsonpath={.items[?(@.reason=="BackOff")].count}')" -ge 2 ] 2>/dev/null; do n=$((n+1)); [ $n -lt 80 ] || break; sleep .2; done
is "an event that repeats is counted, not repeated" "$(k get events --no-headers --field-selector reason=BackOff | wc -l | tr -d ' ')" 1
k delete pod loop --grace-period=0 --force >/dev/null 2>&1
. test/access.sh

# The whole cluster, saved and put back
ADMIN=$(docker exec "$NAME" sed -n 's/.*{token: \([^}]*\)}.*/\1/p' /etc/mini/kubeconfig)
state() { curl -skf -H "Authorization: Bearer $ADMIN" -X "$@" "https://$API/state"; }
k apply -f - >/dev/null <<EOF
{"apiVersion":"v1","kind":"PersistentVolumeClaim","metadata":{"name":"kept"},"spec":{"accessModes":["ReadWriteOnce"],"resources":{"requests":{"storage":"1Mi"}}}}
{"apiVersion":"apps/v1","kind":"Deployment","metadata":{"name":"kept"},"spec":{"selector":{"matchLabels":{"app":"kept"}},"template":{"metadata":{"labels":{"app":"kept"}},
  "spec":{"terminationGracePeriodSeconds":0,"volumes":[{"name":"v","persistentVolumeClaim":{"claimName":"kept"}}],"containers":[{"name":"c","image":"$IMAGE","command":["sh","-c","echo x >> /v/starts; sleep 1000"],"volumeMounts":[{"name":"v","mountPath":"/v"}]}]}}}}
EOF
k rollout status deploy/kept --timeout=30s >/dev/null
k create job kept --image=$IMAGE -- true >/dev/null; k wait --for=condition=complete job/kept --timeout=30s >/dev/null
POD=$(k get pods -l app=kept -o name) PV=$(k get pvc kept -o 'jsonpath={.spec.volumeName}'); state GET > "$T/state"
k delete deploy/kept pvc/kept job/kept --timeout=30s >/dev/null 2>&1; k wait --for=delete "$POD" --timeout=30s >/dev/null 2>&1 || true
n=0; until [ -z "$(k get pods -l app=kept -o name)$(k get pv "$PV" -o name 2>/dev/null)" ]; do n=$((n+1)); [ $n -lt 80 ] || break; sleep .2; done
state POST -H 'Content-Type: application/gzip' --data-binary "@$T/state" >/dev/null
k rollout status deploy/kept --timeout=30s >/dev/null; n=0
until k exec deploy/kept -- true 2>/dev/null; do n=$((n+1)); [ $n -lt 80 ] || break; sleep .2; done
is "a saved cluster comes back, with the same pod, its volume, and a job that is done" "$(k get pods -l app=kept -o name) $(k exec deploy/kept -- wc -l /v/starts) $(k get job kept -o 'jsonpath={.status.succeeded}') $(k get pods -l job-name=kept --no-headers | wc -l | tr -d ' ')" "$POD 2 /v/starts 1 1"
is "and nothing but a saved cluster is taken" "$(api "$ADMIN" POST /state '{}')" 400

# An image that is brought in: as from "docker save", also packed with gzip
OWN=k8s-in-a-tab-own-$$; docker run --name "$OWN" $IMAGE sh -c 'echo mine > /mine; rm /bin/vi' >/dev/null; docker commit "$OWN" "mine/$OWN:1" >/dev/null; docker rm "$OWN" >/dev/null
docker save "mine/$OWN:1" -o "$T/own.tar"; docker rmi "mine/$OWN:1" >/dev/null; gzip -k "$T/own.tar"
images() { curl -sk -H "Authorization: Bearer $ADMIN" "$@" "https://$API/images"; }
k run own --image="mine/$OWN:1" --restart=Never -- sh -c 'cat /mine; ls /bin/vi 2>&1 | grep -c No' >/dev/null
is "half an image is refused" "$(head -c 300000 "$T/own.tar" | images -T - -X POST | grep -c '"code": *400')" 1
is "and so is another kind of file" "$(images -T /bin/ls -X POST | grep -c 'not an image archive')" 1
is "and its layers are gone" "$(docker exec "$NAME" ls /var/lib/mini/layers | grep -c new)" 0
images -T "$T/own.tar.gz" -X POST >/dev/null
is "an image can be added" "$(images | grep -c "mine/$OWN:1")" 1
k wait --for=jsonpath='{.status.phase}'=Succeeded pod/own --timeout=30s >/dev/null
is "and the pod that waited for it runs" "$(k logs own | tr '\n' ' ')" "mine 1 "
images -T "$T/own.tar" -X POST >/dev/null; is "again changes nothing" "$(images | grep -c "mine/$OWN:1")" 1
is "only an administrator may" "$(curl -sk -o /dev/null -w '%{http_code}' -T "$T/own.tar" -X POST "https://$API/images")" 403
