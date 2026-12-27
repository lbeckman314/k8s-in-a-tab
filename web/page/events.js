// The Events tab: what the cluster did and what went wrong, latest first.
import { ago, all, cluster, esc, find, onChange } from "./cluster.js";
import { eventTime, times } from "./details.js";
import { starters } from "./examples.js";

export function setUpEvents(view, { visible, open, toast, run }) {
  view.innerHTML = `<div class="tool-row"><p class="hint">What the cluster did, latest first. Click one for what it is about.</p><label class="check"><input type="checkbox"> Problems only</label></div><ul class="events"></ul>`;
  const list = view.querySelector("ul"), only = view.querySelector("input"), badges = document.querySelectorAll("[data-warnings]");
  let seen = 0; // when they were last looked at
  function draw() {
    const events = all().filter((x) => x.kind === "Event").map((x) => ({ x, at: new Date(eventTime(x)).getTime(), first: new Date(x.o.firstTimestamp ?? eventTime(x)).getTime() })).sort((a, b) => b.at - a.at || Number(b.x.o.metadata.resourceVersion) - Number(a.x.o.metadata.resourceVersion));
    if (visible()) seen = Date.now();
    const fresh = events.filter(({ x, first }) => x.o.type === "Warning" && first > seen - 1000 && !visible()).length;
    for (const b of badges) {
      b.hidden = !fresh;
      b.textContent = fresh > 99 ? "99+" : fresh;
      b.title = `${fresh} new problems`;
    }
    if (!visible()) return;
    const html = events.filter(({ x }) => !only.checked || x.o.type === "Warning").slice(0, 150).map(({ x: { o } }) => {
      const about = o.involvedObject ?? {};
      return `<li class="${o.type === "Warning" ? "warning" : ""}"><button type="button" data-kind="${esc(about.kind)}" data-ns="${esc(about.namespace)}" data-name="${esc(about.name)}">
        <time>${ago(eventTime({ o }))}</time><span><b>${esc(o.reason)}</b>${times(o)} <small>${esc(about.kind)} ${esc(about.name)}</small><br>${esc(o.message)}</span></button></li>`;
    }).join("") || `<li class="map-empty">${!cluster.synced ? "<p><b>The cluster is on its way</b>What it does shows here.</p>" : only.checked && events.length ? "<p><b>No problems</b></p>" : `<p><b>Nothing has happened yet</b>Start something, and watch what the cluster does.</p>${starters()}`}</li>`;
    if (list.last !== html) list.innerHTML = list.last = html;
  }
  list.onclick = (e) => {
    const el = e.target.closest("button");
    if (!el) return;
    if (el.dataset.run) return run(el.dataset.run);
    const x = find(el.dataset.kind, el.dataset.ns, el.dataset.name);
    if (x) open(x.uid);
    else toast(`${el.dataset.kind} ${el.dataset.name} is gone from the cluster.`);
  };
  only.onchange = draw;
  onChange(draw);
  setInterval(() => document.hidden || draw(), 5000); // the times
  document.addEventListener("viewchange", () => requestAnimationFrame(draw));
  draw();
}
