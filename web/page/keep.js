// A fetch that keeps the pieces it reads of the machine's disk in the browser's
// storage, so that K9s' 60 MB are downloaded once: GitHub Pages lets browsers
// keep a file for only ten minutes. unkernel reads the disk in ranges made of whole
// pieces, not always the same ranges, so each piece is kept on its own. A disk's name
// has its hash, and the pieces of another one are deleted. Where the browser won't
// keep them, they are downloaded each time. It tells `read` how many bytes it had.
//
// ../site.mjs puts this function's source in unkernel's worker, as steady.js':
// it can't use anything outside itself, " or \.
export function keeping(get, read = () => {}) {
  const PIECE = 262144, NAME = `k8s-in-a-tab-disk-`;
  let store;
  const open = async (url) => {
    const name = NAME + url.split(`/`).pop();
    for (const old of await caches.keys()) if (old.startsWith(NAME) && old !== name) await caches.delete(old);
    return caches.open(name);
  };
  return async (url, init = {}) => {
    const [, first, last] = (/^bytes=([0-9]+)-([0-9]+)$/.exec(new Headers(init.headers).get(`range`)) ?? []).map(Number);
    if (!(first % PIECE === 0)) return get(url, init); // not a range, or not of whole pieces
    const kept = await (store ??= open(String(url)).catch(() => null));
    if (!kept) return get(url, init);
    const key = (at) => `${url}?at=${at}`;
    const pieces = [];
    let total = 0;
    for (let at = first; at <= last; at += PIECE) {
      const had = await kept.match(key(at)).catch(() => null);
      if (!had) break;
      const bytes = await had.arrayBuffer().catch(() => null);
      total = Number(had.headers.get(`x-total`));
      if (bytes?.byteLength !== Math.min(PIECE, total - at)) break;
      pieces.push(bytes);
    }
    const size = pieces.reduce((sum, bytes) => sum + bytes.byteLength, 0), end = Math.min(last, total - 1);
    if (size && size >= end - first + 1) {
      read(end - first + 1);
      return new Response(new Blob(pieces).slice(0, end - first + 1), { status: 206, headers: { [`content-range`]: `bytes ${first}-${end}/${total}`, [`content-length`]: end - first + 1 } });
    }
    const res = await get(url, init);
    const all = Number(/^bytes [0-9]+-[0-9]+[/]([0-9]+)$/.exec(res.headers.get(`content-range`))?.[1]);
    if (res.status !== 206 || !res.body || !all) return res;
    let at = first, piece = new Uint8Array(PIECE), full = 0;
    const through = new TransformStream({
      transform(bytes, to) {
        for (let from = 0; from < bytes.length;) {
          const part = bytes.subarray(from, from + PIECE - full);
          piece.set(part, full);
          full += part.length;
          from += part.length;
          if (full < PIECE && at + full < all) continue;
          kept.put(key(at), new Response(piece.slice(0, full), { headers: { [`x-total`]: all } })).catch(() => {});
          at += full;
          full = 0;
        }
        to.enqueue(bytes);
      },
    });
    return new Response(res.body.pipeThrough(through), res);
  };
}
