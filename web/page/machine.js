// Downloads the saved machine and makes of it what unkernel restores. This, with
// steady.js and unzstd.js, comes from the browser demo of nf-ga4gh
// (https://github.com/nextflow-io/nf-ga4gh, Apache License 2.0).
import { steady } from "./steady.js";
import { decodeSnapshot } from "./unkernel/web.mjs";

let status = () => {}, progress = () => {};
export function report(to) {
  ({ status, progress } = to);
}
export const fetchSteadily = steady({ waiting: () => status("Waiting for the network…") });

// Fetches a file of the site and reads it.
export async function get(file, read) {
  try {
    const res = await fetchSteadily(file);
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
    return await read(res);
  } catch (err) {
    throw Object.assign(new Error(`could not download ${file} (${err.message})`), { download: true });
  }
}

const mib = (n) => (n / 2 ** 20).toFixed(0);

// The snapshot that createKernel restores, made from its parts as they arrive.
// The parts stay in pieces: unkernel, as site.mjs patches it, copies them into
// the machine's memory one by one and frees each. Putting them together first
// would take the machine's memory twice over, which is more than phones have.
//
// The first part starts with a header, then every part is whole records: a
// block's number (4 bytes), and its 64 KiB of the machine's memory. unkernel
// doesn't document that, and package.json pins its version: check this when
// upgrading it.
function snapshotFrom(parts) {
  const [first] = parts;
  const view = new DataView(first.buffer, first.byteOffset);
  const at = 12 + view.getUint32(8, true);
  const header = JSON.parse(new TextDecoder().decode(first.subarray(12, at)));
  const start = at + header.inputBytes;
  // unkernel reads the header, as that of a snapshot with no memory
  const json = new TextEncoder().encode(JSON.stringify({ ...header, chunks: 0, memoryBytes: 0 }));
  const empty = new Uint8Array(12 + json.length + header.inputBytes);
  empty.set(first.subarray(0, 8));
  new DataView(empty.buffer).setUint32(8, json.length, true);
  empty.set(json, 12);
  empty.set(first.subarray(at, start), 12 + json.length);
  const records = parts.map((part, i) => (i ? part : part.subarray(start)));
  if (records.reduce((sum, r) => sum + r.length, 0) !== header.chunks * (4 + 65536)) {
    throw new Error("the snapshot is not in the expected format");
  }
  const byteLength = header.memoryBytes;
  return { ...decodeSnapshot(empty), memory: { byteLength, buffer: { byteLength }, records } };
}

// Starts workers that decompress zstd (unzstd.js). Each is given all of its
// code at once, as a blob: WebKit (Safari, and every browser on iPhones)
// blocks a worker's own imports where the page is cross-origin isolated by
// its service worker. `run` resolves to the decompressed bytes, and rejects if
// the worker failed, even before it was given anything to do.
async function startUnzstd(count) {
  const code = await Promise.all(["fzstd.mjs", "unzstd.js"].map((file) => get(file, (res) => res.text())));
  const url = URL.createObjectURL(new Blob([code.join("\n")], { type: "text/javascript" }));
  return Array.from({ length: count }, () => {
    const worker = new Worker(url, { type: "module" });
    const failed = new Promise((_, reject) => {
      worker.onerror = (e) => reject(new Error(`could not decompress the machine: ${e.message || "a worker did not start"}`));
    });
    failed.catch(() => {}); // reported by run
    return {
      run: (bytes, size) => Promise.race([failed, new Promise((resolve, reject) => {
        worker.onmessage = ({ data }) => (data.error ? reject(new Error(data.error)) : resolve(data.out));
        worker.postMessage({ bytes, size }, [bytes.buffer]);
      })]),
      stop: () => worker.terminate(),
    };
  });
}

// Download the snapshot's parts, a few at a time, and decompress each one in a
// worker as soon as it arrives. Returns the snapshot, for createKernel.
//
// The browser keeps the parts, compressed, so that the next visit needn't
// download them. Their names have a hash of what is in them, so a part that is
// kept is the right one; those of an older machine are deleted. Where the
// browser won't keep them (it is full, or the window is private), the page
// downloads them each time.
const KEPT = "k8s-in-a-tab";
async function openKept(parts) {
  try {
    const kept = await caches.open(KEPT);
    const names = new Set(parts.map((part) => new URL(part.file, location.href).href));
    for (const request of await kept.keys()) if (!names.has(request.url)) await kept.delete(request);
    return kept;
  } catch {
    return null;
  }
}

export async function download(parts, { compressedBytes }) {
  const kept = await openKept(parts);
  const decompressed = [];
  const workers = await startUnzstd(Math.min(4, navigator.hardwareConcurrency || 1));
  let got = 0;
  let fetched = false; // whether any of it was not kept
  let unpacked = 0;
  let over = false; // done or failed: what is still downloading says no more
  let next = 0;
  const show = () => {
    if (over) return;
    // starting it is the last tenth
    progress(0.8 * got / compressedBytes + 0.1 * unpacked / parts.length);
    if (got === compressedBytes) status("Unpacking the machine…");
    else if (fetched) status("Downloading the machine…", `${mib(got)} of ${mib(compressedBytes)} MiB`);
    else status("Loading the machine…");
  };
  const keptPart = async (part) => {
    const bytes = await kept?.match(part.file).then((res) => res?.arrayBuffer()).catch(() => null);
    if (bytes?.byteLength !== part.size) return null;
    got += part.size;
    show();
    return new Uint8Array(bytes);
  };
  const fetchPart = (part) => get(part.file, async (res) => {
    fetched = true;
    const bytes = new Uint8Array(part.size);
    let at = 0;
    for (const reader = res.body.getReader(); ;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes.set(value, at);
      at += value.byteLength;
      got += value.byteLength;
      show();
    }
    if (at !== part.size) throw new Error(`got ${at} of ${part.size} bytes`);
    await kept?.put(part.file, new Response(bytes)).catch(() => {});
    return bytes;
  });
  // Each worker decompresses one part at a time, in the order they arrive.
  const queues = workers.map(() => Promise.resolve());
  let turn = 0;
  const unzstd = (part, bytes) => {
    const i = turn++ % workers.length;
    queues[i] = queues[i].then(() => workers[i].run(bytes, part.bytes)).then((data) => {
      decompressed[parts.indexOf(part)] = data;
      unpacked++;
      show();
    });
    return queues[i];
  };
  // Four parts download at once; each is decompressed while the next ones download.
  const lane = async () => {
    const decoded = [];
    while (next < parts.length) {
      const part = parts[next++];
      decoded.push(unzstd(part, (await keptPart(part)) ?? (await fetchPart(part))));
    }
    await Promise.all(decoded);
  };
  try {
    await Promise.all([lane(), lane(), lane(), lane()]);
  } finally {
    over = true;
    workers.forEach((w) => w.stop());
  }
  return snapshotFrom(decompressed);
}

// The service worker (sw.js): cross-origin isolation where the host doesn't
// send the headers for it. Resolves to whether it is running.
export async function startWorker() {
  if (!("serviceWorker" in navigator)) return false;
  try {
    await navigator.serviceWorker.register("sw.js");
    const late = new Promise((_, fail) => setTimeout(() => fail(new Error("the service worker did not start")), 10_000));
    await Promise.race([navigator.serviceWorker.ready, late]);
    return true;
  } catch (err) {
    console.warn("No service worker:", err);
    return false;
  }
}

// Reloads the page if it isn't cross-origin isolated: the worker adds the
// headers once it runs, which it doesn't for a first visit or a forced reload.
// Returns true if the page is reloading. Gives up after three times in half a
// minute. That goes by the time, as an isolated page can't clear the list:
// browsers give it a session storage of its own.
const RELOADS = "k8s-in-a-tab-reloads";
export function reloadForIsolation(worker) {
  if (crossOriginIsolated || !worker) return false;
  const recent = JSON.parse(sessionStorage.getItem(RELOADS) ?? "[]").filter((at) => Date.now() - at < 30_000);
  if (recent.length >= 3) return false;
  sessionStorage.setItem(RELOADS, JSON.stringify([...recent, Date.now()]));
  location.reload();
  return true;
}

// Starts the page afresh, without its worker and, unless told to keep it, its download.
export async function startAfresh(keep = false) {
  sessionStorage.removeItem(RELOADS);
  if (!keep) for (const name of await globalThis.caches?.keys().catch(() => []) ?? []) if (name === KEPT || name.startsWith(`${KEPT}-disk-`)) await caches.delete(name).catch(() => {}); // the disk: keep.js
  const worker = await navigator.serviceWorker?.getRegistration().catch(() => {});
  await worker?.unregister().catch(() => {});
  location.reload();
}
