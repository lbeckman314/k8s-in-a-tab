// Cross-origin isolation: the machine's CPUs need it, and it takes two response
// headers that hosts such as GitHub Pages don't send. So this worker adds them
// to the site's pages, workers and scripts. The page reloads once to get them.
const ISOLATE = new Set(["document", "iframe", "worker", "sharedworker", "script", "style"]);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));
self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (new URL(request.url).origin !== self.location.origin) return;
  if (request.mode === "navigate" || ISOLATE.has(request.destination)) event.respondWith(isolate(request));
});
async function isolate(request) {
  const res = await fetch(request);
  if (res.type === "opaque" || res.status === 0) return res;
  const headers = new Headers(res.headers);
  headers.set("Cross-Origin-Opener-Policy", "same-origin");
  headers.set("Cross-Origin-Embedder-Policy", "require-corp");
  headers.set("Cross-Origin-Resource-Policy", "same-origin");
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
}
