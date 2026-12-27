#!/bin/sh
# Runs Kubernetes' own conformance tests against k8s-in-a-tab in a container, all but those in
# conformance-skip.txt. Needs Go, Docker and curl, Linux on x86-64, and about 700 MB of downloads:
#   test/conformance.sh [REGEX]        only the tests that match, such as 'sig-network'
# It leaves the tests' output, and a report in JUnit's format, in $OUT (or a new directory in /tmp).
set -eu
cd "$(dirname "$0")/.."
VERSION=v1.34.13
SUM=$(curl -fsSL "https://dl.k8s.io/$VERSION/kubernetes-test-linux-amd64.tar.gz.sha256")
OUT=${OUT:-$(mktemp -d)} CACHE=${CACHE:-${XDG_CACHE_HOME:-$HOME/.cache}/k8s-in-a-tab/$VERSION}
NAME=k8s-in-a-tab-conformance-$$ R=registry.k8s.io/e2e-test-images
IMAGES="busybox:1.36.1 registry.k8s.io/pause:3.10.1 $R/agnhost:2.56 $R/busybox:1.37.0-1 $R/httpd:2.4.38-4 $R/httpd:2.4.39-4
  $R/jessie-dnsutils:1.7 $R/nautilus:1.7 $R/nginx:1.14-4 $R/nonewprivs:1.3 $R/nonroot:1.4"
mkdir -p "$CACHE" "$OUT/images"
if [ ! -x "$CACHE/kubernetes/test/bin/e2e.test" ]; then
  curl -fsSLo "$CACHE/test.tar.gz" "https://dl.k8s.io/$VERSION/kubernetes-test-linux-amd64.tar.gz"
  echo "$SUM  $CACHE/test.tar.gz" | sha256sum -c -
  tar xzf "$CACHE/test.tar.gz" -C "$CACHE" kubernetes/test/bin/e2e.test kubernetes/test/bin/ginkgo
fi
if [ ! -x "$CACHE/kubectl" ]; then
  curl -fsSLo "$CACHE/kubectl.new" "https://dl.k8s.io/$VERSION/bin/linux/amd64/kubectl"
  echo "$(curl -fsSL "https://dl.k8s.io/$VERSION/bin/linux/amd64/kubectl.sha256")  $CACHE/kubectl.new" | sha256sum -c -
  chmod +x "$CACHE/kubectl.new"; mv "$CACHE/kubectl.new" "$CACHE/kubectl"
fi
for i in $IMAGES; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i"; done
n=0; for i in $IMAGES; do n=$((n+1)); docker save "$i" -o "$OUT/images/$n.tar"; done
CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags='-s -w' -o "$OUT/k8s-in-a-tab" .
chmod -R a+rX "$OUT"
docker run -d --rm --name "$NAME" --privileged --cgroupns private -p 127.0.0.1::6443 -v "$OUT/k8s-in-a-tab:/k8s-in-a-tab:ro" \
  -v "$OUT/images:/images:ro" -v /var/lib/mini --entrypoint /k8s-in-a-tab busybox:1.36.1 -images /images -listen 0.0.0.0:6443 >/dev/null
trap 'docker stop -t 1 "$NAME" >/dev/null; echo "output in $OUT"' EXIT
n=0; until docker exec "$NAME" test -s /etc/mini/kubeconfig; do n=$((n+1)); [ $n -lt 50 ]; sleep .2; done
AT=$(docker port "$NAME" 6443/tcp | head -1)
docker exec "$NAME" cat /etc/mini/kubeconfig | sed "s/127.0.0.1:6443/$AT/" > "$OUT/kubeconfig"; chmod 600 "$OUT/kubeconfig"
SKIP=$(grep -vE '^(#|$)' test/conformance-skip.txt | paste -sd'|')
export PATH="$CACHE:$PATH" NO_PROXY=127.0.0.1,localhost; unset HTTPS_PROXY HTTP_PROXY https_proxy http_proxy || true
B=$CACHE/kubernetes/test/bin; mkdir -p "$OUT/report"
"$B/ginkgo" --procs="${PROCS:-6}" --timeout=20m --no-color --flake-attempts=2 --focus="(${1:-.*}).*\[Conformance\]" --skip="$SKIP" "$B/e2e.test" -- --kubeconfig "$OUT/kubeconfig" \
  --provider skeleton --disable-log-dump --allowed-not-ready-nodes=-1 --system-pods-startup-timeout=10s --node-schedulable-timeout=10s --report-dir "$OUT/report" > "$OUT/output.txt" 2>&1 && bad=0 || bad=$?
sed -n '/^Summarizing/,$p' "$OUT/output.txt" | grep -E '^ *\[(FAIL|TIMEDOUT)' | sort -u || true
grep -E '^(Ran |SUCCESS|FAIL!)|Passed' "$OUT/output.txt" | tail -2
exit $bad
