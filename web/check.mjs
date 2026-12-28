// Tries the built page in a browser, as a visitor would, on a desktop's and a phone's
// screen. Run site.mjs first.
//
//   node check.mjs [--browser FILE]      (else the installed Chrome)
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { chromium } from "playwright-core";
import { commandOf, EXAMPLES } from "./page/examples.js";

const { values: args } = parseArgs({ options: { browser: { type: "string" }, port: { type: "string", default: "8098" } } });
// without the isolation headers, as on GitHub Pages
const server = spawn(process.execPath, [join(import.meta.dirname, "serve.mjs"), "--plain", "--port", args.port], { stdio: ["ignore", "pipe", "inherit"] });
await once(server.stdout, "data");
const browser = await chromium.launch(args.browser ? { executablePath: args.browser } : { channel: "chrome" });
const url = `http://localhost:${args.port}/`;
let failed = false;
const SIZES = { desktop: { width: 1360, height: 820 }, phone: { width: 390, height: 664, touch: true } };

// Whether the pill with messages would be clear of the buttons under it
const clear = (page) => page.evaluate(() => {
  const toast = document.getElementById("toast"), was = [toast.hidden, toast.className];
  toast.hidden = false;
  toast.className = "";
  const { bottom } = toast.getBoundingClientRect(), tops = [".commands", "#tmux-keys"].map((s) => document.querySelector(s)).filter((e) => e.checkVisibility()).map((e) => e.getBoundingClientRect().top);
  [toast.hidden, toast.className] = was;
  return tops.length > 0 && tops.every((top) => bottom <= top);
});

async function open(size) {
  const { touch, ...viewport } = SIZES[size], phone = !!touch;
  const context = await browser.newContext({ viewport, isMobile: phone, hasTouch: phone });
  if (phone) await context.addInitScript(() => Object.defineProperty(navigator, "connection", { value: { saveData: true } })); // K9s isn't downloaded ahead
  const report = (ok, what) => { console.log(ok ? "ok    " : "FAILED", `${size}: ${what}`); failed ||= !ok; };
  const newPage = async () => {
    const page = await context.newPage();
    page.on("pageerror", (err) => report(false, err.message));
    return page;
  };
  const tools = (page) => {
    const until = async (what, fn, arg, timeout = 45_000) => {
      const start = Date.now(), ok = await page.waitForFunction(fn, arg, { timeout }).then(() => true, () => false);
      report(ok, `${what}, in ${((Date.now() - start) / 1000).toFixed(1)} s`);
      if (!ok) {
        console.log(await page.evaluate(() => [document.getElementById("toast-text")?.innerText, document.getElementById("error-text")?.innerText, document.querySelector(".kw-body")?.innerText.slice(0, 600)].join(" | ")));
        throw new Error(`${size}: ${what}`);
      }
    };
    const tab = (view) => page.click(phone ? `#views [data-view=${view}]` : `#tab-${view}`);
    const exec = (line) => page.evaluate((line) => demo.vm.exec("sh", ["-c", line]).then((r) => (r.stdout + r.stderr).trim()), line);
    return { page, phone, until, tab, exec, report };
  };
  return { newPage, tools, report };
}
const shows = ([which, text]) => {
  const t = globalThis.demo?.[which], b = t?.buffer.active;
  return !!t && Array.from({ length: t.rows }, (_, i) => b.getLine(b.viewportY + i)?.translateToString(true)).join("\n").includes(text);
};
const pods = ([state, n]) => document.querySelectorAll(`.apps .pod .hept[data-state="${state}"]`).length === n;
const ready = () => !!globalThis.demo && document.getElementById("loading").hidden;

async function visit(size) {
  const { newPage, tools } = await open(size), { page, phone, until, tab, exec, report } = tools(await newPage());
  const terminal = () => (phone ? tab("terminal") : null);
  // what doesn't fit the screen
  const fits = async (what) => {
    const wrong = await page.evaluate(() => {
      const found = document.documentElement.scrollWidth > innerWidth ? ["the page scrolls sideways"] : [];
      for (const el of document.querySelectorAll(".tools button, .pane-tab, #views button, #side .view:not([hidden]), .details:not([hidden])")) {
        const { left, top, right, bottom, width } = el.getBoundingClientRect();
        if (width && (left < -1 || top < -1 || right > innerWidth + 1 || bottom > innerHeight + 1)) found.push(`${el.id || el.className || el.textContent.trim()} is outside`);
      }
      for (const el of document.querySelectorAll("#side .view:not([hidden])")) if (el.scrollWidth > el.clientWidth + 1) found.push(`${el.id} scrolls sideways`);
      return found.join(", ");
    });
    report(!wrong, `the screen has room for ${what}${wrong && `: ${wrong}`}`);
  };

  // the guide, and a command chosen before the cluster is there
  await page.goto(url);
  await until("the guide opens", () => document.getElementById("about").open);
  await page.click('#about [data-cmd="kubectl apply -f web.yaml"]');
  await until("the cluster is ready", ready);
  await tab("diagram");
  await until("three pods are in the diagram", pods, ["ready", 3]);
  await fits("the diagram");

  // a click on a resource opens it there, and not in the terminal
  await page.click(".apps .pod");
  await until("a click on a pod shows its details", () => /Running/.test(document.querySelector(".details .d-title").innerText) && document.querySelector(".details").offsetHeight > 200);
  await fits("the details");
  await page.click('.details .chip:has-text("svc")');
  await page.click('.details [data-do="ask"]');
  await until("a service answers from its details", () => /Hello from web-/.test(document.querySelector(".answers")?.innerText));
  await page.click('.details [data-do="close"]');
  await page.click('.apps .node[title^="Deployment web"]');
  await page.click('.details [data-do="more"]');
  await until("a deployment scales up", () => /4 of 4 ready/.test(document.querySelector(".details .d-title").innerText));
  await page.click('.details [data-do="close"]');
  report(!(await page.evaluate(shows, ["term", "describe"])), "none of it is in the terminal");

  // what goes wrong is explained
  await exec("kubectl apply -f broken.yaml");
  await until("pods that fail show it", pods, ["failing", 2]);
  await page.click('.pod[title*="typo"]');
  await until("a missing image is explained", () => /image can't be found/.test(document.querySelector(".d-problem").innerText));
  await page.click('.details [data-do="close"]');
  await page.click('.pod[title*="crash"]');
  await until("a crash shows its log", () => /exit code 1/.test(document.querySelector(".d-problem").innerText) && /No such file/.test(document.querySelector(".d-logs pre").innerText));
  await page.click('.details [data-do="delete"]');
  await page.click('.details [data-do="delete"]');
  await until("it can be deleted", () => /gone from the cluster/.test(document.querySelector(".d-what").innerText));
  await page.click('.details [data-do="close"]');
  await page.click('[data-as="list"]');
  await until("the list has them too", () => /Deployment\s*1[\s\S]*Service\s*1/.test(document.querySelector(".list-area").innerText));
  await fits("the list");
  await page.click('[data-as="map"]');

  // the nodes
  await page.click('[data-as="nodes"]');
  await until("the pods are on two nodes", () => [...document.querySelectorAll(".machine")].filter((m) => /worker-/.test(m.innerText) && m.querySelector('.pod [data-state="ready"]')).length === 2);
  await exec("kubectl apply -f nodes.yaml");
  await until("a pod that no node suits waits", () => /Waiting for a node[\s\S]*database/.test(document.querySelector(".homeless")?.innerText));
  await until("each node has its agent", () => [...document.querySelectorAll(".machine .pod")].filter((p) => /agent/.test(p.innerText) && p.querySelector('[data-state="ready"]')).length === 3);
  await fits("the nodes");
  await page.click('[aria-label="Stop worker-1"]');
  await until("a stopped node is noticed", () => [...document.querySelectorAll('.machine[data-state="failing"]')].some((m) => /worker-1/.test(m.innerText)));
  await until("its pods are replaced on the other", () => [...document.querySelectorAll(".machine")].some((m) => /worker-2/.test(m.innerText) && [...m.querySelectorAll(".pod")].filter((p) => /web/.test(p.innerText) && p.querySelector('[data-state="ready"]')).length === 4));
  await page.click('.machine .node:has-text("worker-1")');
  await until("its details say what happens", () => /doesn't answer/.test(document.querySelector(".d-problem").innerText));
  await page.click('.details [data-do="stop"]');
  await until("it can be started from there", () => /Ready/.test(document.querySelector(".details .d-title .state").innerText));
  await page.click('.details [data-do="close"]');
  await page.click("[data-add]");
  await until("a node can be added", () => /worker-3\s*Ready/.test(document.querySelector(".nodes-area").innerText));
  await exec("kubectl delete -f nodes.yaml --wait=false; kubectl delete node worker-3");
  await page.click('[data-as="map"]');

  await tab("events");
  await until("the problems are among the events", () => document.querySelector("#events-view .warning"));
  await fits("the events");
  await tab("metrics");
  await until("the pods' use shows", () => /web-/.test(document.querySelector(".users").innerText) && document.querySelector(".chart .line"));
  await fits("the metrics");
  const top = await exec("kubectl top pods --no-headers | grep -c '^web-'; kubectl top nodes --no-headers | wc -l");
  report(top === "4\n3", `kubectl top has them too${top === "4\n3" ? "" : `: ${top}`}`);

  // the two themes
  for (const theme of ["dark", "light"]) {
    await page.click("#theme");
    report(await page.evaluate((theme) => document.documentElement.dataset.theme === theme, theme), `the ${theme} theme`);
  }

  // the terminal
  if (phone) await tab("terminal");
  await page.click("#examples-open");
  await page.click('#examples-list li:has-text("web.yaml") [aria-expanded]');
  await until("an example's file shows", () => /kind: Deployment/.test(document.querySelector("#examples-list .code code").innerText));
  await page.click('#examples-list [data-cmd="curl localhost:30080"]');
  await until("a command from the examples runs", shows, ["term", "Hello from web-"]);
  await page.click("#examples-open");
  await page.click("#split");
  await until("tmux splits the terminal", () => document.documentElement.hasAttribute("data-tmux"));
  await until("into two", (n) => demo.vm.exec("tmux", ["list-panes"]).then((r) => r.stdout.trim().split("\n").length === n), 2);
  await terminal();
  await page.click("#pods");
  await until("a command runs in one of them", shows, ["term", "1/1"]); // on a phone the titles can be out of view
  if (phone) report(await clear(page), "a message is over tmux's keys, not behind them");
  await page.click('[data-tmux="kill-server"]');
  await until("tmux ends", () => !document.documentElement.hasAttribute("data-tmux"));
  if (phone) report(await clear(page), "a message is over the commands too");
  await page.evaluate(() => demo.term.input("exit\r"));
  await until("a shell that ends is followed by a new one", shows, ["term", "Here is a new one"]);

  await page.locator("#dog button").dispatchEvent("click");
  await until("the dog can be petted", () => document.querySelector("#dog span").textContent === "♥");
  await page.locator("#dog-toggle").dispatchEvent("click"); // hidden for now
  await until("leaves by jet pack", () => document.getElementById("dog").hidden);
  await page.locator("#dog-toggle").dispatchEvent("click"); // hidden for now
  await until("comes back by parachute", () => !document.getElementById("dog").hidden && document.getElementById("dog").dataset.flies === "chute");
  await until("and lands", () => !document.getElementById("dog").dataset.flies && document.querySelector("#dog button").getBoundingClientRect().bottom <= innerHeight);
  await page.locator("#terminal textarea").first().dispatchEvent("keydown", { key: "Shift" });
  await until("and goes to the corner to sleep once somebody types", () => {
    const [dog, floor] = ["#dog button", "#dog"].map((s) => document.querySelector(s).getBoundingClientRect());
    return document.querySelector("#dog span").textContent === "z" && dog.right > floor.right - 3;
  });
  await tab("k9s");
  if (phone) await until("K9s' download shows how far it is", () => /^\d+ of about \d+ MB/.test(document.querySelector("#k9s-wait small").textContent) && document.querySelector("#k9s-wait progress").value > 0);
  else report(await page.evaluate(() => document.querySelector("#k9s-wait small").textContent === "This takes a moment"), "K9s was downloaded ahead");
  await until("K9s lists the pods", shows, ["k9s", "READY"]);
  await fits("K9s");
  await page.evaluate(() => demo.k9s.input(":quit\r"));
  await until("K9s can be ended", () => !document.getElementById("k9s-wait").hidden);
  await page.click("#k9s-wait button");
  await until("and started again", () => document.getElementById("k9s-wait").hidden);
  await page.click("[data-k9s=web]");
  const says = (text) => document.querySelector(".kw-body").innerText.includes(text), kw = (name) => page.click(`#k9s-keys [aria-label^="${name}"]`);
  await until("its web view lists the pods", says, "web-");
  await fits("the web view");
  await kw("Go to");
  await page.keyboard.type("deploy");
  await page.keyboard.press("Enter");
  await until("goes to the deployments", says, "Up-to-date");
  await page.click('.kw-body tr[data-uid]:has(td:text-is("web"))');
  await kw("Open");
  await until("opens the pods of one", () => document.querySelectorAll(".kw-body tr[data-uid]").length === [...document.querySelectorAll(".kw-body tr[data-uid]")].filter((r) => /^web-/.test(r.innerText)).length && document.querySelector(".kw-body").innerText.includes("Restarts"));
  await page.evaluate(() => { // the first kubectl is killed: it is run again
    const { vm } = demo, { exec } = vm;
    vm.exec = (program, args, options) => {
      if (args[0] !== "describe") return exec.call(vm, program, args, options);
      vm.exec = exec;
      return exec.call(vm, "sh", ["-c", "kill -9 $$"], options);
    };
  });
  await kw("Describe");
  await until("describes a pod, though kubectl was killed once", says, "Controlled By");
  await kw("Back");
  await kw("YAML");
  await until("shows its YAML", says, "apiVersion: v1");
  await page.evaluate(() => document.querySelector(".kw-body").focus());
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await until("and goes back by key", says, "Up-to-date");
  await page.click("[data-k9s=terminal]");
  const errors = await exec("dmesg | grep -i 'read error\\|out of memory'");
  report(!errors, `the machine has memory enough${errors && `: ${errors}`}`);
  await page.close();
}

// The browser closes a page that takes too much memory, and may open it again
async function crash() {
  const { newPage, tools } = await open("desktop"), first = tools(await newPage());
  await first.page.goto(url);
  await first.until("a first page is ready", ready);
  const second = tools(await newPage());
  await second.page.goto(url);
  await second.until("a second one isn't taken for a crash", () => document.getElementById("about").open && document.getElementById("error").hidden);
  await second.page.close();
  await first.page.evaluate(() => { // what is left if the page can't say goodbye
    const [key, left] = Object.entries(localStorage).find(([k]) => k.startsWith("k8s-in-a-tab-doing-"));
    addEventListener("pagehide", () => localStorage.setItem(key, left));
  });
  await first.page.reload();
  await first.until("after a crash the page asks first", () => /closed this page/.test(document.getElementById("error-text").innerText) && !document.getElementById("try-again").hidden);
  await first.page.click("#try-again");
  await first.until("and then starts", ready);
  await first.page.reload();
  await first.until("an ordinary reload starts by itself", ready);
  await first.page.click("#about .dialog-close button");
  await first.exec("kubectl apply -f page.yaml; kubectl rollout status deployment/page --timeout=30s");
  const kept = (least) => first.page.evaluate((least) => new Promise((ok) => {
    const open = indexedDB.open("k8s-in-a-tab", 1);
    open.onsuccess = () => { const q = open.result.transaction("state").objectStore("state").get("cluster"); q.onsuccess = () => { open.result.close(); ok(q.result?.home.length >= least ? q.result.cluster.length + q.result.home.length : 0); }; };
  }), least);
  const until = async (least) => { for (let i = 0; i < 60; i++) { const n = await kept(least); if (n) return n; await new Promise((r) => setTimeout(r, 500)); } return 0; };
  const size = await until(0);
  first.report(size > 0 && size < 100_000, `the cluster is kept, in ${Math.round(size / 1024)} KiB`);
  await first.exec("echo mine > ~/note; head -c 3000 /dev/urandom > ~/more");
  first.report(await until(3000) > 0, "and so are files in the home folder");
  const uid = "kubectl get deployment page -o 'jsonpath={.metadata.uid}'", before = await first.exec(uid);
  await first.page.reload();
  await first.until("and the page starts with it", ready);
  await first.exec("kubectl rollout status deployment/page --timeout=30s");
  const after = await first.exec(`${uid}; echo; cat ~/note; kubectl exec deploy/page -- wc -l /visits/starts; curl -s localhost:30081 | grep -c 'config map'`);
  first.report(after === `${before}\nmine\n2 /visits/starts\n1`, `with its objects, volumes and files${after.startsWith(before) ? "" : ` (${before})`}: ${after.replaceAll("\n", ", ")}`);
  const third = tools(await newPage());
  await third.page.goto(url);
  await third.until("another tab at the same time has a new one", ready);
  third.report(!await third.exec("kubectl get deployments -o name"), "which is empty");
  const press = async (page) => { await page.click("#about .dialog-close button").catch(() => {}); await page.click("#renew"); return page.innerText("#toast-text"); };
  await press(third.page);
  await Promise.all([third.page.waitForNavigation(), third.page.click("#renew")]);
  await third.until("it can start another", ready);
  await third.page.close();
  await first.page.reload();
  await first.until("the first tab reloads", ready);
  first.report((await first.exec("kubectl get deployments -o name")).includes("page"), "and still has its cluster");
  await first.page.click("#about .dialog-close button").catch(() => {});
  first.report(/Press again/.test(await press(first.page)), "a new cluster is asked for twice");
  if (process.env.PICTURES) await first.page.screenshot({ path: `${process.env.PICTURES}/renew.png` });
  await Promise.all([first.page.waitForNavigation(), first.page.click("#renew")]);
  await first.until("a new cluster can be asked for", ready);
  first.report((await first.exec("kubectl get deployments 2>&1; ls ~/note 2>&1")).startsWith("No resources"), "and has nothing of the old one");
  await first.page.click("#about .dialog-close button").catch(() => {});
  await first.page.click("#info");
  await first.until("the cluster says where it is", shows, ["term", "control plane is running at"]);
  const pills = (view) => first.page.evaluate((view) => [...document.querySelectorAll(`#${view}-view .map-empty button`)].map((b) => [b.innerText, b.getBoundingClientRect().x, b.getBoundingClientRect().y].join()).join("; "), view);
  await first.tab("diagram");
  await first.until("the diagram has things to start", () => document.querySelector("#diagram-view .map-empty button")?.checkVisibility());
  const same = await pills("diagram");
  await first.tab("events");
  await first.until("the events have things to start", () => document.querySelector("#events-view .map-empty button")?.checkVisibility());
  first.report(await pills("events") === same, "which are in the same places among the events");
  await first.page.click('#events-view [data-run*="job.yaml"]');
  await first.until("the events have something to start", () => /Created pod: count-/.test(document.getElementById("events-view").innerText));
  for (const [file, what] of [["counter.yaml", 'pod/counter-2 condition met'], ["access.yaml", "pod/reader condition met"]]) {
    const pod = what.slice(4, what.indexOf(" "));
    const said = await first.exec(`kubectl apply -f ${file} >/dev/null; for i in $(seq 50); do kubectl get pod ${pod} >/dev/null 2>&1 && break; sleep .2; done; kubectl wait --for=condition=ready pod/${pod} --timeout=30s`);
    first.report(said.includes(what), `${file} works${said.includes(what) ? "" : `: ${said}`}`);
  }
  const no = await first.exec("kubectl delete pod reader --as=system:serviceaccount:default:reader 2>&1; kubectl get pods -o name --as=system:serviceaccount:default:reader | wc -l");
  first.report(/forbidden[\s\S]*\n[1-9]/i.test(no), `an account may only do what it was given${/forbidden/i.test(no) ? "" : `: ${no}`}`);
  await first.exec("kubectl apply -f limits.yaml");
  await first.until("too little memory is explained", () => [...document.querySelectorAll("#events-view .warning")].some((e) => /hungry/.test(e.innerText)));
  const why = await first.exec("kubectl get pod hungry -o 'jsonpath={.status.containerStatuses[0].lastState.terminated.reason}'");
  first.report(why === "OOMKilled", `as what it is${why === "OOMKilled" ? "" : `: ${why}`}`);
}

// An image as docker save writes it: busybox by another name, with a file of its own
async function imageFile({ architecture = "arm64" } = {}) {
  const block = (name, body) => {
    const head = Buffer.alloc(512), size = Buffer.byteLength(body);
    head.write(name);
    head.write("0000644\0" + "0000000\0".repeat(2) + size.toString(8).padStart(11, "0") + "\0" + "0".repeat(11) + "\0" + " ".repeat(8) + "0", 100);
    head.write("ustar\x0000", 257);
    head.write(head.reduce((sum, b) => sum + b, 0).toString(8).padStart(6, "0") + "\0 ", 148);
    return Buffer.concat([head, Buffer.from(body), Buffer.alloc((512 - (size % 512)) % 512)]);
  };
  const files = {}, tar = await readFile(join(import.meta.dirname, "images/busybox.tar"));
  for (let at = 0; at + 512 < tar.length && tar[at];) {
    const text = (from, to) => tar.toString("latin1", at + from, at + to).replace(/\0[\s\S]*$/, ""), size = parseInt(text(124, 136), 8) || 0;
    files[text(0, 100)] = tar.subarray(at + 512, at + 512 + size);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  const [{ Config, Layers }] = JSON.parse(files["manifest.json"]);
  const layers = [...Layers.map((_, i) => [`base${i}/layer.tar`, files[Layers[i]]]), ["mine/layer.tar", Buffer.concat([block("mine", "from my image\n"), Buffer.alloc(1024)])]];
  const config = JSON.stringify({ ...JSON.parse(files[Config]), architecture });
  const manifest = JSON.stringify([{ Config: "config.json", RepoTags: ["mine/box:1"], Layers: layers.map(([name]) => name) }]);
  return Buffer.concat([...layers.map(([name, body]) => block(name, body)), block("config.json", config), block("manifest.json", manifest), Buffer.alloc(1024)]);
}
async function ownImage(size) {
  const { newPage, tools } = await open(size), { page, until, exec, report } = tools(await newPage());
  await page.goto(url);
  await page.click("#more-examples");
  const drop = (name, bytes) => page.evaluate(([name, bytes]) => {
    const data = new DataTransfer();
    data.items.add(new File([Uint8Array.from(atob(bytes), (c) => c.charCodeAt(0))], name));
    document.body.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
  }, [name, bytes.toString("base64")]);
  await drop("mine.tar", await imageFile()); // before the cluster is there
  const said = (text) => document.querySelector("#images .said").innerText.includes(text);
  await until("an image is added", said, "mine/box:1 is ready to run");
  report(await page.evaluate(() => { const e = document.querySelector("#examples .dialog-body"); return e.scrollWidth <= e.clientWidth + 1; }), "its list fits the screen");
  await drop("amd.tar", await imageFile({ architecture: "amd64" }));
  await until("one for another processor is explained", said, "docker pull --platform linux/arm64");
  await drop("odd.tar", Buffer.from("not an archive"));
  await until("and so is another file", said, "odd.tar was not added");
  const run = "kubectl run try --image=mine/box:1 --restart=Never -- sh -c 'cat /mine; sleep 1000' >/dev/null; kubectl wait --for=condition=ready pod/try --timeout=30s >/dev/null; kubectl logs try";
  const got = await exec(run);
  report(got === "from my image", `a pod runs it${got === "from my image" ? "" : `: ${got}`}`);
  await until("it is kept", () => new Promise((ok) => { const o = indexedDB.open("k8s-in-a-tab"); o.onsuccess = () => { const q = o.result.transaction("state").objectStore("state").getAllKeys(); q.onsuccess = () => { o.result.close(); ok(q.result.length === 2); }; }; }));
  await page.waitForTimeout(3500); // the pod with it
  await page.reload();
  await until("the cluster comes back", ready);
  const again = await exec("kubectl wait --for=condition=ready pod/try --timeout=40s; kubectl logs try");
  report(/from my image/.test(again), `after a reload the pod runs again${/from my image/.test(again) ? "" : `: ${again}`}`);
}

// K9s is downloaded once: a second visit has it in the browser's storage
async function keeps(size) {
  const { newPage, tools } = await open(size), { page, until, tab, report } = tools(await newPage());
  await page.addInitScript(() => {
    localStorage.setItem("k8s-in-a-tab-about", "skip");
    globalThis.came = [0, 0]; // bytes: downloaded, kept
    new BroadcastChannel("k8s-in-a-tab-disk").onmessage = ({ data }) => { came[data.kept ? 1 : 0] += data.bytes / 1e6; };
    addEventListener("DOMContentLoaded", () => new MutationObserver(() => { globalThis.said = `${globalThis.said ?? ""}|${document.querySelector("#k9s-wait small").textContent}`; }).observe(document.getElementById("k9s-wait"), { subtree: true, childList: true, characterData: true }));
  });
  for (const time of ["first", "second"]) {
    await (time === "first" ? page.goto(url) : page.reload());
    await until(`a ${time} visit`, ready);
    await tab("k9s");
    await until("K9s opens", shows, ["k9s", "READY"]);
    await page.waitForTimeout(2000);
    const { came: [got, had], said } = await page.evaluate(() => ({ came, said: /the first time/.test(globalThis.said) }));
    report(time === "first" ? got > 50 : got < 6 && had > 50 && !said, `${got.toFixed(1)} MB of the disk downloaded, and ${had.toFixed(1)} MB kept${said ? ", with word of a first time" : ""}`);
  }
}

// Every example, and the commands to go on with: they are only there once they work
async function examples(size, list) {
  const { newPage, tools } = await open(size), { page, phone, until, tab, report } = tools(await newPage());
  const sh = (line) => page.evaluate((line) => demo.vm.exec("sh", ["-lc", `cd; ${line}`]).then((r) => ({ code: r.exitCode, said: (r.stdout + r.stderr).trim() })), line);
  const offered = (command) => [...document.querySelectorAll(".view:not([hidden]) .next [data-next]")].some((b) => b.dataset.next === command && b.checkVisibility());
  await page.goto(url);
  await until("the cluster is ready for examples", ready);
  await page.click("#about .dialog-close button");
  if (phone) await tab("terminal");
  await page.click("#examples-open");
  report(await page.evaluate(() => [...document.querySelectorAll("#examples-list .example-then")].every((e) => !e.checkVisibility())), "nothing to go on with before an example runs");
  await page.click("#examples .dialog-close button");
  await tab("events");
  report(await page.evaluate(() => !document.querySelector("#events-view .next").checkVisibility()), "nor on the Events tab");
  for (const e of list) {
    const { code, said } = await sh(commandOf(e));
    report(!code, `${e.file} runs${code ? `: ${said}` : ""}`);
    for (const [command] of e.then) {
      await until(`then ${command}`, offered, command);
      const { code, said } = await sh(command);
      report(!code && said && !/No resources found|^Error/m.test(said), `works${code ? `: ${said}` : ""}`);
    }
    if (e === list[0]) {
      const [command] = e.then.find(([, works]) => !works); // one that stays
      await tab("diagram");
      await until("the diagram has them too", offered, command);
      report(await page.evaluate(() => { const n = document.querySelector("#diagram-view .next"); return document.documentElement.scrollWidth <= innerWidth && n.getBoundingClientRect().right <= innerWidth + 1; }), "in a row that fits");
      if (process.env.PICTURES) await page.screenshot({ path: `${process.env.PICTURES}/next-${size}-${e.file}.png` });
      await tab("events");
    }
    await sh(`kubectl delete --ignore-not-found -f ${e.file}`);
    await until("they go with the example", (file) => ![...document.querySelectorAll("#events-view .next [data-next]")].some((b) => file.includes(b.dataset.next)), e.then.map(([c]) => c));
  }
}

// A setup in a link: made on one page, and opened in a browser that has never been here
async function link(size) {
  const looks = () => ({
    tab: document.getElementById("side").dataset.view, theme: document.documentElement.dataset.theme, font: demo.term.options.fontSize, dog: document.getElementById("dog-toggle").ariaPressed,
    diagram: document.querySelector('#diagram-view [data-as][aria-pressed="true"]').dataset.as, system: document.querySelector("#diagram-view .check input").checked, k9s: document.getElementById("k9s-view").dataset.mode,
    panel: document.documentElement.dataset.panel ?? (matchMedia("(max-width: 760px)").matches ? "" : Math.round(100 * document.getElementById("side").getBoundingClientRect().width / innerWidth)),
  });
  const a = await open(size), first = a.tools(await a.newPage()), { page, phone, tab, report } = first;
  await page.goto(url);
  await first.until("a page to share", ready);
  await page.click("#about .dialog-close button");
  for (const id of ["font-larger", "font-larger", "dog-toggle", "theme"]) await page.locator(`#${id}`).dispatchEvent("click");
  if (!phone) await page.locator("#splitter").press("Shift+ArrowLeft");
  await tab("diagram");
  await page.click('[data-as="nodes"]');
  await page.click("#diagram-view .check input");
  await tab("k9s");
  await page.click('[data-k9s="web"]');
  await page.evaluate(() => { navigator.clipboard.writeText = async (text) => { globalThis.copied = text; }; }); // the pages share one clipboard
  if (phone) await page.click("#about-open").then(() => page.click("#share-this"));
  else await page.click("#share-open");
  await first.until("a click copies a link", () => /copied/.test(document.getElementById("toast-text").innerText));
  const plain = await page.evaluate(() => globalThis.copied), made = `${plain}&run=web.yaml`, wanted = await page.evaluate(looks);
  report(/tab=k9s&diagram=nodes&system=on&k9s=web&(panel=\d+&)?theme=dark&font=16&dog=off$/.test(plain), `the setup is in it: ${plain.slice(url.length)}`);
  await page.close();

  const b = await open(size), second = b.tools(await b.newPage());
  await second.page.goto(made);
  await second.until("the link opens", ready);
  const got = await second.page.evaluate(looks);
  report(JSON.stringify(got) === JSON.stringify(wanted), `the page is the same${JSON.stringify(got) === JSON.stringify(wanted) ? "" : `: ${JSON.stringify([wanted, got])}`}`);
  await second.until("its example runs", shows, ["term", "deployment.apps/web created"]);
  report(second.page.url() === plain && !(await second.page.evaluate(() => document.getElementById("about").open)), "once, with no guide before it");
  const saved = await second.page.evaluate(() => Object.keys(localStorage).filter((k) => !k.includes("-doing-")).join());
  report(!saved, `and nothing of it is remembered${saved && `: ${saved}`}`);
  await second.page.click("#theme");
  await second.page.reload();
  await second.until("after a change", ready);
  report(await second.page.evaluate(() => document.documentElement.dataset.theme) === "light" && !second.page.url().includes("theme"), "the change counts, not the link");
  await second.page.goto(`${url}?tab=nowhere&theme=%3Cb%3E&font=900&panel=0&run=rm%20-rf&diagram=x`);
  await second.until("a link with other values", ready);
  report(await second.page.evaluate(() => demo.term.options.fontSize === 14 && document.getElementById("side").dataset.view === "diagram"), "changes nothing");
}

const ended = await Promise.allSettled([visit("desktop"), visit("phone"), crash(), ownImage("desktop"), ownImage("phone")]);
ended.push(...await Promise.allSettled([link("desktop"), link("phone")])); // each has a machine, so not all at once
ended.push(...await Promise.allSettled([examples("desktop", EXAMPLES.slice(0, 5)), examples("phone", EXAMPLES.slice(5)), keeps("desktop"), keeps("phone")]));
for (const { reason } of ended) if (reason) { failed = true; console.log("FAILED", reason.message); }
await browser.close();
server.kill();
process.exit(failed ? 1 : 0);
