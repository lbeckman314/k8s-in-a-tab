import { all, esc, find, icon, labelsOf, onChange } from "./cluster.js";

// What a follow-up command needs before it works
const has = (kind, name) => find(kind, "default", name)?.o;
const ready = (kind, name, n = 1) => (has(kind, name)?.status?.readyReplicas ?? 0) >= n;
const inPod = (o) => o?.status?.containerStatuses?.[0]; // its first container
const node = (name) => has("Node", name);
const began = (label, value) => all().some((x) => x.kind === "Pod" && labelsOf(x)[label] === value && ["Running", "Succeeded"].includes(x.o.status?.phase));
const ended = (name) => { const c = inPod(has("Pod", name)); return !!(c?.state?.terminated || c?.lastState?.terminated); };
// kubectl drain stops at a pod that nothing would start again elsewhere
const drains = (name) => !all().some((x) => x.kind === "Pod" && x.o.spec.nodeName === name && !x.o.metadata.ownerReferences?.length);

// The examples in the machine's home folder (../machine), for the Examples menu. `made` is
// what tells that one was run, and `then` has commands to go on with, and when they work.
const READER = "--as=system:serviceaccount:default:reader";
export const EXAMPLES = [
  { file: "web.yaml", name: "Run 3 web servers", icon: "world", text: "Three web servers behind one address.", made: ["Deployment", "web"],
    then: [["curl localhost:30080", () => ready("Deployment", "web")], ["kubectl scale deployment web --replicas=8", () => has("Deployment", "web")?.spec.replicas !== 8], ["kubectl rollout restart deployment web"]] },
  { file: "job.yaml", name: "Run a batch job", icon: "checklist", text: "Six pieces of work, two at a time.", run: "kubectl replace --force -f job.yaml", made: ["Job", "count"],
    then: [["kubectl logs -l job-name=count --prefix", () => began("job-name", "count")]] },
  { file: "cron.yaml", name: "Run a job every minute", icon: "clock", text: "A job that starts every minute.", made: ["CronJob", "tick"],
    then: [["kubectl create job now --from=cronjob/tick", () => !has("Job", "now")], ["kubectl logs job/now", () => began("job-name", "now")]] },
  { file: "page.yaml", name: "Serve a web page", icon: "file-text", text: "A web page kept in a config map, and a volume that outlives its pod.", made: ["Deployment", "page"],
    then: [["curl localhost:30081", () => ready("Deployment", "page")], ["kubectl exec deploy/page -- cat /visits/starts", () => ready("Deployment", "page")]] },
  { file: "counter.yaml", name: "Keep data for each pod", icon: "database", text: "Three pods that each keep their name and their storage, started one after the other.", made: ["StatefulSet", "counter"],
    then: [["kubectl logs -l app=counter --prefix", () => ready("StatefulSet", "counter", 3)], ["kubectl delete pod counter-1", () => ready("StatefulSet", "counter", 3)], ["kubectl logs counter-1", () => inPod(has("Pod", "counter-1"))?.ready]] },
  { file: "nodes.yaml", name: "Put a pod on every node", icon: "server-2", text: "One pod on every node, and one that waits for a node that suits it.", made: ["DaemonSet", "agent"],
    then: [["kubectl label node worker-2 disk=fast", () => node("worker-2") && node("worker-2").metadata.labels?.disk !== "fast"], ["kubectl get pods -o wide"],
      ["kubectl drain worker-1 --ignore-daemonsets", () => node("worker-1") && !node("worker-1").spec?.unschedulable && drains("worker-1")], ["kubectl uncordon worker-1", () => node("worker-1")?.spec?.unschedulable]] },
  { file: "access.yaml", name: "Be refused access", icon: "lock", chaos: true, see: true, text: "An account that may only look at pods tries to delete one, and is refused.", made: ["Pod", "reader"],
    run: `kubectl apply -f access.yaml; kubectl delete pod reader ${READER} || echo 'Refused, as it should be: this account may only look.'`,
    then: [[`kubectl get pods ${READER}`, () => has("RoleBinding", "reader-looks-at-pods")], [`kubectl auth can-i --list ${READER}`, () => has("RoleBinding", "reader-looks-at-pods")]] },
  { file: "limits.yaml", name: "Run out of memory", icon: "gauge", chaos: true, text: "A program that wants more memory than its limit.", made: ["Pod", "hungry"],
    then: [["kubectl describe pod hungry", () => ended("hungry")]] },
  { file: "broken.yaml", name: "Break two pods", icon: "bug", chaos: true, text: "Two pods that fail: a mistyped image, and a missing file.", made: ["Pod", "crash"],
    then: [["kubectl describe pod typo", () => /Image/.test(inPod(has("Pod", "typo"))?.state?.waiting?.reason)], ["kubectl logs crash", () => ended("crash")]] },
];
export const commandOf = (e) => e.run ?? `kubectl apply -f ${e.file}`;
// The follow-up commands of an example that work as the cluster is now
export const nextOf = (e) => (has(...e.made) ? e.then.filter(([, works]) => !works || works()).map(([command]) => command) : []);
export const CHAOS = "flame"; // marks what fails on purpose
// For the views that have nothing to show yet
const pill = (e) => `<button type="button"${e.chaos ? ' class="chaos"' : ""} data-run="${esc(commandOf(e))}"${e.see ? " data-see" : ""} title="${e.text}">${icon(e.icon)}${e.name}</button>`;
const starters = () => `<div class="starters">${EXAMPLES.filter((e) => !e.chaos).map(pill).join("")}</div>
  <p class="chaos-title">${icon(CHAOS)}Or break something on purpose</p><div class="starters">${EXAMPLES.filter((e) => e.chaos).map(pill).join("")}</div>`;
// The Diagram and Events tabs' first screen, the same in both
export const nothing = (title, text = "", start = false) => `<p><b>${title}</b>${text}</p>${start ? starters() : ""}`;
// And once an example runs, what to try next with the latest one, under their first row
const CHANGES = /^kubectl (scale|rollout|create|delete|label|drain|uncordon)/; // followed in the tab itself; the others have something to read
export function setUpNext(view, run) {
  const row = document.createElement("div");
  row.className = "next";
  row.hidden = true;
  view.querySelector(".tool-row").after(row);
  row.onclick = (e) => {
    const line = e.target.closest("button")?.dataset.next;
    if (line) run(line, !CHANGES.test(line));
  };
  const draw = () => {
    const at = (e) => new Date(has(...e.made).metadata.creationTimestamp).getTime();
    const [latest] = EXAMPLES.filter((e) => nextOf(e).length).sort((a, b) => at(b) - at(a));
    const html = latest ? `<span title="${latest.name}">Then try</span>${nextOf(latest).map((c) => `<button type="button" data-next="${esc(c)}" title="${esc(c)}">${esc(c)}</button>`).join("")}` : "";
    if (row.last !== html) row.innerHTML = row.last = html;
    row.hidden = !html;
  };
  onChange((what) => what.has("objects") && draw());
  draw();
}
// To look around with
export const BASICS = ["kubectl get all", "kubectl get nodes -o wide", "kubectl get pods -A -o wide", "kubectl top nodes", "kubectl get events", "kubectl api-resources", "kubectl explain pod.spec.containers"];

// A manifest, with colours: comments, keys and strings
export function colored(text) {
  const out = document.createDocumentFragment();
  const add = (s, name) => {
    if (!s) return;
    if (!name) return out.append(s);
    const el = document.createElement("span");
    el.className = `code-${name}`;
    el.textContent = s;
    out.append(el);
  };
  for (const m of text.matchAll(/(^[ \t]*#.*$)|([\w./-]+)(:(?= |$))|('[^'\n]*'|"(?:[^"\\\n]|\\.)*")|\b(\d+[a-zA-Z]*|true|false|null)\b|([\s\S])/gm)) {
    if (m[1]) add(m[1], "comment");
    else if (m[2]) (add(m[2], "key"), add(m[3]));
    else if (m[4]) add(m[4], "string");
    else if (m[5]) add(m[5], "constant");
    else add(m[6]);
  }
  out.normalize();
  return out;
}
