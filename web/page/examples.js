import { icon } from "./cluster.js";

// The examples in the machine's home folder (../machine), for the Examples menu.
export const EXAMPLES = [
  { file: "web.yaml", name: "Web servers", icon: "world", text: "Three web servers behind one address.",
    then: ["curl localhost:30080", "kubectl scale deployment web --replicas=8", "kubectl rollout restart deployment web"] },
  { file: "job.yaml", name: "A job", icon: "checklist", text: "Six pieces of work, two at a time.", run: "kubectl replace --force -f job.yaml",
    then: ["kubectl logs -l job-name=count --prefix"] },
  { file: "cron.yaml", name: "Every minute", icon: "clock", text: "A job that starts every minute.", then: ["kubectl create job now --from=cronjob/tick"] },
  { file: "page.yaml", name: "A web page", icon: "file-text", text: "A web page kept in a config map, and a volume that outlives its pod.",
    then: ["curl localhost:30081", "kubectl exec deploy/page -- cat /visits/starts"] },
  { file: "counter.yaml", name: "Counters", icon: "database", text: "Three pods that each keep their name and their storage, started one after the other.",
    then: ["kubectl logs -l app=counter --prefix", "kubectl delete pod counter-1", "kubectl logs counter-1"] },
  { file: "nodes.yaml", name: "Several nodes", icon: "server-2", text: "One pod on every node, and one that waits for a node that suits it.",
    then: ["kubectl label node worker-2 disk=fast", "kubectl get pods -o wide", "kubectl drain worker-1 --ignore-daemonsets", "kubectl uncordon worker-1"] },
  { file: "access.yaml", name: "Access rights", icon: "lock", text: "An account that may look at pods, and nothing else.",
    then: ["kubectl get pods --as=system:serviceaccount:default:reader", "kubectl delete pod reader --as=system:serviceaccount:default:reader", "kubectl auth can-i --list --as=system:serviceaccount:default:reader"] },
  { file: "limits.yaml", name: "Too little memory", icon: "gauge", text: "A program that wants more memory than its limit.",
    then: ["kubectl describe pod hungry"] },
  { file: "broken.yaml", name: "Something broken", icon: "bug", text: "Two pods that fail: a mistyped image, and a missing file.",
    then: ["kubectl describe pod typo", "kubectl logs crash"] },
];
export const commandOf = (e) => e.run ?? `kubectl apply -f ${e.file}`;
// For the views that have nothing to show yet
export const starters = () => `<div class="starters">${EXAMPLES.map((e) => `<button type="button" data-run="${commandOf(e)}" title="${e.text}">${icon(e.icon)}${e.name}</button>`).join("")}</div>`;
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
