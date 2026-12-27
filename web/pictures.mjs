// Draws the page's icon, and the picture that links to it show, which has the wave of the
// loading screens (page/loading.js), into page/. Run it again when that changes.
//
//   node pictures.mjs [--browser PATH]
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const { values: args } = parseArgs({ options: { browser: { type: "string" } } });
const page = join(import.meta.dirname, "page"), SKY = "#160f26", ACCENT = "#12c195"; // as --term and --accent in style.css
const browser = await chromium.launch(args.browser ? { executablePath: args.browser } : { channel: "chrome" });
const tab = await browser.newPage({ viewport: { width: 1200, height: 630 }, reducedMotion: "reduce" }); // the wave stands still
const code = await readFile(join(page, "loading.js"), "utf8");
await tab.route("http://page/**", (r) => (r.request().url().endsWith(".js") ? r.fulfill({ contentType: "text/javascript", body: code }) : r.fulfill({ contentType: "text/html", body: "<!DOCTYPE html>" })));
await tab.goto("http://page/");

// The icon: in the 16 pixels that a tab gives it, each has to be in its place.
// w is water, l its lines, f foam, m Mount Fuji
const ICON = `
................
.....ffffff.....
...ffllllllff...
..fllwwwwwwlff..
.flwwwwwflflff..
.lwwwwf.f.f.ff..
lwwwww.......f..
lwwww...........
wwwlw........f..
wwlww.......fff.
wwlwww.....mmmmm
wwlwwww...mmmmmw
wlwwwwwwwwwwwwww
wwwlllwwwwwlllww
wwwwwwwwlllwwwww
wwwwwwwwwwwwwwww`.trim().split("\n");
const N = 16, { COLORS } = await import("./page/loading.js");
const FILLS = { ".": SKY, w: COLORS[0], l: COLORS[1], f: COLORS[2], m: COLORS[3] };
const inside = (x, y) => [x, y].map((n) => Math.max(1 - n, n - N + 2, 0)).reduce((a, b) => a + b) < 2; // round corners
const paths = new Map();
ICON.forEach((row, y) => [...row].forEach((k, x) => {
  const fill = FILLS[k];
  if (inside(x, y)) paths.set(fill, `${paths.get(fill) ?? ""}M${x} ${y}h1v1h-1z`);
}));
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${N} ${N}" shape-rendering="crispEdges">${[...paths].map(([fill, d]) => `<path fill="${fill}" d="${d}"/>`).join("")}</svg>\n`;
await writeFile(join(page, "favicon.svg"), svg);

// iPhones' home screens want a PNG, and round it themselves
await tab.setViewportSize({ width: 192, height: 192 });
await tab.setContent(`<style>body { margin: 0; background: ${SKY}; } svg { display: block; width: 192px; }</style>${svg}`);
await tab.screenshot({ path: join(page, "apple-touch-icon.png") });

await tab.setViewportSize({ width: 1200, height: 630 });
await tab.setContent(`<style>
  body { margin: 0; width: 1200px; height: 630px; position: relative; background: ${SKY}; color: #f7f7f7; --accent: ${ACCENT}; font: 34px/1.4 Inter, system-ui, sans-serif; }
  canvas { position: absolute; inset: 0; width: 100%; height: 100%; }
  #box { position: absolute; left: 30px; top: 25px; width: 600px; height: 620px; }
  div:not(#box) { position: absolute; left: 640px; top: 50%; width: 500px; transform: translateY(-50%); background: ${SKY}; box-shadow: 0 0 30px 30px ${SKY}; }
  h1 { margin: 0 0 18px; font-size: 84px; line-height: 1.1; letter-spacing: -.02em; white-space: nowrap; } em { color: ${ACCENT}; font-family: Georgia, "Liberation Serif", serif; font-weight: 400; }
  p { margin: 0; opacity: .85; }
</style><canvas></canvas><section id="box"></section><div><h1>k8s <em>in a tab</em></h1><p>A Kubernetes cluster that runs in your browser, with kubectl, K9s and a live diagram</p></div>`);
await tab.evaluate(async () => {
  const { startLoading } = await import("/loading.js"), box = document.getElementById("box");
  startLoading(document.querySelector("canvas"), () => false, box).progress(1);
});
await tab.waitForTimeout(500);
await tab.screenshot({ path: join(page, "og.png") });
await browser.close();
console.log("page/favicon.svg, page/apple-touch-icon.png and page/og.png are new");
