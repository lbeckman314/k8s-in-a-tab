// Tries the built page in a browser: a cluster starts, runs pods, K9s opens, and
// no style hides a button. Run site.mjs first.
//
//   node check.mjs [--browser FILE]      (else the installed Chrome)
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";

const { values: args } = parseArgs({ options: { browser: { type: "string" }, port: { type: "string", default: "8099" } } });
// without the isolation headers, as on GitHub Pages
const server = spawn(process.execPath, [join(import.meta.dirname, "serve.mjs"), "--plain", "--port", args.port], { stdio: ["ignore", "pipe", "inherit"] });
await once(server.stdout, "data");
const browser = await chromium.launch(args.browser ? { executablePath: args.browser } : { channel: "chrome" });
let failed = false;
const report = (ok, what) => { console.log(ok ? "ok    " : "FAILED", what); failed ||= !ok; };
const SIZES = { desktop: { width: 1360, height: 820 }, phone: { width: 390, height: 664, touch: true } };

async function check(size, { touch, ...viewport }) {
  const page = await (await browser.newContext({ viewport, isMobile: !!touch, hasTouch: !!touch })).newPage();
  page.on("pageerror", (err) => report(false, `${size}: ${err.message}`));
  const until = async (what, fn, arg) => {
    const start = Date.now(), ok = await page.waitForFunction(fn, arg, { timeout: 60_000 }).then(() => true, () => false);
    report(ok, `${size}: ${what}, in ${((Date.now() - start) / 1000).toFixed(1)} s`);
    if (!ok) throw new Error(`${size}: ${what}`);
  };
  const run = (label) => page.click(`#commands button:has-text("${label}")`);
  const shows = (text) => {
    const { term } = globalThis.demo, b = term.buffer.active;
    return Array.from({ length: term.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true)).join("\n").includes(text);
  };
  const pods = ([state, n]) => document.querySelectorAll(`.pod[data-state="${state}"]`).length === n;

  await page.goto(`http://localhost:${args.port}/`);
  await until("the cluster is ready", () => document.documentElement.classList.contains("ready"));
  await run("Start three");
  await until("three pods are ready", pods, ["ready", 3]);
  await run("Ask one");
  await until("one answers", shows, "Hello from web-");
  await run("Run a job");
  await until("a job is done", pods, ["done", 6]);
  const styles = await page.$$eval("#style-name option", (all) => all.map((o) => o.value));
  for (const style of styles) {
    await page.selectOption("#style-name", style);
    await page.waitForFunction((s) => document.documentElement.dataset.style === s, style);
    const wrong = await page.evaluate(() => {
      const wide = innerWidth > 860, found = [];
      if (document.documentElement.scrollWidth > innerWidth) found.push("the page scrolls sideways");
      for (const button of document.querySelectorAll(wide ? "#commands button, #styles button" : "#styles button")) {
        const { left, top, right, bottom, width } = button.getBoundingClientRect();
        if (!width || left < 0 || top < 0 || right > innerWidth || bottom > innerHeight) found.push(`"${button.textContent}" is outside`);
      }
      return found.join(", ");
    });
    if (wrong) report(false, `${size}: ${style}: ${wrong}`);
  }
  report(true, `${size}: looked at ${styles.length} styles`);
  await run("Open K9s");
  await until("K9s opens", () => document.documentElement.classList.contains("k9s"));
  await until("K9s lists the pods", shows, "READY");
  await run("Clear everything");
  await until("K9s quits, and the pods go", () => !document.querySelector(".pod"));
  await run("Open K9s");
  await run("Start three"); // while K9s starts
  await until("a command given while K9s starts runs, too", pods, ["ready", 3]);
}
try {
  await Promise.all(Object.entries(SIZES).map(([size, options]) => check(size, options)));
} catch (err) {
  report(false, err.message);
}
await browser.close();
server.kill();
process.exit(failed ? 1 : 0);
