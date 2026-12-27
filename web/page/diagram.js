// The Diagram tab: what is in the cluster and how it hangs together, and under it,
// whatever was clicked.
import { all, allNodes, childrenOf, cluster, cpu, esc, exec, find, icon, isControl, isSystem, labelsOf, matches, mem, nameOf, nsOf, onChange, ownerOf, podsOn, stateOf, STOP, stopped, usageOf } from "./cluster.js";
import { setUpDetails } from "./details.js";
import { starters } from "./examples.js";

export const SHORT = {
  Pod: "pod", Deployment: "deploy", ReplicaSet: "rs", StatefulSet: "sts", DaemonSet: "ds", Job: "job", CronJob: "cron", Service: "svc", Ingress: "ing",
  ConfigMap: "cm", Secret: "secret", PersistentVolumeClaim: "pvc", PersistentVolume: "pv", HorizontalPodAutoscaler: "hpa", ServiceAccount: "sa",
  Namespace: "ns", Node: "node", Role: "role", RoleBinding: "rb", ClusterRole: "c.role", ClusterRoleBinding: "crb", StorageClass: "sc",
  CustomResourceDefinition: "crd", ReplicationController: "rc", NetworkPolicy: "netpol", PodDisruptionBudget: "pdb",
};
const short = (kind) => SHORT[kind] ?? kind.replace(/[a-z]/g, "").toLowerCase().slice(0, 4);
const LEVEL = { HorizontalPodAutoscaler: 0, Ingress: 0, CronJob: 0, Deployment: 0, Service: 1, ReplicaSet: 1, ReplicationController: 1, StatefulSet: 1, DaemonSet: 1, Job: 1, ConfigMap: 3, Secret: 3, PersistentVolumeClaim: 3, PersistentVolume: 4 };
const MARK = { ready: "✓", starting: "…", failing: "!", done: "✓", ending: "×", idle: "–" };
export const heptagon = (text, state = "") => `<span class="hept" data-state="${state}"><svg viewBox="0 0 100 100" aria-hidden="true"><path d="M50 4 86 21 95 60 70 92H30L5 60 14 21Z"/></svg><b${text.length > 3 ? ' class="long"' : ""}>${esc(text)}</b></span>`;

// What a pod uses: [kind, name]
export function usedBy(pod) {
  const s = pod.o.spec ?? {}, out = [];
  for (const v of s.volumes ?? []) {
    if (v.configMap) out.push(["ConfigMap", v.configMap.name]);
    if (v.secret) out.push(["Secret", v.secret.secretName]);
    if (v.persistentVolumeClaim) out.push(["PersistentVolumeClaim", v.persistentVolumeClaim.claimName]);
    for (const p of v.projected?.sources ?? []) if (p.configMap && p.configMap.name !== "kube-root-ca.crt") out.push(["ConfigMap", p.configMap.name]);
  }
  for (const c of [...(s.initContainers ?? []), ...(s.containers ?? [])]) {
    for (const e of c.envFrom ?? []) out.push(e.configMapRef ? ["ConfigMap", e.configMapRef.name] : ["Secret", e.secretRef?.name]);
    for (const e of c.env ?? []) {
      if (e.valueFrom?.configMapKeyRef) out.push(["ConfigMap", e.valueFrom.configMapKeyRef.name]);
      if (e.valueFrom?.secretKeyRef) out.push(["Secret", e.valueFrom.secretKeyRef.name]);
    }
  }
  return out;
}

// The objects, in groups of those that have to do with each other
function groups(system) {
  const show = all().filter((x) => (x.kind === "Pod" || x.kind in LEVEL) && (system || !isSystem(x)));
  const here = new Set(show.map((x) => x.uid)), parent = new Map(), edges = new Map();
  const top = (id) => { while (parent.has(id)) id = parent.get(id); return id; };
  const join = (a, b) => { const [x, y] = [top(a), top(b)]; if (x !== y) parent.set(y, x); };
  const boxOf = new Map(); // pod -> its box: that of its controller, or its own
  const link = (a, b, kind = "") => {
    if (!b || !here.has(a.uid) || !here.has(b.uid)) return;
    join(a.uid, b.uid);
    const [from, to] = [boxOf.get(a.uid) ?? a.uid, boxOf.get(b.uid) ?? b.uid];
    edges.set(`${from} ${to}`, { from, to, kind });
  };
  const pods = show.filter((x) => x.kind === "Pod");
  for (const p of pods) boxOf.set(p.uid, `pods-${p.o.metadata.ownerReferences?.find((r) => r.controller)?.uid ?? p.uid}`);
  for (const x of show) {
    const owner = ownerOf(x);
    if (owner) link(owner, x);
    if (x.kind === "Pod") for (const [kind, name] of usedBy(x)) link(x, find(kind, nsOf(x), name), "uses");
    if (x.kind === "Service") {
      for (const y of show) {
        if (nsOf(y) !== nsOf(x)) continue;
        if (y.kind === "Pod" && matches(x.o.spec?.selector, labelsOf(y))) link(x, y, "traffic");
        else if (y.o.spec?.template && matches(x.o.spec?.selector, y.o.spec.template.metadata?.labels)) join(x.uid, y.uid); // also with no pods
      }
    }
    if (x.kind === "Ingress") for (const r of x.o.spec?.rules ?? []) for (const p of r.http?.paths ?? []) link(x, find("Service", nsOf(x), p.backend?.service?.name), "traffic");
    if (x.kind === "PersistentVolumeClaim" && x.o.spec?.volumeName) link(x, find("PersistentVolume", "", x.o.spec.volumeName));
    if (x.kind === "HorizontalPodAutoscaler") link(x, find(x.o.spec?.scaleTargetRef?.kind, nsOf(x), x.o.spec?.scaleTargetRef?.name));
  }
  // the replica sets of a deployment's earlier versions stay, empty: they are in its details
  const old = (x) => x.kind === "ReplicaSet" && !x.o.spec?.replicas && !x.o.status?.replicas && ownerOf(x) &&
    childrenOf(ownerOf(x)).some((y) => y !== x && y.o.spec?.replicas);
  const out = new Map();
  for (const x of show) {
    if (old(x)) continue;
    const id = top(x.uid);
    if (!out.has(id)) out.set(id, { id, ns: nsOf(x), since: Infinity, levels: [[], [], [], [], []], boxes: new Map(), size: 0 });
    const g = out.get(id);
    g.size++;
    g.ns ||= nsOf(x);
    g.since = Math.min(g.since, new Date(x.o.metadata.creationTimestamp));
    if (x.kind !== "Pod") g.levels[LEVEL[x.kind]].push(x);
    else {
      const box = boxOf.get(x.uid);
      if (!g.boxes.has(box)) g.boxes.set(box, []);
      g.boxes.get(box).push(x);
    }
  }
  const list = [...out.values()].sort((a, b) => a.since - b.since || a.id.localeCompare(b.id));
  for (const g of list) for (const l of g.levels) l.sort((a, b) => (b.kind === "Service") - (a.kind === "Service") || nameOf(a).localeCompare(nameOf(b)));
  for (const g of list) g.edges = [...edges.values()].filter((e) => top(e.from.replace(/^pods-/, "")) === g.id ||
    [...g.boxes.keys()].includes(e.from));
  return { apps: list.filter((g) => g.size > 1 || g.boxes.size), others: list.filter((g) => g.size === 1 && !g.boxes.size).map((g) => g.levels.flat()[0]) };
}

function about(x) { // the second line of a node
  const { spec = {} } = x.o;
  if (x.kind === "Service") return (spec.ports ?? []).map((p) => `:${p.nodePort ?? p.port}`).join(" ") + (spec.type === "NodePort" ? " open to you" : " inside");
  if (x.kind === "ConfigMap" || x.kind === "Secret") { const n = Object.keys(x.o.data ?? {}).length; return `${n} ${n === 1 ? "key" : "keys"}`; }
  if (x.kind === "PersistentVolumeClaim") return `${stateOf(x)[1]}, ${spec.resources?.requests?.storage ?? ""}`;
  return stateOf(x)[1];
}

export function setUpDiagram(view, { run, visible, toast, showTerminal }) {
  view.innerHTML = `
    <div class="tool-row">
      <div class="segments" role="group" aria-label="Show as">
        <button type="button" data-as="map" aria-pressed="true">Map</button><button type="button" data-as="nodes" aria-pressed="false">Nodes</button><button type="button" data-as="list" aria-pressed="false">List</button>
      </div>
      <span class="node-line"></span>
      <label class="check"><input type="checkbox"> System</label>
    </div>
    <div class="map-area"><div class="map-empty"></div><div class="apps"></div><div class="others"></div></div>
    <div class="nodes-area" hidden></div>
    <div class="list-area" hidden></div>
    <section class="details" aria-label="Details" hidden></section>`;
  const $ = (s) => view.querySelector(s);
  const apps = $(".apps"), others = $(".others"), list = $(".list-area"), machines = $(".nodes-area"), empty = $(".map-empty"), system = $(".check input");
  let as = "map", selected = null, shape = "";
  const nodes = new Map(); // uid -> element, kept so that they needn't be drawn again
  const details = setUpDetails($(".details"), { run, toast, showTerminal, open: (uid) => open(uid), closed: () => {
    const last = selected, inside = $(".details").contains(document.activeElement) || document.activeElement === document.body;
    select(null);
    if (inside && last) view.querySelector(`.map-area:not([hidden]) [data-uid="${last}"], .nodes-area:not([hidden]) [data-uid="${last}"], .list-area:not([hidden]) [data-uid="${last}"]`)?.focus({ preventScroll: true });
  } });

  function select(uid) {
    selected = uid;
    for (const el of view.querySelectorAll("[data-uid]")) el.classList.toggle("selected", el.dataset.uid === uid);
    view.classList.toggle("with-details", uid !== null);
    requestAnimationFrame(wires);
  }
  function open(uid) {
    const x = cluster.objects.get(uid);
    if (!x) return toast("That is gone from the cluster.");
    select(uid);
    details.open(x);
    requestAnimationFrame(() => view.querySelector(`.apps [data-uid="${uid}"], .others [data-uid="${uid}"], .nodes-area [data-uid="${uid}"]`)?.scrollIntoView({ block: "nearest" }));
  }
  view.addEventListener("click", (e) => {
    const el = e.target.closest("[data-uid]");
    if (el) {
      if (el.dataset.uid === selected && el.closest(".map-area, .nodes-area")) details.close();
      else {
        open(el.dataset.uid);
        if (e.detail === 0) view.querySelector(".d-body").focus(); // with the keyboard: go on there
      }
    }
    const power = e.target.closest("[data-power]"), more = e.target.closest("[data-add]");
    if (power) {
      const x = cluster.objects.get(power.dataset.power), args = ["annotate", "node", nameOf(x), stopped(x) ? `${STOP}-` : `${STOP}=true`];
      power.disabled = true;
      exec("kubectl", args).then(() => toast(`kubectl ${args.join(" ")}`, 4), (err) => toast(err.message)).finally(() => { power.disabled = false; });
    }
    if (more) {
      let n = 1;
      while (find("Node", "", `worker-${n}`)) n++;
      more.disabled = true;
      exec("sh", ["-c", `echo '${JSON.stringify({ apiVersion: "v1", kind: "Node", metadata: { name: `worker-${n}` } })}' | kubectl create -f -`])
        .then(() => toast(`worker-${n} is there. New pods can go to it.`, 4), (err) => toast(err.message)).finally(() => { more.disabled = false; });
    }
    const command = e.target.closest("[data-run]");
    if (command) run(command.dataset.run, "see" in command.dataset);
    const to = e.target.closest("[data-as]");
    if (!to) return;
    as = to.dataset.as;
    for (const b of view.querySelectorAll("[data-as]")) b.setAttribute("aria-pressed", String(b === to));
    draw();
  });
  view.addEventListener("keydown", (e) => { if (e.key === "Escape" && selected) details.close(); });
  system.onchange = () => draw();

  function node(x) {
    let el = nodes.get(x.uid);
    if (!el) {
      el = document.createElement("button");
      el.type = "button";
      el.dataset.uid = x.uid;
      el.className = x.kind === "Pod" ? "pod" : "node";
      if (cluster.synced && Date.now() - x.since < 2000) el.classList.add("arriving");
      el.onanimationend = () => el.classList.remove("arriving"); // else it arrives again whenever it moves
      nodes.set(x.uid, el);
    }
    const [state, words] = stateOf(x);
    const html = x.kind === "Pod"
      ? `${heptagon(MARK[state] ?? "", state)}<small>${esc(nameOf(x).split("-").at(-1).slice(-5))}</small>`
      : `${heptagon(short(x.kind), state)}<span><b>${esc(nameOf(x))}</b><small>${esc(about(x))}</small></span>`;
    if (el.last !== html) el.innerHTML = el.last = html;
    el.title = `${x.kind} ${nameOf(x)}${words ? `: ${words}` : ""}`;
    el.setAttribute("aria-label", el.title);
    el.classList.toggle("selected", x.uid === selected);
    return el;
  }
  const div = (name, ...children) => { const el = document.createElement("div"); el.className = name; el.append(...children); return el; };

  let drawn = [];
  function draw() {
    if (!visible()) return;
    const u = cluster.usage, room = parseInt(allNodes()[0]?.o.status?.capacity?.memory) * 1024;
    $(".node-line").innerHTML = u && room ? `<small>${cpu(u.node[0])} CPU, ${mem(u.node[1])} of ${mem(room)}</small>` : "";
    $(".map-area").hidden = as !== "map";
    list.hidden = as !== "list";
    machines.hidden = as !== "nodes";
    if (as === "list") return drawList();
    if (as === "nodes") return drawNodes();
    const g = groups(system.checked);
    drawn = g.apps;
    empty.hidden = g.apps.length + g.others.length > 0;
    if (!empty.hidden) {
      const html = cluster.synced
        ? `<p><b>Nothing runs here yet</b>Start something, and watch it appear.</p>${starters()}`
        : "<p><b>The cluster is on its way</b>What is in it shows here, and changes as it does.</p>";
      if (empty.last !== html) empty.innerHTML = empty.last = html;
    }
    // Its boxes are only laid out again if something came or went
    const now = JSON.stringify([g.apps.map((a) => [a.id, a.levels.map((l) => l.map((x) => x.uid)), [...a.boxes].map(([b, ps]) => [b, ps.map((p) => p.uid)])]), g.others.map((x) => x.uid)]);
    if (now === shape) {
      for (const a of g.apps) [...a.levels.flat(), ...[...a.boxes.values()].flat()].forEach(node);
      g.others.forEach(node);
    } else {
      shape = now;
      const focus = view.contains(document.activeElement) && document.activeElement.dataset.uid;
      apps.replaceChildren(...g.apps.map((a) => {
        const rows = a.levels.map((l, i) => (i === 2 ? [...a.boxes].map(([id, ps]) => {
          const box = div("pods", ...ps.map(node));
          box.dataset.box = id;
          return box;
        }) : l.map((x) => { const el = node(x); el.dataset.box = x.uid; return el; }))).filter((r) => r.length);
        const app = div("app", ...rows.map((r) => div(r.length === 2 ? "row pair" : "row", ...r))); // two stay side by side, for their lines
        app.dataset.app = a.id;
        if (a.ns && a.ns !== "default") app.prepend(div("ns", a.ns));
        app.prepend(document.createElementNS("http://www.w3.org/2000/svg", "svg"));
        return app;
      }));
      others.replaceChildren(...(g.others.length ? [div("others-title", "On their own"), div("row", ...g.others.map(node))] : []));
      for (const uid of nodes.keys()) if (!cluster.objects.has(uid)) nodes.delete(uid);
      if (focus) nodes.get(focus)?.focus({ preventScroll: true });
      watcher.disconnect();
      for (const app of apps.children) watcher.observe(app);
    }
    for (const box of apps.querySelectorAll(".pods")) box.dataset.label = box.children.length === 1 ? "1 pod" : `${box.children.length} pods`;
    wires();
  }
  const watcher = new ResizeObserver(() => wires());

  function wires() {
    for (const a of drawn) {
      const app = [...apps.children].find((el) => el.dataset.app === a.id);
      if (!app) continue;
      const svg = app.firstChild;
      const at = (id) => { // where it is laid out, whatever moves it for now
        const el = app.querySelector(`[data-box="${id}"]`), row = el?.parentElement;
        return el && { left: row.offsetLeft + el.offsetLeft, top: row.offsetTop + el.offsetTop, width: el.offsetWidth, height: el.offsetHeight };
      };
      const html = a.edges.map(({ from, to, kind }) => {
        const [p, q] = [at(from), at(to)];
        if (!p || !q || !p.width) return "";
        const x1 = p.left + p.width / 2, y1 = p.top + p.height, y2 = q.top;
        // straight down where the two are above each other
        const [lo, hi] = [q.left + 14, q.left + q.width - 14], x2 = lo < hi ? Math.min(hi, Math.max(lo, x1)) : (lo + hi) / 2;
        const bend = (y2 - y1) / 2;
        return `<path class="${kind}" d="M${x1.toFixed(1)} ${y1.toFixed(1)}C${x1.toFixed(1)} ${(y1 + bend).toFixed(1)} ${x2.toFixed(1)} ${(y2 - bend).toFixed(1)} ${x2.toFixed(1)} ${(y2 - 1).toFixed(1)}"/>`;
      }).join("");
      if (svg.last !== html) svg.innerHTML = svg.last = html;
    }
  }

  // Which pod is on which node
  const app = (x) => { let y = x; for (let o; (o = ownerOf(y));) y = o; return nameOf(y); };
  function drawNodes() {
    const chip = (p) => {
      const [state, words] = stateOf(p);
      return `<button type="button" class="pod${p.uid === selected ? " selected" : ""}" data-uid="${p.uid}" title="${esc(`Pod ${nameOf(p)}: ${words}`)}" aria-label="${esc(`Pod ${nameOf(p)}: ${words}`)}">${heptagon(MARK[state] ?? "", state)}<small>${esc(app(p))}</small></button>`;
    };
    const order = (ps) => ps.filter((p) => system.checked || !isSystem(p)).filter((p) => stateOf(p)[0] !== "done").sort((a, b) => app(a).localeCompare(app(b)) || nameOf(a).localeCompare(nameOf(b)));
    const homeless = order(all().filter((p) => p.kind === "Pod" && !p.o.spec.nodeName));
    const html = `${homeless.length ? `<section class="machine homeless"><header><span><b>Waiting for a node</b><small>Click one to see why none suits it</small></span></header><div class="on">${homeless.map(chip).join("")}</div></section>` : ""}
      ${allNodes().map((x) => {
        const [state, words] = stateOf(x), use = usageOf(x), ps = order(podsOn(x)), off = stopped(x);
        return `<section class="machine" data-state="${state}"><header>
          <button type="button" class="node${x.uid === selected ? " selected" : ""}" data-uid="${x.uid}">${heptagon("node", state)}<span><b>${esc(nameOf(x))}</b><small>${esc(words)}</small></span></button>
          ${nameOf(x) === "controlplane" ? "" : `<button type="button" class="power" data-power="${x.uid}" aria-label="${off ? "Start" : "Stop"} ${esc(nameOf(x))}">${icon(off ? "player-play" : "player-stop")}${off ? "Start" : "Stop"}</button>`}</header>
          <div class="on">${ps.map(chip).join("") || `<p class="hint">${isControl(x) && x.o.spec.taints?.length ? "Runs the API server, and keeps ordinary pods away." : "No pods."}</p>`}</div>
          <footer>${use ? `${cpu(use[0])} CPU, ${mem(use[1])}` : ""}</footer></section>`;
      }).join("")}
      <div class="nodes-end"><button type="button" data-add>${icon("plus")}Add a node</button><p class="hint">Stop a node to see its pods move. The nodes are simulated: they share the one Linux in this tab.</p></div>`;
    if (machines.last === html) return;
    const at = machines.contains(document.activeElement) && { ...document.activeElement.dataset }, top = machines.scrollTop;
    machines.innerHTML = machines.last = html;
    machines.scrollTop = top;
    if (at) machines.querySelector(at.uid ? `[data-uid="${at.uid}"]` : at.power ? `[data-power="${at.power}"]` : "[data-add]")?.focus({ preventScroll: true });
  }

  const folded = new Set();
  function drawList() {
    const kinds = new Map();
    for (const x of all()) {
      if (x.kind === "Event" || (!system.checked && isSystem(x) && x.kind !== "Node")) continue;
      if (!kinds.has(x.kind)) kinds.set(x.kind, []);
      kinds.get(x.kind).push(x);
    }
    const order = ["Node", "Deployment", "StatefulSet", "DaemonSet", "ReplicaSet", "CronJob", "Job", "Pod", "Service", "Ingress", "ConfigMap", "Secret", "PersistentVolumeClaim", "PersistentVolume"];
    const rank = (k) => (order.indexOf(k) + 1 || 99);
    const html = [...kinds].sort(([a], [b]) => rank(a) - rank(b) || a.localeCompare(b)).map(([kind, xs]) => `
      <details data-kind="${esc(kind)}" ${folded.has(kind) ? "" : "open"}><summary>${esc(kind)} <small>${xs.length}</small></summary>
      ${xs.sort((a, b) => nsOf(a).localeCompare(nsOf(b)) || nameOf(a).localeCompare(nameOf(b))).map((x) => {
        const [state, words] = stateOf(x);
        return `<button type="button" class="line${x.uid === selected ? " selected" : ""}" data-uid="${x.uid}"><i class="dot" data-state="${state}"></i><b>${esc(nameOf(x))}</b>
          <small>${esc([nsOf(x) !== "default" && nsOf(x), words || about(x)].filter(Boolean).join(", "))}</small></button>`;
      }).join("")}</details>`).join("");
    if (list.last === html) return;
    const focus = list.contains(document.activeElement) && document.activeElement.dataset.uid;
    list.innerHTML = list.last = html;
    for (const d of list.querySelectorAll("details")) d.ontoggle = () => folded[d.open ? "delete" : "add"](d.dataset.kind);
    if (focus) list.querySelector(`[data-uid="${focus}"]`)?.focus({ preventScroll: true });
  }

  onChange((what) => { if (what.has("objects") || what.has("usage")) draw(); });
  document.addEventListener("viewchange", () => requestAnimationFrame(draw));
  draw();
  return { open, close: () => details.close(), draw };
}
