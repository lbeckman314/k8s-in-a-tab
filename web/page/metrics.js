// The Metrics tab: what the machine and the pods use, from the same figures as
// kubectl top. One chart for each measure, over the last ten minutes.
import { all, cluster, cpu, esc, exec, icon, mem, nameOf, nsOf, onChange, stateOf } from "./cluster.js";

const SPAN = 10 * 60_000, H = 110, PAD = 4;
// Round steps, so that the scale only moves when it must
function above(n, steps) { return steps.find((s) => s >= n) ?? n; }
const CPU_STEPS = [100, 200, 500, 1000, 2000, 4000].map((m) => m * 1e6);

export function setUpMetrics(view, { toast, visible, open }) {
  view.innerHTML = `
    <div class="tiles"></div>
    <figure class="chart" data-of="0"><figcaption>CPU <small>of the whole machine</small></figcaption><div class="plot"></div></figure>
    <figure class="chart" data-of="1"><figcaption>Memory <small>of the whole machine, K9s and the shell included</small></figcaption><div class="plot"></div></figure>
    <div class="load-row"><button type="button" class="load">${icon("bolt")}<span>Add some load</span></button><span class="hint">A deployment that keeps a CPU busy, to see the lines move.</span></div>
    <h4>Pods <small>highest first</small></h4><div class="users"></div>
    <details class="figures"><summary>As a table</summary><div></div></details>
    <p class="hint">The same figures as <code>kubectl top</code>, which the cluster measures from each container's control group. Prometheus and Grafana would show more, but need several hundred MB of memory, more than this whole machine has.</p>`;
  const $ = (s) => view.querySelector(s);
  const tiles = $(".tiles"), users = $(".users"), figures = $(".figures"), load = $(".load");
  const put = (el, html) => { if (el.last !== html) el.innerHTML = el.last = html; };
  let over = null; // the time the pointer is at

  function chart(figure) {
    const i = Number(figure.dataset.of), plot = figure.querySelector(".plot"), W = Math.max(200, plot.clientWidth);
    const points = cluster.history.map((u) => [u.at, u.node[i]]);
    const node = all().find((x) => x.kind === "Node");
    const room = i ? parseInt(node?.o.status?.capacity?.memory ?? 0) * 1024 : (Number(node?.o.status?.capacity?.cpu) || 2) * 1e9;
    const most = Math.max(...points.map(([, v]) => v), 1), top = i ? room : Math.min(room, above(most * 1.15, CPU_STEPS));
    const say = i ? mem : (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1).replace(".0", "")} CPU` : cpu(n));
    const last = points.at(-1)?.[0] ?? Date.now(), span = Math.min(SPAN, Math.max(60_000, last - (points[0]?.[0] ?? last)));
    const x = (t) => W - PAD - ((last - t) / span) * (W - 2 * PAD), y = (v) => H - 1 - (Math.min(v, top) / top) * (H - 12);
    const line = points.map(([t, v], n) => `${n ? "L" : "M"}${x(t).toFixed(1)} ${y(v).toFixed(1)}`).join("");
    const near = over && points.length ? points.reduce((a, b) => (Math.abs(b[0] - over) < Math.abs(a[0] - over) ? b : a)) : null;
    const grid = [0, 0.5, 1].map((f) => `<line x1="0" x2="${W}" y1="${y(top * f)}" y2="${y(top * f)}"/>`).join("");
    put(plot, `<svg viewBox="0 0 ${W} ${H}" height="${H}" role="img" aria-label="${i ? "Memory" : "CPU"} over time, now ${esc(say(points.at(-1)?.[1] ?? 0))}">
      <g class="grid">${grid}</g>${line ? `<path class="area" d="${line}L${x(last)} ${H - 1}L${x(points[0][0]).toFixed(1)} ${H - 1}Z"/><path class="line" d="${line}"/>` : ""}
      ${near ? `<line class="cross" x1="${x(near[0])}" x2="${x(near[0])}" y1="0" y2="${H}"/><circle cx="${x(near[0])}" cy="${y(near[1])}" r="4.5"/>` : ""}</svg>
      <span class="scale" style="top:0">${say(top)}</span><span class="scale" style="top:${(H - 12) / 2 + 12 - 9}px">${say(top / 2)}</span>
      <span class="when">${Math.round(span / 60_000)} min ago</span><span class="when now">now</span>
      ${near ? `<span class="tip" style="left:${Math.min(W - 60, Math.max(60, x(near[0])))}px"><b>${say(near[1])}</b> ${new Date(near[0]).toLocaleTimeString()}</span>` : ""}`);
    plot.time = (px) => last - ((W - PAD - px) / (W - 2 * PAD)) * span;
  }

  function draw() {
    if (!visible()) return;
    const u = cluster.usage, pods = all().filter((x) => x.kind === "Pod");
    const n = (state) => pods.filter((p) => stateOf(p)[0] === state).length;
    put(tiles, [["CPU", u ? cpu(u.node[0]) : "…"], ["Memory", u ? mem(u.node[1]) : "…"], ["Pods running", n("ready") + n("starting")], ["Failing", n("failing")]]
      .map(([k, v]) => `<div class="tile${k === "Failing" && v ? " bad" : ""}"><small>${k}</small><b>${v}</b></div>`).join(""));
    for (const figure of view.querySelectorAll(".chart")) chart(figure);
    const rows = pods.filter((p) => u?.pods[p.uid]?.[1] || u?.pods[p.uid]?.[0]).map((p) => [p, ...u.pods[p.uid]]).sort((a, b) => Math.round(b[1] / 5e6) - Math.round(a[1] / 5e6) || b[2] - a[2]);
    const most = [1, 2].map((i) => Math.max(1e6, ...rows.map((r) => r[i])));
    put(users, rows.length ? `<table><thead><tr><th>Pod</th><th>CPU</th><th>Memory</th></tr></thead><tbody>${rows.slice(0, 30).map(([p, c, m]) => `<tr>
      <td><button type="button" class="link" data-uid="${p.uid}">${esc(nameOf(p))}</button>${nsOf(p) === "default" ? "" : ` <small>${esc(nsOf(p))}</small>`}</td>
      <td><span class="bar-cell"><i style="width:${((c / most[0]) * 100).toFixed(0)}%"></i></span>${cpu(c)}</td><td><span class="bar-cell"><i style="width:${((m / most[1]) * 100).toFixed(0)}%"></i></span>${mem(m)}</td></tr>`).join("")}</tbody></table>`
      : `<p class="hint">${cluster.synced ? "No pods are running." : "They show once the cluster is up."}</p>`);
    if (figures.open) put(figures.lastElementChild, `<table><thead><tr><th>Time</th><th>CPU</th><th>Memory</th></tr></thead><tbody>${cluster.history.slice(-60).reverse().map((h) => `<tr><td>${new Date(h.at).toLocaleTimeString()}</td><td>${cpu(h.node[0])}</td><td>${mem(h.node[1])}</td></tr>`).join("")}</tbody></table>`);
    load.querySelector("span").textContent = loaded() ? "Take the load away" : "Add some load";
  }
  const loaded = () => all().some((x) => x.kind === "Deployment" && nameOf(x) === "load" && !x.o.metadata.deletionTimestamp);
  load.onclick = async () => {
    const command = loaded() ? "kubectl delete deployment load --wait=false"
      : "kubectl create deployment load --image=busybox:1.38.0 -- sh -c 'while :; do timeout 1 sh -c \"while :; do :; done\"; sleep .3; done'";
    load.disabled = true;
    await exec("sh", ["-c", command]).then(() => toast(loaded() ? "The deployment “load” is running." : "The deployment “load” is going."), (err) => toast(err.message));
    load.disabled = false;
  };
  for (const plot of view.querySelectorAll(".plot")) {
    plot.onpointermove = (e) => { over = plot.time?.(e.clientX - plot.getBoundingClientRect().left); draw(); };
    plot.onpointerleave = () => { over = null; draw(); };
  }
  figures.ontoggle = draw;
  users.onclick = (e) => { const el = e.target.closest("[data-uid]"); if (el) open(el.dataset.uid); };
  onChange(draw);
  document.addEventListener("viewchange", () => requestAnimationFrame(draw));
  new ResizeObserver(draw).observe(view);
  draw();
}
