// What was clicked, in words: what it is, what is wrong with it, what it belongs to,
// its logs and events, and what can be done with it.
import { ago, all, childrenOf, cluster, cpu, esc, exec, find, icon, inNs, isControl, labelsOf, matches, mem, nameOf, nsOf, onChange, ownerOf, podsOn, ref, stateOf, STOP, stopped, usageOf } from "./cluster.js";
import { heptagon, SHORT, usedBy } from "./diagram.js";

const WHAT = {
  Pod: "One or more containers that run together, with an address of their own.",
  Deployment: "Keeps a number of the same pods running, and replaces them step by step when they change.",
  ReplicaSet: "Keeps a number of the same pods running. A deployment makes one for each version.",
  StatefulSet: "Keeps pods running that each have a fixed name and storage of their own.",
  DaemonSet: "Runs one pod on every node.",
  Job: "Runs pods until enough of them have finished.",
  CronJob: "Starts a job at set times.",
  Service: "One address for a group of pods. What comes in goes to one that is ready.",
  Ingress: "Rules for web traffic from outside. No controller here acts on it.",
  ConfigMap: "Settings that pods read, as files or variables.",
  Secret: "Like a config map, for passwords and keys. What it holds is only in the YAML, below.",
  PersistentVolumeClaim: "Asks for storage that outlives a pod.",
  PersistentVolume: "A piece of storage. Here, a folder in this tab's memory.",
  Node: "A machine that pods run on. Here, all nodes are simulated: they share the one Linux in this tab, its CPU and its memory.",
  Namespace: "A part of the cluster with names of its own.",
  ServiceAccount: "Who a pod is, to the API server.",
};
const WAIT = 10; // evictAfter in ../../nodes.go
const table = (rows) => `<dl>${rows.filter(([, v]) => v !== undefined && v !== "" && v !== null).map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join("")}</dl>`;
const section = (title, body) => (body ? `<h4>${title}</h4>${body}` : "");
const chip = (x) => { const [state, words] = stateOf(x); return `<button type="button" class="chip" data-uid="${x.uid}" title="${esc(words)}"><i class="dot" data-state="${state}"></i><small>${esc(SHORT[x.kind] ?? x.kind)}</small>${esc(nameOf(x))}</button>`; };
const pairs = (o) => Object.entries(o ?? {}).map(([k, v]) => `<code>${esc(k)}=${esc(v)}</code>`).join(" ");
const word = (c) => /^[\w@%+=:,./-]+$/.test(c) ? c : `'${c.replaceAll("'", "'\\''")}'`;
export const spoken = (args) => ["kubectl", ...args].map(word).join(" ");

const statusOf = (pod, name) => [...(pod.o.status?.initContainerStatuses ?? []), ...(pod.o.status?.containerStatuses ?? [])].find((c) => c.name === name) ?? {};

// Why it isn't running, for someone who hasn't met it before
function problem(x) {
  if (x.kind === "Node" && stopped(x)) {
    return stateOf(x)[0] === "failing" ? `<p><b>It doesn't answer.</b> Its pods no longer count. After ${WAIT} seconds others take their place on another node, and they are only gone for good when it is back. (A real cluster waits 40 seconds, and then 5 minutes.)</p>`
      : "<p><b>It has just stopped.</b> The cluster hasn't noticed yet.</p>";
  }
  if (x.kind !== "Pod") {
    const sick = x.gone ? null : podsOf(x).find((p) => stateOf(p)[0] === "failing");
    return sick ? `<p><b>One of its pods has a problem.</b></p>${chip(sick)}` : "";
  }
  const out = [], machine = x.o.spec.nodeName && find("Node", "", x.o.spec.nodeName);
  if (machine && stateOf(machine)[0] === "failing") out.push(`<p><b>Its node doesn't answer,</b> so nobody knows how it is.${x.o.metadata.deletionTimestamp ? " It is to be deleted, which has to wait until the node is back." : ""}</p>${chip(machine)}`);
  for (const c of [...(x.o.spec.initContainers ?? []), ...x.o.spec.containers]) {
    const s = statusOf(x, c.name), wait = s.state?.waiting, end = s.state?.terminated ?? s.lastState?.terminated;
    if (/Image/.test(wait?.reason ?? "")) out.push(`<p><b>Its image can't be found:</b> <code>${esc(c.image)}</code>. This tab has no network, so the only image is <code>busybox:1.38.0</code>. Is the name right?</p>`);
    else if (/CrashLoop/.test(wait?.reason ?? "") || (end?.exitCode && stateOf(x)[0] === "failing")) {
      out.push(end?.reason === "OOMKilled" ? `<p><b>It used more memory than its limit</b> (<code>${esc(c.resources?.limits?.memory)}</code>), so it was ended.</p>`
        : `<p><b>Its program ended with exit code ${end?.exitCode ?? "?"}</b>${wait ? ", and is started again after a pause that grows each time" : ""}. Its log, below, may say why.</p>`);
    } else if (wait && !/Creating|Initializing/.test(wait.reason)) out.push(`<p><b>${esc(wait.reason)}</b> ${esc(wait.message)}</p>`);
  }
  const pending = x.o.status?.conditions?.find((c) => c.type === "PodScheduled" && c.status === "False");
  if (pending) out.push(`<p><b>It has no place to run:</b> ${esc(pending.message)}</p>`);
  return out.join("");
}

export function podsOf(x) {
  if (x.kind === "Service") return all().filter((p) => p.kind === "Pod" && nsOf(p) === nsOf(x) && matches(x.o.spec?.selector, labelsOf(p)));
  if (["ConfigMap", "Secret", "PersistentVolumeClaim"].includes(x.kind)) return all().filter((p) => p.kind === "Pod" && nsOf(p) === nsOf(x) && usedBy(p).some(([k, n]) => k === x.kind && n === nameOf(x)));
  if (x.kind === "Node") return podsOn(x);
  const own = childrenOf(x);
  return own.flatMap((y) => (y.kind === "Pod" ? [y] : podsOf(y)));
}

function facts(x) {
  const { spec = {}, status = {}, metadata: m } = x.o, u = cluster.usage?.pods[x.uid];
  const common = [["Namespace", x.namespaced && nsOf(x) !== "default" ? esc(nsOf(x)) : ""], ["Age", ago(m.creationTimestamp)]];
  const more = {
    Pod: () => [["Node", esc(spec.nodeName)], ["Address", esc(status.podIP)], ["Uses", u && `${cpu(u[0])} CPU, ${mem(u[1])}`], ["Restarts", String((status.containerStatuses ?? []).reduce((n, c) => n + (c.restartCount ?? 0), 0))]],
    Deployment: () => [["Update", `${esc(spec.strategy?.type ?? "RollingUpdate")}`], ["Version", esc(m.annotations?.["deployment.kubernetes.io/revision"])]],
    Service: () => [["Type", esc(spec.type ?? "ClusterIP")], ["Address", esc(spec.clusterIP)], ["Name", `<code>${esc(nameOf(x))}.${esc(nsOf(x))}.svc</code>`],
      ["Ports", (spec.ports ?? []).map((p) => `${p.port} → ${esc(p.targetPort ?? p.port)}${p.nodePort ? `, and ${p.nodePort} on every node` : ""}`).join("<br>")], ["Picks pods with", pairs(spec.selector)]],
    Job: () => [["At a time", spec.parallelism ?? 1], ["Failed", status.failed]],
    CronJob: () => [["Schedule", `<code>${esc(spec.schedule)}</code>`], ["Last start", status.lastScheduleTime && `${ago(status.lastScheduleTime)} ago`]],
    PersistentVolumeClaim: () => [["Asks for", esc(spec.resources?.requests?.storage)], ["Access", esc(spec.accessModes?.join(", "))]],
    PersistentVolume: () => [["Size", esc(spec.capacity?.storage)], ["When released", esc(spec.persistentVolumeReclaimPolicy)]],
    Node: () => {
      const n = usageOf(x);
      return [["Role", isControl(x) ? "Control plane: the API server and the controllers" : "Worker"], ["Uses", n && status.capacity && `${cpu(n[0])} of ${status.capacity.cpu} CPUs, ${mem(n[1])} of ${mem(parseInt(status.capacity.memory) * 1024)}`],
        ["Address", esc(status.addresses?.[0]?.address)], ["Pods get", `<code>${esc(spec.podCIDR)}</code>`], ["Taints", (spec.taints ?? []).map((t) => `<code>${esc(t.key)}${t.value ? `=${esc(t.value)}` : ""}:${esc(t.effect)}</code>`).join("<br>")],
        ["Linux", esc(status.nodeInfo?.kernelVersion)], ["Kubernetes", esc(status.nodeInfo?.kubeletVersion)]];
    },
  }[x.kind]?.() ?? [];
  const labels = pairs(m.labels);
  return table([...more, ...common, ["Labels", labels]]);
}

function containers(x) {
  if (x.kind !== "Pod") return "";
  return [...(x.o.spec.initContainers ?? []), ...x.o.spec.containers].map((c) => {
    const s = statusOf(x, c.name), [now] = Object.entries(s.state ?? {})[0] ?? ["waiting"], v = s.state?.[now] ?? {};
    const words = now === "running" ? `running for ${ago(v.startedAt)}` : now === "terminated" ? `ended with ${v.exitCode}` : v.reason ?? "waiting";
    const limits = Object.entries(c.resources?.limits ?? {}).map(([k, q]) => `${k} up to ${esc(q)}`).join(", ");
    return `<div class="container"><b>${esc(c.name)}</b> <small>${esc(words)}</small><div><code>${esc(c.image)}</code>${limits ? ` <small>${limits}</small>` : ""}</div>
      ${c.command || c.args ? `<code class="command">${esc([...(c.command ?? []), ...(c.args ?? [])].map(word).join(" "))}</code>` : ""}</div>`;
  }).join("");
}

function related(x) {
  const out = new Set(), owner = ownerOf(x);
  if (owner) out.add(owner);
  childrenOf(x).forEach((y) => out.add(y));
  if (x.kind === "Pod") {
    if (x.o.spec.nodeName) out.add(find("Node", "", x.o.spec.nodeName));
    for (const [kind, name] of usedBy(x)) out.add(find(kind, nsOf(x), name));
    for (const s of all()) if (s.kind === "Service" && nsOf(s) === nsOf(x) && matches(s.o.spec?.selector, labelsOf(x))) out.add(s);
  } else podsOf(x).slice(0, 30).forEach((p) => out.add(p));
  if (x.kind === "PersistentVolumeClaim") out.add(find("PersistentVolume", "", x.o.spec?.volumeName ?? "-"));
  if (x.kind === "PersistentVolume" && x.o.spec?.claimRef) out.add(find("PersistentVolumeClaim", x.o.spec.claimRef.namespace, x.o.spec.claimRef.name));
  out.delete(undefined);
  return out.size ? `<div class="chips">${[...out].map(chip).join("")}</div>` : "";
}

function data(x) {
  const keys = Object.entries(x.o.data ?? {});
  if (!keys.length || !["ConfigMap", "Secret"].includes(x.kind)) return "";
  return keys.map(([k, v]) => `<div class="container"><b>${esc(k)}</b>${x.kind === "Secret" ? " <small>hidden</small>" : `<pre>${esc(v)}</pre>`}</div>`).join("");
}

export const times = (o) => (o.count > 1 ? ` <small>×${Number(o.count)}</small>` : "");
export const eventTime = (e) => e.o.lastTimestamp ?? e.o.eventTime ?? e.o.metadata.creationTimestamp;
function events(x) {
  const own = all().filter((e) => e.kind === "Event" && e.o.involvedObject?.uid === x.uid).sort((a, b) => new Date(eventTime(b)) - new Date(eventTime(a))).slice(0, 12);
  return own.length ? `<ul class="events">${own.map(({ o }) => `<li class="${o.type === "Warning" ? "warning" : ""}"><time>${ago(eventTime({ o }))}</time><span><b>${esc(o.reason)}</b>${times(o)} ${esc(o.message)}</span></li>`).join("")}</ul>` : "";
}

const button = (id, name, label, args = null, extra = "") => `<button type="button" data-do="${id}" ${args ? `title="${esc(spoken(args))}"` : ""} ${extra}>${icon(name)}${label}</button>`;
const does = { // what each button runs
  more: (x) => ["scale", ref(x), `--replicas=${(x.o.spec.replicas ?? 1) + 1}`],
  fewer: (x) => ["scale", ref(x), `--replicas=${Math.max(0, (x.o.spec.replicas ?? 1) - 1)}`],
  restart: (x) => ["rollout", "restart", ref(x)],
  now: (x) => ["create", "job", `${nameOf(x).slice(0, 40)}-${Date.now().toString(36).slice(-5)}`, `--from=cronjob/${nameOf(x)}`],
  suspend: (x) => ["patch", ref(x), "-p", JSON.stringify({ spec: { suspend: !x.o.spec.suspend } })],
  delete: (x) => ["delete", ref(x), "--wait=false"],
  stop: (x) => ["annotate", ref(x), stopped(x) ? `${STOP}-` : `${STOP}=true`],
  cordon: (x) => [x.o.spec.unschedulable ? "uncordon" : "cordon", nameOf(x)],
  drain: (x) => ["drain", nameOf(x), "--ignore-daemonsets", "--delete-emptydir-data", "--force", "--timeout=20s"],
};
function actions(x) {
  if (x.gone) return "";
  const cmd = (id) => [...does[id](x), ...inNs(x)], out = [];
  if (["Deployment", "StatefulSet"].includes(x.kind)) {
    out.push(`<span class="stepper">${button("fewer", "minus", "", cmd("fewer"), 'aria-label="One pod fewer"')}<output>${x.o.spec.replicas ?? 1}</output>${button("more", "plus", "", cmd("more"), 'aria-label="One pod more"')}</span>`,
      button("restart", "refresh", "Restart", cmd("restart")));
  }
  if (x.kind === "CronJob") out.push(button("now", "player-play", "Run now", cmd("now")), button("suspend", x.o.spec.suspend ? "player-play" : "player-pause", x.o.spec.suspend ? "Resume" : "Suspend", cmd("suspend")));
  if (x.kind === "Service" && (x.o.spec.ports ?? []).some((p) => (p.protocol ?? "TCP") === "TCP")) out.push(button("ask", "world", "Ask for its page"));
  if (x.kind === "Pod" && x.o.status?.containerStatuses?.some((c) => c.state?.running)) out.push(button("shell", "terminal-2", "Shell"));
  if (x.kind === "Node") {
    if (nameOf(x) !== "controlplane") out.push(button("stop", stopped(x) ? "player-play" : "player-stop", stopped(x) ? "Start it again" : "Stop it", cmd("stop")));
    out.push(button("cordon", x.o.spec.unschedulable ? "player-play" : "player-pause", x.o.spec.unschedulable ? "Allow new pods" : "No new pods", cmd("cordon")));
    if (!stopped(x)) out.push(button("drain", "arrow-bar-right", "Move its pods away", cmd("drain")));
  }
  if (x.kind !== "Node" || nameOf(x) !== "controlplane") out.push(button("delete", "trash", "Delete", cmd("delete"), 'class="danger"'));
  return out.join("");
}

export function setUpDetails(box, { run, toast, showTerminal, open, closed }) {
  box.innerHTML = `<header><div class="d-title"></div>
      <button type="button" class="icon-button" data-do="close" aria-label="Close" title="Close (Esc)">${icon("x")}</button></header>
    <div class="d-body" tabindex="-1"><p class="d-what hint"></p><div class="d-actions"></div><div class="d-problem problem"></div><div class="d-answers"></div>
      <div class="d-main"></div>
      <div class="d-logs" hidden><h4>Log <select aria-label="Container"></select></h4><pre tabindex="0"></pre></div>
      <div class="d-events"></div>
      <details class="d-yaml"><summary>YAML</summary><pre></pre></details></div>`;
  const $ = (s) => box.querySelector(s);
  let x = null, sure = 0, answers = [], container = "";
  const put = (el, html) => { if (el.last !== html) { el.innerHTML = el.last = html; } el.hidden = !html; };

  function draw() {
    if (!x) return;
    const [state, words] = stateOf(x);
    put($(".d-title"), `${heptagon(SHORT[x.kind] ?? "", state)}<div><small>${esc(x.kind)}</small><h3>${esc(nameOf(x))}</h3></div>${words ? `<span class="state" data-state="${state}">${esc(words)}</span>` : ""}`);
    $(".d-body").classList.toggle("failing", state === "failing"); // its log comes first
    put($(".d-what"), x.gone ? "It is gone from the cluster. This is how it was." : esc(WHAT[x.kind] ?? ""));
    const at = box.contains(document.activeElement) && document.activeElement.dataset.do;
    put($(".d-actions"), actions(x));
    if (at && !box.contains(document.activeElement)) $(`[data-do="${at}"]`)?.focus();
    put($(".d-problem"), x.gone ? "" : problem(x));
    put($(".d-main"), facts(x) + section(x.kind === "Node" ? "Its pods" : "Belongs together", related(x)) + section(x.kind === "Pod" ? "Containers" : "", containers(x)) + section(x.kind === "ConfigMap" || x.kind === "Secret" ? "What it holds" : "", data(x)));
    put($(".d-events"), section("Events", events(x)));
    put($(".d-answers"), answers.length ? section("Answers", `<ul class="answers">${answers.map((a) => `<li>${esc(a)}</li>`).join("")}</ul>`) : "");
  }

  async function logs() {
    const what = x;
    if (what?.kind !== "Pod") return;
    const s = statusOf(what, container);
    const crashed = s.state?.waiting && s.lastState?.terminated; // between two tries: that of the last one
    const path = `${what.path}/namespaces/${nsOf(what)}/pods/${nameOf(what)}/log?tailLines=200&container=${encodeURIComponent(container)}${crashed ? "&previous=true" : ""}`;
    const text = await exec("api", ["GET", path]).catch(() => null);
    if (x !== what || text === null) return; // it has none yet, or no longer
    const pre = $(".d-logs pre"), end = pre.scrollTop + pre.clientHeight > pre.scrollHeight - 20;
    if (pre.last === text) return;
    pre.textContent = (pre.last = text) || "It has written nothing.";
    if (end) pre.scrollTop = pre.scrollHeight;
  }
  let asking = false;
  setInterval(async () => {
    if (!x || x.gone || asking || document.hidden || !box.offsetParent) return;
    asking = true;
    await logs().finally(() => { asking = false; });
  }, 2000);

  async function yaml() {
    const what = x, pre = $(".d-yaml pre");
    if (!$(".d-yaml").open || !what) return;
    pre.textContent = "…";
    const text = await exec("kubectl", ["get", ref(what), ...inNs(what), "-o", "yaml"]).catch((err) => err.message);
    if (what !== x) return;
    const { colored } = await import("./examples.js");
    pre.replaceChildren(colored(text));
  }
  $(".d-yaml").ontoggle = yaml;

  async function act(id, el) {
    const what = x;
    if (id === "close") return close();
    if (id === "shell") {
      showTerminal();
      return run(spoken(["exec", "-it", nameOf(what), ...inNs(what), "--", "sh"]));
    }
    if (id === "ask") {
      const port = what.o.spec.ports.find((p) => (p.protocol ?? "TCP") === "TCP");
      const url = `http://${what.o.spec.clusterIP}:${port.port}/`, began = performance.now();
      el.disabled = true;
      const text = await exec("curl", ["-sS", "--max-time", "5", url]).catch((err) => err.message);
      el.disabled = false;
      if (what !== x) return;
      answers = [`${text.trim().slice(0, 400) || "(nothing)"}  (${Math.round(performance.now() - began)} ms)`, ...answers].slice(0, 8);
      return draw();
    }
    if (id === "delete" && Date.now() - sure > 4000) { // twice, to be sure
      sure = Date.now();
      el.lastChild.data = "Really delete?";
      setTimeout(() => { if (el.isConnected) el.lastChild.data = "Delete"; }, 4000);
      return;
    }
    sure = 0;
    const args = [...does[id](what), ...inNs(what)];
    el.disabled = true;
    try {
      await exec("kubectl", args);
      toast(spoken(args), 4);
    } catch (err) {
      toast(err.message);
    }
    el.disabled = false;
  }
  box.addEventListener("click", (e) => {
    const el = e.target.closest("[data-do]");
    if (el) act(el.dataset.do, el).catch(console.error);
  });
  $("select").onchange = () => {
    container = $("select").value;
    $(".d-logs pre").textContent = $(".d-logs pre").last = "";
    logs();
  };

  function close() {
    x = null;
    closed();
    box.hidden = true;
  }
  onChange(() => { if (x && !document.hidden) draw(); });
  return {
    close,
    open(to) {
      x = to;
      answers = [];
      sure = 0;
      box.hidden = false;
      const pod = x.kind === "Pod", names = pod ? [...x.o.spec.containers, ...(x.o.spec.initContainers ?? [])].map((c) => c.name) : [];
      $(".d-logs").hidden = !pod;
      container = names[0];
      $("select").replaceChildren(...names.map((n) => new Option(n)));
      $("select").hidden = names.length < 2;
      $(".d-logs pre").textContent = $(".d-logs pre").last = "";
      $(".d-yaml").open = false;
      draw();
      $(".d-body").scrollTop = 0;
      logs();
    },
  };
}
