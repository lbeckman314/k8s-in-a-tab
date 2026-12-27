import { icon } from "./cluster.js";

// The examples in the machine's home folder (../machine), for the Examples menu.
export const EXAMPLES = [
  { file: "web.yaml", name: "Run 3 web servers", icon: "world", text: "Three web servers behind one address.",
    then: ["curl localhost:30080", "kubectl scale deployment web --replicas=8", "kubectl rollout restart deployment web"] },
  { file: "job.yaml", name: "Run a batch job", icon: "checklist", text: "Six pieces of work, two at a time.", run: "kubectl replace --force -f job.yaml",
    then: ["kubectl logs -l job-name=count --prefix"] },
  { file: "cron.yaml", name: "Run a job every minute", icon: "clock", text: "A job that starts every minute.", then: ["kubectl create job now --from=cronjob/tick"] },
  { file: "page.yaml", name: "Serve a web page", icon: "file-text", text: "A web page kept in a config map, and a volume that outlives its pod.",
    then: ["curl localhost:30081", "kubectl exec deploy/page -- cat /visits/starts"] },
  { file: "counter.yaml", name: "Keep data for each pod", icon: "database", text: "Three pods that each keep their name and their storage, started one after the other.",
    then: ["kubectl logs -l app=counter --prefix", "kubectl delete pod counter-1", "kubectl logs counter-1"] },
  { file: "nodes.yaml", name: "Put a pod on every node", icon: "server-2", text: "One pod on every node, and one that waits for a node that suits it.",
    then: ["kubectl label node worker-2 disk=fast", "kubectl get pods -o wide", "kubectl drain worker-1 --ignore-daemonsets", "kubectl uncordon worker-1"] },
  { file: "access.yaml", name: "Be refused access", icon: "lock", chaos: true, see: true, text: "An account that may only look at pods tries to delete one.",
    run: "kubectl apply -f access.yaml; kubectl delete pod reader --as=system:serviceaccount:default:reader",
    then: ["kubectl get pods --as=system:serviceaccount:default:reader", "kubectl auth can-i --list --as=system:serviceaccount:default:reader"] },
  { file: "limits.yaml", name: "Run out of memory", icon: "gauge", chaos: true, text: "A program that wants more memory than its limit.",
    then: ["kubectl describe pod hungry"] },
  { file: "broken.yaml", name: "Break two pods", icon: "bug", chaos: true, text: "Two pods that fail: a mistyped image, and a missing file.",
    then: ["kubectl describe pod typo", "kubectl logs crash"] },
];
export const commandOf = (e) => e.run ?? `kubectl apply -f ${e.file}`;
export const CHAOS = "flame"; // marks what fails on purpose
// For the views that have nothing to show yet
const pill = (e) => `<button type="button"${e.chaos ? ' class="chaos"' : ""} data-run="${commandOf(e)}"${e.see ? " data-see" : ""} title="${e.text}">${icon(e.icon)}${e.name}</button>`;
const starters = () => `<div class="starters">${EXAMPLES.filter((e) => !e.chaos).map(pill).join("")}</div>
  <p class="chaos-title">${icon(CHAOS)}Or break something on purpose</p><div class="starters">${EXAMPLES.filter((e) => e.chaos).map(pill).join("")}</div>`;
// The Diagram and Events tabs' first screen, the same in both
export const nothing = (title, text = "", start = false) => `<p><b>${title}</b>${text}</p>${start ? starters() : ""}`;
// To look around with
export const BASICS = ["kubectl get all", "kubectl get nodes -o wide", "kubectl get pods -A -o wide", "kubectl top nodes", "kubectl get events", "kubectl api-resources", "kubectl explain pod.spec.containers"];
export const CLEAR = `kubectl delete --ignore-not-found ${EXAMPLES.map((e) => `-f ${e.file}`).join(" ")}`;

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
