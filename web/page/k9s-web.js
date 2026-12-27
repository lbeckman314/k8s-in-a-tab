// The web view of the K9s tab: tables of any kind of resource, with K9s' keys. The tables
// come from the Kubernetes API itself, as kubectl's do, so it knows no kind by heart.
import { ago, cluster, cpu, esc, exec, icon, inNs, mem, nameOf, nsOf, onChange, ref, stateOf } from "./cluster.js";
import { podsOf, spoken } from "./details.js";
import { colored } from "./examples.js";

const CURL = ["-sS", "--fail-with-body", "--max-time", "10", "-K", "/home/user/.kube/curlrc", "-H", "Accept: application/json;as=Table;v=v1;g=meta.k8s.io,application/json"];
const HELP = [["↑ ↓, j k", "Choose a row"], ["Enter", "Open: its pods, or a pod's log"], ["Esc", "Back"], ["l", "Logs"], ["d", "Describe"], ["y", "YAML"], ["s", "Shell in a pod"],
  [":", "Go to a kind, such as :svc, or :pods kube-system"], ["/", "Filter"], ["0", "All namespaces"], ["Ctrl-D, twice", "Delete"], ["?", "These keys"]];
const FIRST = ["pods", "deployments", "statefulsets", "daemonsets", "jobs", "cronjobs", "services", "nodes", "configmaps", "secrets", "persistentvolumeclaims", "events", "namespaces"];

export function setUpK9sWeb(view, { run, toast, showTerminal, visible }) {
  view.innerHTML = `<form class="kw-go" hidden><span aria-hidden="true">:</span><input aria-label="Go to a kind of resource" placeholder="pods, deploy, svc, nodes…" list="kw-kinds" autocapitalize="off" autocorrect="off" spellcheck="false" autocomplete="off"><datalist id="kw-kinds"></datalist></form>
    <div class="kw-bar"><select class="kw-kind" aria-label="Kind"></select><select class="kw-ns" aria-label="Namespace"></select>
      <input class="kw-filter" type="search" placeholder="Filter" aria-label="Filter" autocapitalize="off" spellcheck="false"></div>
    <p class="kw-path"></p><div class="kw-body" tabindex="0"></div>`;
  const $ = (s) => view.querySelector(s), body = $(".kw-body"), go = $(".kw-go"), goTo = go.querySelector("input");
  let kinds = []; // { name, short, path, namespaced, kind }
  let ns = "default", stack = [], table = null, wrong = "", sort = null, sure = null, turn = 0;
  const top = () => stack.at(-1);

  async function learn() {
    const text = await exec("kubectl", ["api-resources", "--verbs=list", "--no-headers"]);
    kinds = text.trim().split("\n").map((line) => {
      const w = line.trim().split(/\s+/), [version, namespaced, kind] = w.slice(-3);
      return { name: w[0], short: w.length > 4 ? w[1].split(",") : [], kind, namespaced: namespaced === "true", path: version.includes("/") ? `/apis/${version}` : `/api/${version}` };
    });
    const rank = (k) => (FIRST.indexOf(k.name) + 1 || 99);
    kinds.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
    $(".kw-kind").replaceChildren(...kinds.map((k, i) => new Option(k.name, i)));
    $("datalist").replaceChildren(...kinds.map((k) => new Option(k.short.join(", "), k.name)));
  }
  const kindOf = (word) => kinds.find((k) => k.name === word || k.short.includes(word) || k.kind.toLowerCase() === word);

  // The rows of the table that are to be seen, each with its object
  function rows() {
    const screen = top(), only = screen.of && new Set(podsOf(cluster.objects.get(screen.of.uid) ?? screen.of).map((p) => p.uid)), want = screen.filter.toLowerCase();
    const out = table.rows.map((r) => ({ meta: r.object.metadata, cells: r.cells, x: cluster.objects.get(r.object.metadata.uid) }))
      .filter((r) => (!only || only.has(r.meta.uid)) && (!want || r.cells.join(" ").toLowerCase().includes(want)));
    if (sort) {
      const value = (r) => (sort.name === "Age" ? -new Date(r.meta.creationTimestamp) : r.cells[sort.i] ?? "");
      out.sort((a, b) => sort.by * String(value(a)).localeCompare(String(value(b)), "en", { numeric: true }));
    }
    return out;
  }
  function draw() {
    const screen = top();
    if (!screen || !visible()) return;
    view.dataset.screen = screen.text === undefined ? "table" : "text";
    $(".kw-path").hidden = stack.length < 2;
    $(".kw-path").innerHTML = stack.map((s, i) => `<button type="button" data-back="${i}"${s === screen ? ' aria-current="true"' : ""}>${esc(s.title)}</button>`).join(icon("chevron-right"));
    if (screen.text !== undefined) return;
    $(".kw-kind").value = kinds.indexOf(screen.kind);
    const spaces = [...cluster.objects.values()].filter((x) => x.kind === "Namespace").map(nameOf).sort();
    const options = `<option value="">All namespaces</option>${spaces.map((n) => `<option>${esc(n)}</option>`).join("")}`;
    if ($(".kw-ns").last !== options) $(".kw-ns").innerHTML = $(".kw-ns").last = options;
    $(".kw-ns").value = ns;
    $(".kw-ns").hidden = !screen.kind.namespaced;
    if ($(".kw-filter").value !== screen.filter) $(".kw-filter").value = screen.filter;
    if (wrong || !table) return void (body.innerHTML = body.last = `<p class="kw-none">${esc(wrong || "Asking the cluster…")}</p>`);
    const list = rows(), wide = body.clientWidth > 760, everywhere = !ns && screen.kind.namespaced;
    if (!list.some((r) => r.meta.uid === screen.at)) screen.at = list[Math.min(screen.row ?? 0, list.length - 1)]?.meta.uid; // the next one, when it went
    screen.row = list.findIndex((r) => r.meta.uid === screen.at);
    const columns = table.columnDefinitions.map((c, i) => ({ ...c, i })).filter((c) => !c.priority || wide);
    const use = screen.kind.name === "pods" && cluster.usage;
    const cell = (r, c) => esc(c.name === "Age" ? ago(r.meta.creationTimestamp) : r.cells[c.i] ?? "");
    const html = !list.length ? `<p class="kw-none">${table.rows.length ? "None of them match." : `No ${esc(screen.kind.name)}${screen.kind.namespaced && ns ? ` in ${esc(ns)}` : ""}.`}</p>`
      : `<table><thead><tr>${everywhere ? "<th>Namespace</th>" : ""}${columns.map((c) => `<th aria-sort="${sort?.name === c.name ? (sort.by > 0 ? "ascending" : "descending") : "none"}"><button type="button" data-sort="${c.i}">${esc(c.name)}</button></th>`).join("")}${use ? "<th>CPU</th><th>Memory</th>" : ""}</tr></thead>
        <tbody>${list.map((r) => {
          const u = use && cluster.usage.pods[r.meta.uid];
          return `<tr data-uid="${esc(r.meta.uid)}" aria-selected="${r.meta.uid === screen.at}" data-state="${r.x ? stateOf(r.x)[0] : ""}">${everywhere ? `<td>${esc(r.meta.namespace)}</td>` : ""}${columns.map((c) => `<td>${cell(r, c)}</td>`).join("")}${use ? `<td>${u ? cpu(u[0]) : ""}</td><td>${u ? mem(u[1]) : ""}</td>` : ""}</tr>`;
        }).join("")}</tbody></table>`;
    if (body.last !== html) body.innerHTML = body.last = html;
  }
  const show = () => body.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });

  // Asks for the table again. What comes after a newer question is not used.
  let busy = false, again = false;
  async function load() {
    const screen = top();
    if (!screen?.kind || !visible()) return;
    if (busy) return void (again = true);
    busy = true;
    const mine = turn, k = screen.kind;
    try {
      const got = JSON.parse(await exec("curl", [...CURL, `https://127.0.0.1:6443${k.path}${k.namespaced && ns ? `/namespaces/${ns}` : ""}/${k.name.split(".")[0]}?includeObject=Metadata`]));
      if (mine === turn) { screen.table = table = { rows: got.rows ?? [], columnDefinitions: got.columnDefinitions }; wrong = ""; }
    } catch (err) {
      if (mine === turn) wrong = err.message;
    }
    busy = false;
    if (again || mine !== turn) { again = false; load(); }
    draw();
  }
  function fresh() { turn++; table = top()?.table ?? null; wrong = ""; sort = null; sure = null; body.last = null; }
  function list(kind, of = null) {
    if (!of) stack = [];
    stack.push({ kind, of, ns, filter: "", title: of ? `${of.kind} ${nameOf(of)}` : kind.name });
    fresh(); draw(); load();
  }
  const spaceTo = (to) => { ns = to; list(top().kind); };
  function back(to = stack.length - 2) {
    if (top()?.filter && to === stack.length - 2) { top().filter = ""; return draw(); }
    if (to < 0 || to >= stack.length - 1) return;
    stack.length = to + 1;
    ns = top().ns ?? ns;
    fresh(); draw(); load();
  }

  // Logs, a description, YAML
  function text(title, read, { every = 0, color = false } = {}) {
    const screen = { title, text: null };
    stack.push(screen);
    fresh(); draw();
    body.innerHTML = '<pre class="kw-text">…</pre>';
    const pre = body.firstChild;
    (async () => {
      while (top() === screen) {
        let failed = true;
        if (visible() && !document.hidden) {
          const said = await read().then((s) => { failed = false; return s; }, (err) => err.message), end = body.scrollTop + body.clientHeight > body.scrollHeight - 30;
          if (top() !== screen) return;
          if (screen.text !== said) {
            const first = screen.text === null;
            screen.text = said;
            pre.replaceChildren(color ? colored(said) : said || "(nothing)");
            if (every && (end || first)) body.scrollTop = body.scrollHeight;
          }
        }
        if (!every && !failed) return;
        await new Promise((resolve) => setTimeout(resolve, every || 2000));
      }
    })();
  }
  async function logs(x) {
    const from = (x.kind === "Pod" ? [x] : podsOf(x)).slice(0, 8).map((p) => cluster.objects.get(p.uid) ?? p).flatMap((p) => p.o.spec.containers.map((c) => [p, c.name]));
    if (!from.length) return "It has no pods.";
    const all = await Promise.all(from.map(async ([p, c]) => {
      const s = p.o.status?.containerStatuses?.find((y) => y.name === c), crashed = s?.state?.waiting && s.lastState?.terminated;
      if (!s || (s.state?.waiting && !crashed)) return [p, c, `(no log: ${s?.state?.waiting?.reason ?? "it hasn't started"})\n`];
      return [p, c, await exec("api", ["GET", `${p.path}/namespaces/${nsOf(p)}/pods/${nameOf(p)}/log?tailLines=300&container=${encodeURIComponent(c)}${crashed ? "&previous=true" : ""}`]).catch((err) => `(${err.message})\n`)];
    }));
    return all.map(([p, c, said]) => (all.length > 1 ? `── ${nameOf(p)}, ${c}\n` : "") + said).join("\n");
  }

  async function remove(x) {
    if (sure !== x.uid) {
      sure = x.uid;
      setTimeout(() => { if (sure === x.uid) sure = null; }, 4000);
      return toast(`Press Ctrl-D again to delete ${x.kind.toLowerCase()} ${nameOf(x)}.`, 4);
    }
    sure = null;
    const args = ["delete", ref(x), "--wait=false", ...inNs(x)];
    await exec("kubectl", args).then(() => toast(spoken(args), 4), (err) => toast(err.message));
  }
  function open(x) {
    if (x.kind === "Pod") return text(`${nameOf(x)} log`, () => logs(x), { every: 2000 });
    if (x.kind === "Namespace") { ns = nameOf(x); return list(kindOf("pods")); }
    if (["Deployment", "ReplicaSet", "StatefulSet", "DaemonSet", "Job", "CronJob", "Service", "Node", "ConfigMap", "Secret", "PersistentVolumeClaim"].includes(x.kind)) {
      if (x.kind === "Node") ns = ""; else ns = nsOf(x);
      return list(kindOf("pods"), x);
    }
    key("d");
  }

  const COMMAND = { ":": 1, "/": 1, "?": 1, 0: 1, Escape: 1 };
  // True if the key means something here
  function key(k) {
    const screen = top();
    if (!screen) return false;
    if (k === ":") { go.hidden = false; goTo.value = ""; goTo.focus(); return true; }
    if (k === "Escape") { back(); return true; }
    if (k === "?") {
      if (screen.title !== "Keys") text("Keys", async () => HELP.map(([a, b]) => `${a.padEnd(16)}${b}`).join("\n"));
      return true;
    }
    if (!screen.kind) return false;
    if (k === "/") { $(".kw-filter").focus(); return true; }
    if (k === "0") { spaceTo(""); return true; }
    if (!table) return k in COMMAND;
    const list = rows(), step = { ArrowDown: 1, j: 1, ArrowUp: -1, k: -1, PageDown: 10, PageUp: -10, Home: -1e9, g: -1e9, End: 1e9, G: 1e9 }[k];
    if (step) {
      screen.at = list[Math.max(0, Math.min(list.length - 1, (screen.row ?? 0) + step))]?.meta.uid;
      draw(); show();
      return true;
    }
    const row = list.find((r) => r.meta.uid === screen.at), x = row?.x;
    if (!"Enter l d y s Delete".split(" ").includes(k)) return false;
    if (!row) return true;
    const args = [`${screen.kind.name}/${row.meta.name}`, ...(screen.kind.namespaced ? ["-n", row.meta.namespace] : [])];
    if (k === "d") text(`${row.meta.name} described`, () => exec("kubectl", ["describe", ...args]));
    else if (k === "y") text(`${row.meta.name} YAML`, () => exec("kubectl", ["get", ...args, "-o", "yaml"]), { color: true });
    else if (!x) { if (k === "Enter") key("d"); } // a kind that the page doesn't follow
    else if (k === "Enter") open(x);
    else if (k === "Delete") remove(x);
    else if (k === "l") {
      if (x.kind === "Pod" || podsOf(x).length) text(`${nameOf(x)} log`, () => logs(x), { every: 2000 });
      else toast(`A ${x.kind.toLowerCase()} without pods has no log.`, 3);
    } else if (x.kind !== "Pod") toast("Choose a pod for a shell.", 3);
    else { showTerminal(); run(spoken(["exec", "-it", nameOf(x), ...inNs(x), "--", "sh"])); }
    return true;
  }

  view.addEventListener("keydown", (e) => {
    if (e.target.matches("input, select")) {
      if (e.key === "Escape" || (e.key === "Enter" && e.target.matches(".kw-filter"))) {
        e.preventDefault(); e.stopPropagation();
        if (e.key === "Escape" && e.target.matches(".kw-filter")) { top().filter = ""; draw(); }
        go.hidden = true;
        body.focus();
      }
      return;
    }
    const del = e.key === "Delete" || (e.ctrlKey && e.key === "d");
    if ((e.ctrlKey || e.metaKey || e.altKey) && !del) return;
    if (e.key === "Enter" && e.target.closest("button")) return;
    if (key(del ? "Delete" : e.key)) { e.preventDefault(); e.stopPropagation(); }
  });
  view.addEventListener("click", (e) => {
    const row = e.target.closest("tr[data-uid]"), by = e.target.closest("[data-sort]"), to = e.target.closest("[data-back]");
    if (to) back(Number(to.dataset.back));
    if (by) {
      const i = Number(by.dataset.sort), { name } = table.columnDefinitions[i];
      sort = { i, name, by: sort?.i === i ? -sort.by : 1 };
      draw();
    }
    if (!row || String(getSelection())) return;
    if (top().at === row.dataset.uid) return void key("Enter"); // the second time
    top().at = row.dataset.uid;
    draw();
    body.focus({ preventScroll: true });
  });
  go.onsubmit = (e) => {
    e.preventDefault();
    const [word, where] = goTo.value.trim().toLowerCase().replace(/^:/, "").split(/\s+/), kind = kindOf(word);
    if (!kind) return toast(word ? `The cluster has no kind called ${word}.` : "Type a kind, such as pods.", 3);
    if (where) ns = where === "all" ? "" : where;
    go.hidden = true;
    body.focus();
    list(kind);
  };
  goTo.onblur = () => { go.hidden = true; };
  $(".kw-kind").onchange = (e) => { list(kinds[e.target.value]); body.focus(); };
  $(".kw-ns").onchange = (e) => { spaceTo(e.target.value); body.focus(); };
  $(".kw-filter").oninput = (e) => { top().filter = e.target.value; draw(); };

  let soon = null;
  onChange((what) => {
    const events = top()?.kind?.name === "events";
    if (what.has(events ? "events" : "objects")) soon ??= setTimeout(() => { soon = null; load(); }, 200);
    else if (what.has("usage") && table) draw();
  });
  let begun = null;
  return {
    key: (k) => { body.focus({ preventScroll: true }); return key(k); },
    // Called whenever it comes into view
    async start() {
      begun ??= learn().then(() => list(kindOf("pods")));
      try { await begun; } catch (err) { begun = null; body.innerHTML = `<p class="kw-none">${esc(err.message)}</p>`; return; }
      draw(); load();
      if (!matchMedia("(pointer: coarse)").matches) body.focus({ preventScroll: true });
    },
  };
}
