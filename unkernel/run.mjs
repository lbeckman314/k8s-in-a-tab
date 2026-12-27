// Runs k8s-in-a-tab on Linux compiled to WebAssembly, with Node.js as the "browser":
//   node unkernel/run.mjs KUBECTL IMAGES [MEMORY_MIB]
// KUBECTL is kubectl for linux/arm64, IMAGES a directory whose archives (docker save,
// linux/arm64) hold the image named in IMAGE (busybox:1.36.1 unless set).
import { createKernel, fetchDistro, directBackend, nodeFs } from "unkernel";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
const [, , kubectl, images, memory = "512"] = process.argv;
if (!images) throw new Error("usage: node unkernel/run.mjs KUBECTL IMAGES [MEMORY_MIB]");
const image = process.env.IMAGE ?? "busybox:1.36.1";
const disk = `${mkdtempSync(`${tmpdir()}/k8s-in-a-tab-`)}/disk.img`;
execFileSync("truncate", ["-s", "1G", disk]);
execFileSync("mkfs.ext4", ["-q", "-F", "-O", "^has_journal", disk]);
const vm = await createKernel({ distro: await fetchDistro("debian"), net: directBackend(), memoryMiB: +memory, cpus: 2, disks: [{ kind: "file", path: disk }], log: () => {} });
async function sh(title, script) {
  const start = performance.now();
  const r = await vm.exec("bash", ["-c", `export KUBECONFIG=/etc/mini/kubeconfig PATH=/d:$PATH; set -e; ${script}`], { user: "root", timeout: 90000 });
  console.log(`${r.exitCode ? "FAILED" : "ok    "} ${title} (${((performance.now() - start) / 1000).toFixed(1)} s)\n${(r.stdout ?? "").trim()}`);
  if (r.exitCode) { console.log(r.stderr); process.exit(1); }
}
await vm.mount("/bin2", nodeFs(resolve(import.meta.dirname, "../bin/linux-arm64")));
await vm.mount("/kc", nodeFs(dirname(resolve(kubectl))));
await vm.mount("/im", nodeFs(resolve(images)));
await sh("copy the programs in", `mkdir -p /d; mount /dev/wdb /d; cp /bin2/k8s-in-a-tab /d/; cp /kc/${kubectl.split("/").pop()} /d/kubectl; chmod +x /d/kubectl /d/k8s-in-a-tab; mkdir /d/images; cp /im/*.tar /d/images/`);
await sh("start the cluster", "(setsid /d/k8s-in-a-tab -data /d/data -images /d/images >/tmp/log 2>&1 &); for i in $(seq 200); do grep -q ready /tmp/log && break; sleep .1; done; cat /tmp/log; grep -q ready /tmp/log; kubectl get nodes");
await sh("run a job", `kubectl create job one --image=${image} -- echo hi from a pod; kubectl wait --for=condition=complete job/one --timeout=60s; kubectl logs job/one`);
await sh("memory in use", "awk '/VmRSS/{printf \"k8s-in-a-tab %.1f MiB\\n\",$2/1024}' /proc/$(pgrep -o k8s-in-a-tab)/status");
process.exit(0);
