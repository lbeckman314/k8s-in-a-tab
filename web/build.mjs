// Builds the page's machine in unkernel, and saves it as a snapshot: Alpine
// Linux with k8s-in-a-tab running, kubectl and K9s.
//
//   node build.mjs [--program FILE] [--images DIR] [--out DIR] [--ca FILE]
//
// --program  k8s-in-a-tab for linux/arm64 (../bin/linux-arm64/k8s-in-a-tab)
// --images   linux/arm64 image archives, with busybox:1.38.0 (./images)
// --ca       a certificate authority to trust for package downloads
//
// Two machines: the first installs everything and saves its files as a disk
// image; the second starts from that, so that the files aren't in its memory,
// and is the one that is saved. Writes, in --out (./out): root.erofs, the disk,
// which the page reads as it needs it; machine.snap; and machine.json.
import { createKernel, fetchDistro, directBackend, nodeFs, encodeSnapshot } from "unkernel";
import { copyFile, cp, mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const here = import.meta.dirname;
const { values: args } = parseArgs({
  options: {
    program: { type: "string", default: join(here, "../bin/linux-arm64/k8s-in-a-tab") },
    images: { type: "string", default: join(here, "images") },
    out: { type: "string", default: join(here, "out") },
    ca: { type: "string" },
  },
});
const cpus = 2, memoryMiB = 384;
const out = resolve(args.out);
await mkdir(out, { recursive: true });
const stage = await mkdtemp(join(tmpdir(), "k8s-in-a-tab-"));
await cp(join(here, "machine"), stage, { recursive: true });
await cp(resolve(args.images), join(stage, "images"), { recursive: true });
await copyFile(resolve(args.program), join(stage, "k8s-in-a-tab"));
if (args.ca) await copyFile(resolve(args.ca), join(stage, "ca.crt"));

let vm, host, distroSha256;
async function start(image, memory) {
  distroSha256 = createHash("sha256").update(await readFile(image)).digest("hex");
  vm = await createKernel({
    distro: { kind: "file", path: image, readOnly: true, sha256: distroSha256 },
    net: directBackend(), memoryMiB: memory, cpus, log: () => {},
  });
  host = await vm.mount("/host", nodeFs(stage));
}
async function sh(name, script, user = "root") {
  const t = Date.now();
  const r = await vm.exec("sh", ["-ec", script], { user, timeout: 600_000 });
  console.log(`[${name}] ${((Date.now() - t) / 1000).toFixed(1)} s\n${`${r.stdout}${r.stderr}`.trim().replace(/^/gm, "    ")}`);
  if (r.exitCode) throw new Error(`${name} failed with exit code ${r.exitCode}`);
  return r.stdout.trim();
}

await start(await fetchDistro("alpine"), 2048);
await sh("packages", `
[ -f /host/ca.crt ] && cat /host/ca.crt >> /etc/ssl/certs/ca-certificates.crt
sed -n 's#/main$#/community#p' /etc/apk/repositories >> /etc/apk/repositories
apk add --no-cache curl jq kubectl k9s tmux >/dev/null
apk add --no-cache --virtual .build erofs-utils >/dev/null
# what makes the disk, below: out of the way, on a file system of its own
mkdir -p /tmp/erofs && cp $(which mkfs.erofs) $(ldd $(which mkfs.erofs) | grep -o '/[^ ]*' | sort -u) /tmp/erofs/
apk del .build >/dev/null`);
await sh("install", `
install -m 755 /host/k8s-in-a-tab /host/api /usr/local/bin/
mkdir -p /opt/images && cp /host/images/*.tar /opt/images/
install -m 644 /host/prompt.sh /etc/profile.d/kw-prompt.sh
install -d -o user -g user /home/user/.kube /home/user/.config /home/user/.config/k9s
install -d -o user -g user /home/user/.config/k9s/skins
install -o user -g user -m 644 /host/k9s.yaml /home/user/.config/k9s/config.yaml
install -o user -g user -m 644 /host/k9s-skin.yaml /home/user/.config/k9s/skins/page.yaml
install -o user -g user -m 644 /host/web.yaml /host/job.yaml /host/page.yaml /host/broken.yaml /host/cron.yaml /host/nodes.yaml /host/limits.yaml /host/counter.yaml /host/access.yaml /home/user/
install -o user -g user -m 644 /host/tmux.conf /home/user/.tmux.conf
rm -rf /var/cache/apk/* /usr/share/man /usr/share/doc
du -h $(which k9s kubectl k8s-in-a-tab)`);
await sh("disk", `
mkdir -p /tmp/root && mount --bind / /tmp/root
cd /tmp/erofs && ./ld-musl-*.so.1 --library-path . ./mkfs.erofs --quiet -L kwroot -zlz4hc,level=9 -C65536 /host/root.erofs /tmp/root
ls -la /host/root.erofs`);
await host.unmount();
await vm.stop?.();
await copyFile(join(stage, "root.erofs"), join(out, "root.erofs"));

await start(join(out, "root.erofs"), memoryMiB);
await sh("cluster", `
# Reading the compressed disk needs free memory at once, and a program whose pages can't be
# read then ends with a bus error: keep some for it
echo 16384 > /proc/sys/vm/min_free_kbytes
# overlay file systems, which pods have, can't be on the machine's own overlay
mkdir -p /var/lib/mini && mount -t tmpfs -o size=128m tmpfs /var/lib/mini
(setsid k8s-in-a-tab -workers 2 -data /var/lib/mini -images /opt/images -kubeconfig /root/.kube/config > /var/log/k8s-in-a-tab.log 2>&1 &)
for i in $(seq 100); do grep -q ready /var/log/k8s-in-a-tab.log && break; sleep .1; done
install -o user -g user -m 600 /root/.kube/config /home/user/.kube/config
# the same for curl, which the page asks with (api)
sed -n 's/.*certificate-authority-data: \\([^}]*\\)}.*/\\1/p' /root/.kube/config | base64 -d > /home/user/.kube/ca.crt
printf 'cacert = "/home/user/.kube/ca.crt"\\nheader = "Authorization: Bearer %s"\\n' "$(sed -n 's/.*token: \\([^}]*\\)}.*/\\1/p' /root/.kube/config)" > /home/user/.kube/curlrc
chown user:user /home/user/.kube/ca.crt /home/user/.kube/curlrc; chmod 600 /home/user/.kube/curlrc
kubectl get nodes`);
// Once through, so that the image is unpacked and the programs' pages are known to work
await sh("warm up", `
cd && kubectl apply -f job.yaml >/dev/null
kubectl wait --for=condition=complete job/count --timeout=60s
[ $(kubectl logs -l job-name=count --tail=-1 | wc -l) = 18 ]
kubectl delete -f job.yaml
kubectl apply -f page.yaml >/dev/null
kubectl rollout status deployment/page --timeout=30s
curl -s localhost:30081 | grep -q 'in a config map'
for i in $(seq 40); do kubectl top pods 2>/dev/null | grep '^page-' && break; [ $i -lt 40 ]; sleep .2; done
kubectl delete -f page.yaml --timeout=30s >/dev/null
kubectl wait --for=delete pod --all --timeout=20s
[ "$(kubectl get pods,pvc -o name | wc -l)" = 0 ]
[ "$(TIME=2 api GET /stream | jq -r 'select(.type != "MODIFIED" or .object.kind != "Node").type' | sort -u | tr '\\n' ' ')" = "ADDED METRICS SYNCED " ]
tmux new-session -d 'sleep 1'; tmux ls
kubectl get events -o name | xargs kubectl delete >/dev/null
rm -rf .kube/cache`, "user");
const versions = {
  tmux: await sh("tmux", "tmux -V | sed 's/tmux //'"),
  k9s: await sh("K9s", "k9s version -s | sed -n 's/^Version *//p'"),
  kubectl: await sh("kubectl", "kubectl version --client -o json | jq -r .clientVersion.gitVersion"),
};
await sh("check", "if dmesg | grep -i 'read error\\|out of memory'; then exit 1; fi");
for (const [name, version] of Object.entries(versions)) if (!/^v?\d/.test(version)) throw new Error(`no version of ${name}: ${version}`);
await sh("tidy", "sync; echo 3 > /proc/sys/vm/drop_caches; echo 1 > /proc/sys/vm/compact_memory; free -m | sed -n 2p");
await host.unmount(); // the page has no host folder
const snapshot = await new Promise((ok, fail) => vm.snapshot({ commit: (s) => ok(encodeSnapshot(s)) }).catch(fail));
await writeFile(join(out, "machine.snap"), snapshot);
await writeFile(join(out, "machine.json"), JSON.stringify({ distroSha256, cpus, memoryMiB, versions }, null, 2) + "\n");
console.log(`[snapshot] ${(snapshot.length / 2 ** 20).toFixed(0)} MiB, in ${out}`);
process.exit(0);
