// Keeps the cluster in the browser, for after a reload: its objects and volumes (see
// ../../state.go), and what was changed in the home folder. Not the machine's memory,
// which would be hundreds of MB: so pods start again, and the terminal is a new one.
import { onChange } from "./cluster.js";

const NAME = "k8s-in-a-tab", STORE = "state", KEY = "cluster";
const MOST = 32 * 2 ** 20;
let vm = null, stopped = false, mine = false, others = false; // whose the kept one is

async function store(mode, act) {
  const db = await new Promise((ok, fail) => {
    const open = indexedDB.open(NAME, 1);
    open.onupgradeneeded = () => open.result.createObjectStore(STORE);
    open.onsuccess = () => ok(open.result);
    open.onerror = open.onblocked = () => fail(open.error ?? new Error("blocked"));
  });
  try {
    return await new Promise((ok, fail) => {
      const t = db.transaction(STORE, mode), asked = act(t.objectStore(STORE));
      t.oncomplete = () => ok(asked.result);
      t.onerror = t.onabort = () => fail(t.error);
    });
  } finally { db.close(); }
}

// One tab at a time has the cluster that is kept
function own() {
  if (!navigator.locks) return Promise.resolve(true);
  return new Promise((resolve) => {
    const soon = AbortSignal.timeout(1000); // the page before a reload may still have it
    navigator.locks.request(`${NAME}-state`, { signal: soon }, () => { resolve(true); return new Promise(() => {}); }).catch(() => resolve(false));
  });
}

const HOME = `cd && find . -type f -newer .kube/curlrc ! -path './.kube/*' ! -path './.config/*' ! -path './.cache/*' ! -path './.local/*' > /tmp/.kept; [ ! -s /tmp/.kept ] || tar -czf - -T /tmp/.kept`;
async function take(line) {
  const p = await vm.spawn("sh", ["-c", line], { pty: false });
  p.stdin.close().catch(() => {});
  const [bytes, said, status] = await Promise.all([new Response(p.stdout).arrayBuffer(), new Response(p.stderr).text(), p.ended]);
  if (status.code !== 0) throw new Error(`${said} ${new TextDecoder().decode(bytes.slice(0, 500))}`);
  return new Uint8Array(bytes);
}
export async function give(line, bytes) {
  const p = await vm.spawn("sh", ["-c", line], { pty: false });
  const [, out, said, status] = await Promise.all([(bytes instanceof ReadableStream ? bytes : new Response(bytes).body).pipeTo(p.stdin), new Response(p.stdout).text(), new Response(p.stderr).text(), p.ended]);
  if (status.code !== 0) throw new Error(`${said} ${out}`);
  return out;
}
// The images that were added (images.js) are kept as their files
export const keepImage = async (names, file) => {
  if (!mine || stopped) return false;
  await store("readwrite", (s) => s.put({ names, file }, `image ${names[0]}`));
  return true;
};
export const keptImages = async () => (mine ? store("readonly", (s) => s.getAll(IDBKeyRange.bound("image ", "image!"))) : []);
export const dropImage = (name) => store("readwrite", (s) => s.delete(`image ${name}`));

// The one that another tab has isn't this one's to forget
export const forget = async () => {
  if (others) return;
  stopped = true;
  await store("readwrite", (s) => s.clear()).catch(console.debug);
};

// Puts back what was kept, and keeps it from now on. True if there was something.
export async function keep(machine, toast) {
  vm = machine;
  if (!globalThis.indexedDB) return false;
  if (!await own()) {
    others = true;
    toast("Another tab has your cluster. This one is new, and won't be kept.", 6);
    return false;
  }
  mine = true;
  let back = false;
  try {
    const old = await store("readonly", (s) => s.get(KEY));
    if (old) {
      if (old.home?.length) await give("cd && tar -xzf -", old.home);
      await give("api POST /state application/gzip", old.cluster);
      back = true;
    }
  } catch (err) {
    console.error(err);
    toast("The cluster from before could not be put back, so this is a new one.", 6);
  }
  let last = "", soon = null, saving = false, told = false;
  async function save() {
    soon = null;
    if (saving || stopped) return;
    saving = true;
    try {
      let cluster;
      try {
        cluster = await take("api GET /state");
      } catch (err) {
        if (!/hold more than/.test(err.message)) throw err;
        if (!told) toast("The volumes are too large to keep: after a reload they will be empty.", 6);
        told = true;
        cluster = await take("api GET '/state?volumes=no'");
      }
      const home = await take(HOME);
      const all = new Uint8Array(cluster.length + home.length);
      all.set(cluster);
      all.set(home, cluster.length);
      const print = String(new Uint32Array(await crypto.subtle.digest("SHA-256", all)));
      if (print !== last && !stopped && all.length < MOST) {
        await store("readwrite", (s) => s.put({ cluster, home, at: Date.now() }, KEY));
        last = print;
      }
    } catch (err) { console.debug("not kept:", err); }
    saving = false;
  }
  const later = (ms) => { soon ??= setTimeout(save, ms); };
  onChange((what) => { if (what.has("objects")) later(2000); });
  setInterval(() => document.hidden || later(0), 20_000); // what is in volumes and files
  document.addEventListener("visibilitychange", () => { if (document.hidden) save(); });
  return back;
}
