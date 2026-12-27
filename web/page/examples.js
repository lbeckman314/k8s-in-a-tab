// The examples in the machine's home folder (../machine), for the Examples menu.
export const EXAMPLES = [
  { file: "web.yaml", text: "Three web servers behind one address.",
    then: ["curl localhost:30080", "kubectl scale deployment web --replicas=8", "kubectl rollout restart deployment web"] },
  { file: "job.yaml", text: "Six pieces of work, two at a time.", run: "kubectl replace --force -f job.yaml",
    then: ["kubectl logs -l job-name=count --prefix"] },
  { file: "page.yaml", text: "A web page kept in a config map, and a volume that outlives its pod.",
    then: ["curl localhost:30081", "kubectl exec deploy/page -- cat /visits/starts"] },
  { file: "cron.yaml", text: "A job that starts every minute.", then: ["kubectl create job now --from=cronjob/tick"] },
  { file: "broken.yaml", text: "Two pods that fail: a mistyped image, and a missing file.",
    then: ["kubectl describe pod typo", "kubectl logs crash"] },
];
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
