import { checkSupport, createKernel } from "./unkernel/web.mjs";
import { Terminal } from "./xterm/xterm.mjs";
import { FitAddon } from "./xterm/addon-fit.mjs";
import { download, fetchSteadily, get, reloadForIsolation, report, startAfresh, startWorker } from "./machine.js";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const touch = matchMedia("(pointer: coarse)");

const COMMANDS = [
  ["Open K9s", innerWidth < 600 ? "k9s --headless" : "k9s"],
  ["Start three web servers", "kubectl apply -f web.yaml"],
  ["Ask one for its page", "curl localhost:30080"],
  ["Delete a pod, and see it replaced", "kubectl delete --wait=false $(kubectl get pods -l app=web -o name | head -n1)"],
  ["Scale to eight", "kubectl scale deployment web --replicas=8"],
  ["Run a job", "kubectl replace --force -f job.yaml"],
  ["Clear everything", "kubectl delete -f web.yaml -f job.yaml --ignore-not-found"],
];

// The terminal's colours; its ground and text are the page's
const COLORS = {
  black: "#1b1f27", red: "#ff6b6b", green: "#4ccf8a", yellow: "#f0c24b", blue: "#6c9bff", magenta: "#d08bff", cyan: "#3fd0d4", white: "#d5dbe6",
  brightBlack: "#7a8599", brightRed: "#ff8f8f", brightGreen: "#7ce3ab", brightYellow: "#ffd976", brightBlue: "#93b6ff", brightMagenta: "#e0b0ff", brightCyan: "#7ce7ea", brightWhite: "#ffffff",
};
function terminalTheme() {
  const css = getComputedStyle(root), ink = css.getPropertyValue("--screen-ink").trim();
  return { ...COLORS, background: css.getPropertyValue("--screen").trim(), foreground: ink, cursor: ink, selectionBackground: "#6c9bff66" };
}

function status(stage, detail = "") {
  if ($("stage").textContent !== stage) $("stage").textContent = stage;
  $("detail").textContent = detail;
}
function failed(text, keep) {
  status(text);
  $("progress").hidden = true;
  $("loading").hidden = false;
  $("terminal").classList.add("waiting");
  $("again").hidden = false;
  $("again").onclick = () => startAfresh(keep);
}
report({ status, progress: (to) => { $("progress").value = to; } });

let hiding;
function note(text) {
  $("note").textContent = text;
  $("note").hidden = false;
  clearTimeout(hiding);
  hiding = setTimeout(() => { $("note").hidden = true; }, 4000);
}

// The pods, as heptagons. `watch-pods` in the machine prints a line for each change.
const pods = new Map();
function stateOf(pod) {
  if (pod.phase === "Terminating") return "ending";
  if (pod.phase === "Failed" || /BackOff|Err/.test(pod.why ?? "")) return "failing";
  if (pod.phase === "Succeeded") return "done";
  return pod.ready ? "ready" : "starting";
}
const WORDS = { ready: "ready", starting: "starting", done: "done", failing: "failing", ending: "ending" };
function show({ type, pod }) {
  let el = pods.get(pod.uid)?.el;
  if (type === "DELETED") {
    el?.remove();
    pods.delete(pod.uid);
  } else {
    if (!el) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.className = "pod arriving";
      button.type = "button";
      button.append("", document.createElement("small"));
      button.onclick = () => run(`kubectl describe pod ${pod.name} -n ${pod.namespace}`);
      item.append(button);
      $("pods").append(item);
      el = item;
    }
    pods.set(pod.uid, { el, pod });
    const button = el.firstChild, state = stateOf(pod);
    button.dataset.state = state;
    button.firstChild.data = pod.name.split("-")[0].slice(0, 7);
    button.lastChild.textContent = pod.name.split("-").at(-1).slice(-4);
    button.title = `${pod.name}: ${pod.why || WORDS[state]}${pod.restarts ? `, ${pod.restarts} restarts` : ""}`;
    button.setAttribute("aria-label", button.title);
  }
  const states = [...pods.values()].map(({ pod }) => stateOf(pod));
  $("count").textContent = Object.entries(WORDS).map(([state, word]) => [states.filter((s) => s === state).length, word])
    .filter(([n]) => n).map(([n, word]) => `${n} ${word}`).join(", ");
}
async function watchPods(vm) {
  for (;;) {
    const watcher = await vm.spawn("watch-pods", [], { pty: false });
    pods.forEach(({ el }) => el.remove()); // a new watch starts with all of them
    pods.clear();
    let rest = "";
    const decoder = new TextDecoder();
    await (watcher.stdout ?? watcher.output).pipeTo(new WritableStream({
      write(chunk) {
        const lines = (rest + decoder.decode(chunk, { stream: true })).split("\n");
        rest = lines.pop();
        for (const line of lines) if (line.trim()) show(JSON.parse(line));
      },
    })).catch(console.debug);
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
}

let runNow = null, pending = null;
function run(line) {
  if (runNow) return runNow(line);
  pending = line;
  note("That will run once the cluster is up.");
}

let ctrl = false;
function setCtrl(on) {
  ctrl = on;
  $("keys").querySelector("[data-key=ctrl]").setAttribute("aria-pressed", String(on));
}

async function main() {
  for (const [i, [label, command]] of COMMANDS.entries()) {
    const button = document.createElement("button");
    Object.assign(button, { type: "button", textContent: label, title: command, className: i ? "" : "main", onclick: () => run(command) });
    $("commands").append(button);
  }
  const worker = startWorker();
  const term = new Terminal({
    fontSize: innerWidth < 600 ? 12 : 14, disableStdin: true, theme: terminalTheme(),
    minimumContrastRatio: 4.5, drawBoldTextInBrightColors: false,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.open($("terminal"));
  new ResizeObserver(() => fit.fit()).observe($("terminal"));
  const label = () => {
    const to = root.dataset.theme === "dark" ? "light" : "dark";
    $("theme").title = `Switch to the ${to} theme`;
    $("theme").setAttribute("aria-label", $("theme").title);
    return to;
  };
  label();
  $("theme").onclick = () => {
    root.dataset.theme = label();
    try { localStorage.setItem("k8s-in-a-tab-theme", root.dataset.theme); } catch {}
    label();
    term.options.theme = terminalTheme();
  };
  const focus = () => touch.matches || term.focus(); // it would open a touch screen's keyboard

  const support = await checkSupport().catch(() => null);
  if (support?.ok === false) return failed(`This browser can't run it (${support.problems?.join("; ") || "it is missing features"}). Update it, or try another one.`);
  const info = await get("machine.json", (res) => res.json());
  $("versions").textContent = `K9s ${info.versions.k9s}, kubectl ${info.versions.kubectl.replace(/^v/, "")}`;
  if (reloadForIsolation(await worker)) return;
  if (!crossOriginIsolated) return failed("The page couldn't set itself up. It needs a service worker, which some browsers block in private windows.");

  const snapshot = await download(info.snapshotParts, info);
  status("Starting the machine…");
  $("progress").value = 0.9;
  const vm = await createKernel({
    kernel: await fetchSteadily("unkernel/unkernel.wasm"),
    distro: {
      kind: "http", url: new URL(info.disk, location.href).href, readOnly: true, sha256: info.distroSha256,
      ignoreValidator: true, // GitHub Pages' edge nodes disagree on ETags
    },
    memoryMiB: info.memoryMiB, cpus: info.cpus, restore: snapshot, transferRestore: true, worker: true,
    // The machine was saved with a network device, so it needs one: to a proxy that is never there
    net: { kind: "net", backend: { kind: "wisp", servers: "wss://127.0.0.1:9/" } },
    log: () => {},
  });

  const PROMPT = /\x1b\]133;B\x07(\x1b\[[0-9;?]*[A-Za-z])*$/; // see ../machine/prompt.sh
  let pty = null, atPrompt = false, queued = null, echoed = null, entered = null, prompted;
  const prompt = new Promise((resolve) => (prompted = resolve));
  const plain = (text) => text.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b./g, "");
  async function startShell() {
    const shell = pty = await vm.spawn(undefined, undefined, { cols: term.cols, rows: term.rows });
    const decoder = new TextDecoder(), began = Date.now();
    shell.output.pipeTo(new WritableStream({
      write(chunk) {
        term.write(chunk);
        const raw = decoder.decode(chunk, { stream: true }), text = plain(raw);
        if (echoed) return echoed(text);
        if (text.includes("\n")) entered?.();
        if (PROMPT.test(raw)) atPrompt = true;
        else if (text) atPrompt = false;
        if (!atPrompt) return;
        prompted();
        const line = queued;
        queued = null;
        if (line) type(line);
      },
    })).catch(() => {});
    await shell.ended.catch(() => {});
    pty = null;
    atPrompt = false;
    if (Date.now() - began < 2000) return term.write("\r\nThe shell keeps ending. Reload the page to start again.\r\n");
    term.write("\r\n");
    startShell();
  }
  const send = (data) => {
    if (ctrl && data.length === 1) {
      data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
      setCtrl(false);
    }
    pty?.write(data);
  };
  term.onData(send);
  term.onResize(({ cols, rows }) => pty?.resize(cols, rows));
  fit.fit();
  startShell();
  await Promise.race([prompt, new Promise((resolve) => setTimeout(resolve, 5000))]);
  $("loading").hidden = true;
  $("terminal").classList.remove("waiting");
  root.classList.add("ready");
  term.options.disableStdin = false;
  term.options.cursorBlink = true;
  focus();

  // K9s has the whole screen, which programs do with the terminal's other buffer
  const inK9s = () => term.buffer.active.type === "alternate";
  let k9sOpened = false;
  term.buffer.onBufferChange(() => {
    root.classList.toggle("k9s", inK9s());
    k9sOpened ||= inK9s();
    if (inK9s() && queued) quitK9s(); // chosen while K9s was still loading
  });
  let quitting = false;
  const quitK9s = async () => {
    if (quitting) return;
    quitting = true;
    for (let i = 0; i < 10 && inK9s(); i++) { // it takes no keys while it starts
      for (const keys of ["\x1b", "\x1b", ":quit", "\r"]) {
        if (inK9s()) pty?.write(keys);
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    quitting = false;
  };
  for (const button of $("k9s-keys").children) {
    button.onmousedown = (event) => event.preventDefault(); // the terminal keeps the focus
    button.onclick = () => ("quit" in button.dataset ? quitK9s() : pty?.write(button.dataset.keys));
  }
  const arrow = (letter) => () => pty?.write((term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + letter);
  const keys = {
    esc: () => send("\x1b"), tab: () => send("\t"), ctrl: () => setCtrl(!ctrl), enter: () => send("\r"),
    up: arrow("A"), down: arrow("B"), right: arrow("C"), left: arrow("D"),
  };
  for (const button of $("keys").children) {
    button.onmousedown = (event) => event.preventDefault();
    button.onclick = keys[button.dataset.key];
  }
  setUpTouch(term, (up) => (inK9s() ? keys[up ? "up" : "down"]() : term.scrollLines(up ? -1 : 1)));

  function type(line) {
    focus();
    if (line.startsWith("k9s") && !k9sOpened) note("K9s is loading: about 60 MB, the first time.");
    if (!atPrompt) {
      queued = line;
      if (inK9s()) quitK9s();
      else note("That will run when the current command finishes.");
      return;
    }
    atPrompt = false;
    enter(line);
  }
  // The shell drops some of what arrives as it takes the terminal back around its
  // prompt. So press Enter only once the whole line shows, else type it again.
  async function enter(line) {
    const bare = (text) => text.replace(/[\s\x00-\x1f]/g, "");
    const within = (ms, start) => new Promise((resolve) => { setTimeout(() => resolve(false), ms); start(() => resolve(true)); });
    for (let i = 0; i < 5; i++) {
      let shown = "";
      const whole = await within(1000, (done) => {
        echoed = (text) => { if (bare(shown += text).includes(bare(line))) done(); };
        pty?.write((i ? "\x15" : "") + line);
      });
      if (whole) break;
    }
    echoed = null;
    for (let i = 0; i < 5; i++) if (await within(1000, (done) => { entered = done; pty?.write("\r"); })) break;
    entered = null;
  }
  runNow = type;
  if (pending) type(pending);
  globalThis.demo = { vm, term, pods };
  watchPods(vm).catch(console.error);
}

// A drag scrolls the text, or moves K9s' selection. The page gets out of the way
// of a touch screen's keyboard.
function setUpTouch(term, line) {
  const box = $("terminal");
  let y = null;
  box.addEventListener("touchstart", (e) => { y = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
  box.addEventListener("touchmove", (e) => {
    if (y === null) return;
    const height = box.querySelector(".xterm-screen").clientHeight / term.rows;
    for (const at = e.touches[0].clientY; Math.abs(at - y) >= height;) {
      line(at > y);
      y += Math.sign(at - y) * height;
    }
  }, { passive: true });
  const typing = () => root.classList.toggle("typing", touch.matches && document.activeElement === term.textarea);
  term.textarea.addEventListener("focus", typing);
  term.textarea.addEventListener("blur", typing);
  const visible = window.visualViewport;
  visible?.addEventListener("resize", () => {
    const covered = visible.scale === 1 && innerHeight - visible.height > 100;
    if (covered) root.style.setProperty("--visible", `${Math.round(visible.height)}px`);
    else root.style.removeProperty("--visible");
    if (covered) scrollTo(0, 0); // iPhones push the page up for the keyboard
  });
}

main().catch((err) => {
  console.error(err);
  failed(`Something went wrong: ${err.message}`, err.download);
});
