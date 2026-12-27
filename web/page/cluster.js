// What is in the cluster, kept up to date by the API server's stream (../../metrics.go):
// a line of JSON for each object, each change, and what the pods use every few seconds.
export const cluster = {
  objects: new Map(), // uid -> { uid, kind, path, plural, group, namespaced, o, gone }
  usage: null, // { node: [cpu, memory], pods: { uid: [cpu, memory] } }: billionths of a CPU, bytes
  history: [], // the last ten minutes of them, with the time
  synced: false,
};
const HISTORY = 200;
let vm = null;
const listeners = new Set();
export const onChange = (listen) => listeners.add(listen);
const waiting = new Set();
function tell(what) {
  if (!waiting.size) setTimeout(() => { // what comes together is drawn together
    const all = new Set(waiting);
    waiting.clear();
    for (const listen of listeners) try { listen(all); } catch (err) { console.error(err); }
  }, 60);
  waiting.add(what);
}

export function take(line) {
  const { type, path, namespaced, object: o, node, pods } = JSON.parse(line);
  if (type === "METRICS") {
    cluster.usage = { at: Date.now(), node, pods };
    cluster.history.push(cluster.usage);
    if (cluster.history.length > HISTORY) cluster.history.shift();
    return tell("usage");
  }
  if (type === "SYNCED") {
    cluster.synced = true;
    return tell("objects");
  }
  const [base, plural] = path.split("|"), { uid } = o.metadata;
  const known = cluster.objects.get(uid);
  if (type === "DELETED") {
    if (known) known.gone = true;
    cluster.objects.delete(uid);
  } else if (known) known.o = o;
  else cluster.objects.set(uid, { uid, kind: o.kind, path: base, plural, group: base.startsWith("/apis/") ? base.split("/")[2] : "", namespaced, o, since: Date.now() });
  tell(o.kind === "Event" ? "events" : "objects");
}

export async function follow(machine) {
  vm = machine;
  for (;;) {
    const p = await vm.spawn("api", ["GET", "/stream"], { pty: false, env: { TIME: "0" } });
    for (const item of cluster.objects.values()) item.gone = true;
    cluster.objects.clear(); // it starts with all of them
    let rest = "";
    const decoder = new TextDecoder();
    await p.stdout.pipeTo(new WritableStream({
      write(chunk) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop();
        for (const line of lines) if (line) take(line);
      },
    })).catch(console.debug);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

// Runs a program in the machine; its output, or what it said went wrong
export async function exec(program, args, options) {
  if (!vm) throw new Error("the cluster is still starting");
  const { stdout, stderr, exitCode, signal } = await vm.exec(program, args, { timeout: 30_000, ...options });
  if (signal) throw new Error(`${program} was stopped by signal ${signal}`); // it has no exit code then
  if (exitCode) throw new Error((stderr || stdout).trim() || `${program} ended with ${exitCode}`);
  return stdout;
}

export const all = () => [...cluster.objects.values()];
export const nameOf = (x) => x.o.metadata.name;
export const nsOf = (x) => x.o.metadata.namespace ?? "";
export const labelsOf = (x) => x.o.metadata.labels ?? {};
export const find = (kind, ns, name) => all().find((x) => x.kind === kind && nameOf(x) === name && (!ns || !nsOf(x) || nsOf(x) === ns));
export const ownerOf = (x) => {
  const ref = (x.o.metadata.ownerReferences ?? []).find((r) => r.controller);
  return ref && cluster.objects.get(ref.uid);
};
export const childrenOf = (x) => all().filter((y) => y.o.metadata.ownerReferences?.some((r) => r.uid === x.uid) && !/^Endpoint/.test(y.kind));
export const matches = (selector, labels = {}) => {
  const want = Object.entries(selector ?? {});
  return want.length > 0 && want.every(([k, v]) => labels[k] === v);
};
// How kubectl names it
export const ref = (x) => `${x.plural}${x.group ? `.${x.group}` : ""}/${nameOf(x)}`;
export const inNs = (x) => (x.namespaced && nsOf(x) !== "default" ? ["-n", nsOf(x)] : []);

// What came with the cluster, rather than from its user
export function isSystem(x) {
  const name = nameOf(x), ns = nsOf(x);
  return /^kube-/.test(ns) || /^system:|^kube-/.test(name) || labelsOf(x)["kubernetes.io/bootstrapping"] !== undefined ||
    ["Node", "Lease", "Endpoints", "EndpointSlice", "Event", "APIService", "ControllerRevision"].includes(x.kind) ||
    (x.kind === "Namespace" && name === "default") || (x.kind === "ServiceAccount" && name === "default") ||
    (x.kind === "Service" && ns === "default" && name === "kubernetes") || (x.kind === "StorageClass" && name === "local") ||
    (["ClusterRole", "ClusterRoleBinding"].includes(x.kind) && ["admin", "edit", "view", "cluster-admin"].includes(name));
}

// Nodes: a stopped one has an annotation (../../nodes.go)
export const STOP = "k8s-in-a-tab/stopped";
export const stopped = (x) => x.o.metadata.annotations?.[STOP] === "true";
export const isControl = (x) => labelsOf(x)["node-role.kubernetes.io/control-plane"] !== undefined;
export const allNodes = () => all().filter((x) => x.kind === "Node").sort((a, b) => isControl(b) - isControl(a) || nameOf(a).localeCompare(nameOf(b), "en", { numeric: true }));
export const podsOn = (x) => all().filter((p) => p.kind === "Pod" && p.o.spec.nodeName === nameOf(x));
const lost = (o) => { const x = o.spec.nodeName && find("Node", "", o.spec.nodeName); return x && stateOf(x)[0] === "failing"; };
export const unplaced = (o) => !o.spec.nodeName && o.status?.conditions?.some((c) => c.type === "PodScheduled" && c.status === "False");
// What its pods use; the control plane's node has the rest of the machine
export function usageOf(x) {
  const u = cluster.usage;
  if (!u) return null;
  const control = nameOf(x) === "controlplane", sum = control ? [...u.node] : [0, 0];
  for (const p of all()) {
    const use = p.kind === "Pod" && u.pods[p.uid];
    if (use && (p.o.spec.nodeName === nameOf(x)) !== control) for (const i of [0, 1]) sum[i] = Math.max(0, sum[i] + (control ? -use[i] : use[i]));
  }
  return sum;
}

// [state, words, reason]: state is one of ready, starting, failing, done, ending, idle
export function stateOf(x) {
  const { o } = x, s = o.status ?? {}, spec = o.spec ?? {};
  if (x.gone) return ["ending", "Deleted"];
  if (o.metadata.deletionTimestamp) return ["ending", "Being deleted"];
  switch (x.kind) {
    case "Pod": {
      const all = [...(s.initContainerStatuses ?? []), ...(s.containerStatuses ?? [])];
      const wait = all.map((c) => c.state?.waiting?.reason).find((r) => r && !/Creating|Initializing/.test(r));
      if (s.phase === "Succeeded") return ["done", "Completed"];
      if (s.phase === "Failed") return ["failing", s.reason || all.map((c) => c.state?.terminated?.reason).find((r) => r && r !== "Completed") || "Failed"];
      if (wait) return ["failing", wait];
      const died = all.find((c) => c.state?.terminated?.exitCode);
      if (died) return ["failing", died.state.terminated.reason || "Error"];
      if (lost(o)) return ["failing", "Its node doesn't answer"];
      if (s.phase === "Running" && s.containerStatuses?.every((c) => c.ready)) return ["ready", "Running"];
      if (unplaced(o)) return ["starting", "Waiting for a node"];
      return ["starting", s.phase === "Running" ? "Not ready yet" : "Starting"];
    }
    case "Deployment": case "ReplicaSet": case "StatefulSet": case "ReplicationController": case "DaemonSet": {
      const want = x.kind === "DaemonSet" ? s.desiredNumberScheduled ?? 1 : spec.replicas ?? 1, have = (x.kind === "DaemonSet" ? s.numberReady : s.readyReplicas) ?? 0;
      return [want === 0 && !have ? "idle" : have >= want ? "ready" : "starting", `${have} of ${want} ready`];
    }
    case "Job": {
      const on = (type) => s.conditions?.some((c) => c.type === type && c.status === "True");
      const n = `${s.succeeded ?? 0} of ${spec.completions ?? 1} done`;
      return on("Failed") ? ["failing", "Failed"] : on("Complete") ? ["done", n] : ["starting", n];
    }
    case "CronJob": return spec.suspend ? ["idle", "Suspended"] : ["ready", spec.schedule];
    case "PersistentVolumeClaim": case "PersistentVolume":
      return [["Bound", "Available"].includes(s.phase) ? "ready" : "starting", s.phase ?? "Pending"];
    case "Namespace": return [s.phase === "Terminating" ? "ending" : "ready", s.phase ?? "Active"];
    case "Node": {
      if (!s.conditions?.some((c) => c.type === "Ready" && c.status === "True")) return ["failing", "Not ready"];
      return stopped(x) ? ["starting", "Stopping"] : spec.unschedulable ? ["idle", "Takes no new pods"] : ["ready", "Ready"];
    }
    default: return ["", ""];
  }
}

export function ago(time) {
  const s = Math.max(0, Math.round((Date.now() - new Date(time)) / 1000));
  return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`;
}
export const cpu = (n) => { const m = n / 1e6; return m > 0 && m < 1 ? "<1m" : `${Math.round(m)}m`; };
export const mem = (n) => (n < 1024 * 1024 ? `${Math.round(n / 1024)} KiB` : `${(n / 2 ** 20).toFixed(n < 10 * 2 ** 20 ? 1 : 0)} MiB`);
export const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
export const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;
