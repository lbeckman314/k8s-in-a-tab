// The page: the layout, the terminal, and what connects them. Much of the layout comes
// from the browser demo of nf-ga4gh (https://github.com/nextflow-io/nf-ga4gh, Apache License 2.0).
import { checkSupport, createKernel } from "./unkernel/web.mjs";
import { Terminal } from "./xterm/xterm.mjs";
import { FitAddon } from "./xterm/addon-fit.mjs";
import { cluster, follow, icon, onChange } from "./cluster.js";
import { setUpDiagram } from "./diagram.js";
import { setUpK9sWeb } from "./k9s-web.js";
import { setUpImages } from "./images.js";
import { forget, keep } from "./state.js";
import { setUpEvents } from "./events.js";
import { BASICS, CHAOS, colored, commandOf, EXAMPLES, nextOf } from "./examples.js";
import { startDog } from "./dog.js";
import { startLoading } from "./loading.js";
import { download, fetchSteadily, get, reloadForIsolation, report, startAfresh, startWorker } from "./machine.js";
import { setUpMetrics } from "./metrics.js";
import { copyLink, linked, unlink } from "./share.js";

const $ = (id) => document.getElementById(id);
const root = document.documentElement;
const touch = matchMedia("(pointer: coarse)"), phone = matchMedia("(max-width: 760px)"), calm = matchMedia("(prefers-reduced-motion: reduce)");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What the page remembers. Other pages can be on the same domain, so its names are its own.
const kept = {
  get(name) { try { return localStorage.getItem(`k8s-in-a-tab-${name}`); } catch { return null; } },
  set(name, value) { try { value === null ? localStorage.removeItem(`k8s-in-a-tab-${name}`) : localStorage.setItem(`k8s-in-a-tab-${name}`, value); } catch {} },
};

let term, k9s = null;
const terminals = () => [term, k9s?.term].filter(Boolean);
const focusTerminal = () => touch.matches || $("terminal").classList.contains("waiting") || term?.focus(); // it would open a touch screen's keyboard

// How far the machine has got: under the wave, and in the pill where another view covers that
let loading = null, pending = null;
function status(stage, detail = "") {
  $("error").hidden = true;
  delete $("loading").dataset.failed;
  showToast();
  if (pending) [stage, detail] = [`Up next: ${pending}`, ""];
  for (const [first, second] of [$("toast-text").children, $("loading").querySelectorAll("p[role], small")]) {
    if (first.textContent !== stage) first.textContent = stage;
    second.textContent = detail;
  }
}
function progress(fraction) {
  $("progress").value = $("loading").querySelector("progress").value = fraction;
  loading?.progress(fraction);
}
report({ status, progress });
function showToast(again = false) {
  const el = $("toast");
  clearTimeout(toast.timer);
  if (!el.hidden && !el.classList.contains("closing") && !again) return;
  el.hidden = false;
  el.classList.remove("opening", "closing");
  void el.offsetWidth; // from the start, if it was already opening
  el.classList.add("opening");
}
function hideToast() {
  const el = $("toast");
  clearTimeout(toast.timer);
  if (el.hidden) return;
  el.classList.remove("opening");
  el.classList.add("closing");
  const closed = () => { if (el.classList.contains("closing")) el.hidden = true; };
  el.onanimationend = (e) => e.target === el && closed();
  toast.timer = setTimeout(closed, 1000); // a tab in the background doesn't animate
}
function toast(text, seconds = 6) {
  if (loading) return; // the pill shows how far the machine has got
  $("toast").classList.remove("loading");
  $("toast-text").children[0].textContent = text;
  $("toast-text").children[1].textContent = "";
  showToast();
  toast.timer = setTimeout(hideToast, seconds * 1000);
}
function failed(text) {
  loading?.stop();
  loading = null;
  $("loading").dataset.failed = "";
  $("toast").hidden = true;
  $("terminal").classList.add("waiting");
  $("loading").hidden = false;
  for (const id of ["about", "examples"]) $(id).close(); // these would be over the message
  $("error-text").textContent = text;
  $("error").hidden = false;
  showView("terminal");
}
const covered = () => ["about", "examples"].some((id) => $(id).open);
function animate() {
  const [picture, box] = $("loading").children;
  loading = startLoading(picture, () => covered() || (phone.matches && root.dataset.view !== "terminal"), box);
}
function offerReload(keep) {
  $("try-again").hidden = false;
  $("try-again").onclick = () => {
    $("try-again").disabled = true;
    startAfresh(keep);
  };
}

const setIcon = (button, name) => button.querySelector("use").setAttribute("href", `icons.svg#${name}`);
function setLabel(button, label) {
  button.setAttribute("aria-label", label);
  button.title = label;
}

const COLORS = {
  black: "#1b1f27", red: "#ff6b6b", green: "#4ccf8a", yellow: "#f0c24b", blue: "#6c9bff", magenta: "#d08bff", cyan: "#3fd0d4", white: "#d5dbe6",
  brightBlack: "#7a8599", brightRed: "#ff8f8f", brightGreen: "#7ce3ab", brightYellow: "#ffd976", brightBlue: "#93b6ff", brightMagenta: "#e0b0ff", brightCyan: "#7ce7ea", brightWhite: "#ffffff",
};
function terminalTheme() {
  const css = getComputedStyle(root), ink = css.getPropertyValue("--term-fg").trim();
  return { ...COLORS, background: css.getPropertyValue("--term").trim(), foreground: ink, cursor: ink, selectionBackground: "#6c9bff66" };
}
function setUpThemes() {
  const show = () => {
    const light = root.dataset.theme === "light";
    setIcon($("theme"), light ? "moon" : "sun");
    setLabel($("theme"), light ? "Switch to the dark theme" : "Switch to the light theme");
  };
  show();
  $("theme").onclick = () => {
    root.dataset.theme = root.dataset.theme === "light" ? "dark" : "light";
    kept.set("theme", root.dataset.theme);
    unlink("theme");
    show();
    for (const t of terminals()) t.options.theme = terminalTheme();
  };
}

// Hiding and resizing the panel; the page remembers both
const PANEL = [10, 90]; // in a link, its part of the window's width, in percent
const viewChanged = () => document.dispatchEvent(new Event("viewchange"));
function setUpPanel() {
  const toggle = $("panel"), splitter = $("splitter");
  const show = () => {
    const hidden = root.dataset.panel === "hidden";
    setIcon(toggle, hidden ? "layout-sidebar-right-expand" : "layout-sidebar-right-collapse");
    setLabel(toggle, hidden ? "Show the panel" : "Hide the panel");
    toggle.setAttribute("aria-expanded", String(!hidden));
  };
  const set = (hidden) => {
    if (hidden) root.dataset.panel = "hidden";
    else delete root.dataset.panel;
    kept.set("panel", hidden ? "hidden" : null);
    unlink("panel");
    show();
    viewChanged();
  };
  show();
  toggle.onclick = () => set(root.dataset.panel !== "hidden");
  $("panel-close").onclick = () => { set(true); toggle.focus(); };
  const width = (px) => {
    const w = Math.round(Math.min(Math.max(px, 256), innerWidth - 320));
    root.style.setProperty("--panel", `${w}px`);
    kept.set("panel-width", String(w));
    unlink("panel");
  };
  const share = linked("panel", PANEL), saved = Number(kept.get("panel-width"));
  if (share) root.style.setProperty("--panel", `${share}vw`);
  else if (saved) root.style.setProperty("--panel", `${saved}px`);
  splitter.onpointerdown = (e) => {
    splitter.setPointerCapture(e.pointerId);
    splitter.classList.add("dragging");
    document.body.classList.add("resizing");
  };
  splitter.onpointermove = (e) => { if (splitter.hasPointerCapture(e.pointerId)) width(innerWidth - e.clientX - 3); };
  splitter.onpointerup = splitter.onpointercancel = () => {
    splitter.classList.remove("dragging");
    document.body.classList.remove("resizing");
  };
  splitter.ondblclick = () => { root.style.removeProperty("--panel"); kept.set("panel-width", null); unlink("panel"); };
  splitter.onkeydown = (e) => {
    const step = { ArrowLeft: 1, ArrowRight: -1 }[e.key] * (e.shiftKey ? 128 : 32);
    if (!step) return;
    width($("side").getBoundingClientRect().width + step);
    e.preventDefault();
  };
}

// The panel's tabs. On phones the bottom tabs pick one view, the terminal's too.
const VIEWS = ["diagram", "k9s", "metrics", "events"];
function select(view, focus = false, keep = true) {
  for (const v of VIEWS) {
    const tab = $(`tab-${v}`), on = v === view;
    tab.setAttribute("aria-selected", String(on));
    tab.tabIndex = on ? 0 : -1;
    $(`${v}-view`).hidden = !on;
    if (on && focus) tab.focus();
  }
  $("side").dataset.view = view;
  if (keep) {
    kept.set("tab", view);
    unlink("tab");
  }
  viewChanged();
}
function showView(view, keep = true) {
  root.dataset.view = view;
  for (const b of $("views").children) {
    if (b.dataset.view === view) b.setAttribute("aria-current", "page");
    else b.removeAttribute("aria-current");
  }
  if (view === "terminal") return viewChanged();
  if (root.dataset.panel === "hidden" && !phone.matches) $("panel").click();
  select(view, false, keep);
}
function setUpViews() {
  for (const v of VIEWS) {
    $(`tab-${v}`).onclick = () => select(v);
    $(`tab-${v}`).onkeydown = (e) => {
      const by = { ArrowRight: 1, ArrowLeft: VIEWS.length - 1 }[e.key];
      if (by) { e.preventDefault(); select(VIEWS[(VIEWS.indexOf(v) + by) % VIEWS.length], true); }
    };
  }
  for (const b of $("views").children) b.onclick = () => showView(b.dataset.view);
  const share = linked("tab", VIEWS);
  select(share ?? (VIEWS.includes(kept.get("tab")) ? kept.get("tab") : "diagram"), false, false);
  showView("terminal");
  if (share && phone.matches) showView(share, false);
}
const visible = (view) => $("side").dataset.view === view && (phone.matches ? root.dataset.view === view : root.dataset.panel !== "hidden");

// The dog walks on top of the terminal's commands; on phones on K9s' keys too, while
// that loads
function setUpDog() {
  let dog = null, soon;
  const floor = () => {
    const pill = $("toast"); // it walks on top of a message, not over it
    if (!pill.hidden && (!phone.matches || (root.dataset.view === "terminal" && !root.hasAttribute("data-typing")))) {
      const { left, right, top } = pill.getBoundingClientRect();
      if (right - left > 130) return { left: left + 12, right: right - 12, bottom: top + 1 };
    }
    if (root.hasAttribute("data-typing")) return null;
    const over = !phone.matches || root.dataset.view === "terminal" ? document.querySelector(".commands")
      : visible("k9s") && !$("k9s-wait").hidden ? $("k9s-keys") : null;
    if (!over?.getClientRects().length) return null;
    const { left, right, top } = over.getBoundingClientRect();
    return { left: left + 18, right: right - 18, bottom: top + 1 };
  };
  const button = $("dog-toggle");
  let gone = null; // the one on its way out
  const set = (on, flies) => {
    button.setAttribute("aria-pressed", String(on));
    setLabel(button, on ? "Send the dog away" : "Call the dog");
    if (on) gone?.stop();
    else if (flies) dog?.leave();
    gone = dog;
    dog = on ? startDog($("dog"), floor, flies) : null;
  };
  button.onclick = () => {
    const on = !dog;
    kept.set("dog", on ? null : "off");
    unlink("dog");
    set(on, true);
  };
  set((linked("dog", ["on", "off"]) ?? kept.get("dog")) !== "off", false);
  $("terminal").addEventListener("keydown", () => dog?.rest(), true);
  // it stays up a while once the machine is there
  new MutationObserver(() => {
    clearTimeout(soon);
    if ($("loading").hidden) soon = setTimeout(() => dog?.rest(), 30000);
  }).observe($("loading"), { attributes: true, attributeFilter: ["hidden"] });
}

const FONT = { default: 14, min: 8, max: 28 };
function setUpFontSize(fit) {
  const show = () => {
    const size = term.options.fontSize;
    $("font-smaller").disabled = size <= FONT.min;
    $("font-larger").disabled = size >= FONT.max;
    setLabel($("font-smaller"), `Smaller terminal text (now ${size} px)`);
    setLabel($("font-larger"), `Larger terminal text (now ${size} px)`);
  };
  const change = (by) => {
    term.options.fontSize = Math.min(FONT.max, Math.max(FONT.min, term.options.fontSize + by));
    kept.set("font", term.options.fontSize === FONT.default ? null : String(term.options.fontSize));
    unlink("font");
    fit();
    show();
    focusTerminal();
  };
  $("font-smaller").onclick = () => change(-1);
  $("font-larger").onclick = () => change(+1);
  show();
}

// Commands from the page's buttons run in the terminal: at once if the machine is
// up, else as soon as it is
let runNow = null;
function run(line, see = false) {
  if (see || !["diagram", "events"].includes(root.dataset.view)) showView("terminal"); // what these start is followed there
  if (runNow) return runNow(line);
  pending = line;
  status();
}

function setUpDialogs() {
  const about = $("about"), examples = $("examples");
  for (const dialog of [about, examples]) {
    dialog.addEventListener("click", (e) => { if (e.target === dialog) dialog.close(); }); // outside of it
    dialog.addEventListener("close", focusTerminal);
    dialog.addEventListener("click", (e) => {
      const command = e.target.closest("[data-cmd]");
      if (!command) return;
      dialog.close();
      run(command.dataset.cmd);
    });
  }
  $("about-open").onclick = () => about.showModal();
  $("examples-open").onclick = () => openExamples();
  $("more-examples").onclick = () => { about.close(); openExamples(); };
  for (const link of about.querySelectorAll("[data-show]")) {
    link.onclick = () => {
      about.close();
      showView(link.dataset.show);
      if (!phone.matches) $(`tab-${link.dataset.show}`).focus();
    };
  }
  $("about-skip").checked = kept.get("about") === "skip";
  $("about-skip").onchange = () => kept.set("about", $("about-skip").checked ? "skip" : null);
  globalThis.early?.click(); // chosen before this script was there
  renews($("new-cluster"), (sure) => { $("new-cluster").textContent = sure ? "Really delete this one?" : "Start a new cluster"; });
  renews($("renew"), (sure) => {
    setLabel($("renew"), sure ? "Delete this cluster and start a new one" : "Start a new cluster");
    if (sure) toast("Press again to delete this cluster and your files, and start a new one.", 5);
  });
}

// A button that starts a new cluster in place of this one, when it is pressed twice
function renews(button, show) {
  button.onclick = () => {
    if (loading) return; // there is none yet
    if (button.dataset.sure) {
      button.disabled = true;
      return forget().catch(console.debug).then(() => location.reload());
    }
    button.dataset.sure = "1";
    show(true);
    setTimeout(() => { delete button.dataset.sure; show(false); }, 5000);
  };
}

// The setup that a link has (share.js), as far as it is not what a first visit has
function setup() {
  const as = document.querySelector('#diagram-view [data-as][aria-pressed="true"]').dataset.as, set = (value, first) => (value === first ? null : value);
  const width = root.style.getPropertyValue("--panel") && !phone.matches ? Math.round(100 * $("side").getBoundingClientRect().width / innerWidth) : null;
  return {
    tab: set($("side").dataset.view, VIEWS[0]),
    diagram: set(as, "map"),
    system: document.querySelector("#diagram-view .check input").checked ? "on" : null,
    k9s: document.querySelector('[data-k9s="web"]').ariaPressed === "true" ? "web" : null,
    panel: root.dataset.panel === "hidden" ? "hidden" : width || null,
    theme: set(root.dataset.theme, "light"),
    font: set(term.options.fontSize, FONT.default),
    dog: set($("dog-toggle").ariaPressed, "true") && "off",
  };
}
function setUpSharing() {
  const copy = () => copyLink(setup(), (text) => toast(text, 3));
  $("share-open").onclick = copy;
  $("share-this").onclick = () => { $("about").close(); copy(); };
}

const images = setUpImages($("images"), { open: () => { $("about").close(); if (!$("examples").open) openExamples(); } });
function openExamples() {
  if (!$("examples-list").children.length) {
    for (const line of BASICS) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = button.dataset.cmd = line;
      $("basics").append(button, " ");
    }
    for (const example of EXAMPLES) {
      const { file, name, text } = example, command = commandOf(example);
      const li = document.createElement("li");
      if (example.chaos) li.className = "chaos";
      li.innerHTML = `<h3>${name} <code>${file}</code>${example.chaos ? ` <span class="tag">${icon(CHAOS)}fails on purpose</span>` : ""}</h3><p></p><div class="example-buttons">
        <button type="button" class="primary"><svg class="icon" aria-hidden="true"><use href="icons.svg#player-play"/></svg>Run</button>
        <button type="button" aria-expanded="false"><svg class="icon" aria-hidden="true"><use href="icons.svg#file-code"/></svg>Show the file</button></div>
        <div class="code" hidden><pre tabindex="0"><code></code></pre></div><p class="example-then hint">Then try </p>`;
      li.querySelector("p").textContent = text;
      const [go, look] = li.querySelectorAll("button");
      go.dataset.cmd = go.title = command;
      look.onclick = async () => {
        const box = li.querySelector(".code"), code = box.querySelector("code");
        box.hidden = !box.hidden;
        look.setAttribute("aria-expanded", String(!box.hidden));
        look.lastChild.data = box.hidden ? "Show the file" : "Hide the file";
        if (!code.firstChild) code.replaceChildren(colored(await get(`examples/${file}`, (res) => res.text()).catch((err) => `${err.message}`)));
      };
      const more = li.querySelector(".example-then"), next = () => { // only what works by now
        const commands = nextOf(example), said = commands.join("\n");
        more.hidden = !said;
        if (more.last === said) return;
        more.last = said;
        more.replaceChildren("Then try ", ...commands.flatMap((command) => {
          const button = document.createElement("button");
          button.type = "button";
          button.textContent = button.dataset.cmd = command;
          return [button, " "];
        }));
      };
      onChange((what) => what.has("objects") && next());
      next();
      $("examples-list").append(li);
    }
  }
  $("examples").showModal();
}

// A browser that runs out of memory closes or reloads the page, which would then start
// the machine, and run out, again and again. So the page leaves a note while it is open
// and takes it back when it is left the usual way. A page that finds a note, and no
// other tab that holds its lock, asks before it starts again.
const id = Math.random().toString(36).slice(2);
let doing = null;
function note(what) {
  doing = what;
  kept.set(`doing-${id}`, JSON.stringify({ what, at: Date.now() }));
}
const clearNote = () => kept.set(`doing-${id}`, null);
addEventListener("pagehide", clearNote);
addEventListener("pageshow", (e) => { if (e.persisted && doing) note(doing); });
setInterval(() => doing && note(doing), 60_000);
async function closedWhile() {
  const { held = [] } = (await navigator.locks?.query().catch(() => null)) ?? {};
  navigator.locks?.request(`k8s-in-a-tab-${id}`, () => new Promise(() => {})).catch(() => {}); // for as long as the page is open
  let found = null;
  try {
    for (const key of Object.keys(localStorage).filter((k) => k.startsWith("k8s-in-a-tab-doing-"))) {
      if (held.some((lock) => lock.name === key.replace("doing-", ""))) continue; // another tab, which is fine
      const { what, at } = JSON.parse(localStorage.getItem(key)) ?? {};
      localStorage.removeItem(key);
      if (Date.now() - at < 10 * 60_000) found = what;
    }
  } catch {}
  return found;
}
async function askToTryAgain(what) {
  failed(`The browser closed this page while it was ${what}, probably because it ran out of memory. ` +
    "Closing other tabs can help. This time the page will try to use less.");
  $("try-again").hidden = false;
  $("start-over").hidden = false;
  await new Promise((resolve) => {
    $("try-again").onclick = resolve;
    $("start-over").onclick = () => forget().then(resolve);
  });
  $("try-again").hidden = $("start-over").hidden = true;
  animate();
  status("Getting ready…");
}

// A terminal in `box` that always fills it
function openTerminal(box, options) {
  const t = new Terminal({
    disableStdin: true, theme: terminalTheme(), minimumContrastRatio: 4.5, drawBoldTextInBrightColors: false, ...options,
  });
  const addon = new FitAddon();
  t.loadAddon(addon);
  t.open(box);
  const fit = () => { if (box.clientWidth > 50 && box.clientHeight > 50) addon.fit(); }; // not while it is hidden
  fit();
  new ResizeObserver(fit).observe(box);
  return { t, fit };
}

// K9s, in its tab: it starts the first time that is opened. Its program is downloaded
// before that, once the machine is up, unless the browser is to save data.
const K9S_BYTES = 60e6; // of the disk that it reads to start
function setUpK9s(vm) {
  const wait = $("k9s-wait"), [picture, box, text, bar, detail, start] = wait.children;
  let pty = null, fit, drawing = null;
  const say = (words, again = false) => {
    wait.hidden = false;
    text.textContent = words;
    start.hidden = !again;
    picture.hidden = box.hidden = bar.hidden = detail.hidden = true;
    drawing?.stop();
    drawing = null;
  };
  // K9s is on the machine's disk, which is downloaded where it is read, and kept: steady.js and keep.js, in unkernel's worker, say how much
  let got = 0, fresh = 0, // the bytes, and those that weren't kept: a few can be missing
    ahead = false, here = false; // its program: being read before it is needed, and all of it read
  const net = navigator.connection;
  async function fetchAhead() {
    if (pty || mode === "web" || net?.saveData || net?.type === "cellular" || /2g|3g/.test(net?.effectiveType)) return;
    ahead = true;
    got = 0;
    const { exitCode } = await vm.exec("nice", ["-n", "19", "sh", "-c", "cat $(which k9s) > /dev/null"]);
    here = exitCode === 0;
  }
  new BroadcastChannel("k8s-in-a-tab-disk").onmessage = ({ data: { bytes, kept } }) => {
    got += bytes;
    if (!kept) fresh += bytes;
    if (!wait.hidden && !bar.hidden) far();
  };
  const far = () => {
    if (here) got = Math.max(got, K9S_BYTES);
    bar.value = Math.min(got / K9S_BYTES, 0.97); // the rest is for it to start
    drawing?.progress(bar.value);
    const mb = Math.round(got / 1e6), all = Math.round(K9S_BYTES / 1e6);
    text.textContent = mb < all ? "Loading K9s…" : "Starting K9s…";
    detail.textContent = fresh > K9S_BYTES / 10 && mb < all ? `${mb} of about ${all} MB, the first time` : "This takes a moment";
  };
  async function open() {
    if (pty) return;
    say("Loading K9s…");
    if (!ahead) got = 0;
    bar.removeAttribute("value"); // moves, until something comes
    detail.textContent = "This takes a moment";
    picture.hidden = box.hidden = bar.hidden = detail.hidden = false;
    drawing = startLoading(picture, () => !visible("k9s") || covered(), box);
    if (ahead) far();
    if (!k9s) {
      k9s = {};
      const opened = openTerminal($("k9s"), { fontSize: phone.matches ? 12 : 13 });
      k9s.term = opened.t;
      fit = opened.fit;
      k9s.term.onData((data) => pty?.write(data));
      k9s.term.onResize(({ cols, rows }) => pty?.resize(cols, rows));
      setUpTouch(k9s.term, $("k9s"), (up) => pty?.write(up ? "\x1b[A" : "\x1b[B"));
    }
    const t = k9s.term;
    t.reset();
    t.options.disableStdin = false;
    fit();
    const began = Date.now();
    pty = await vm.spawn("k9s", t.cols < 110 ? ["--headless"] : [], { cols: t.cols, rows: t.rows });
    pty.output.pipeTo(new WritableStream({ write: (chunk) => {
      t.write(chunk, () => {
        if (!wait.hidden && pty && t.buffer.active.type === "alternate" && t.buffer.active.getLine(1)?.translateToString().trim()) {
          wait.hidden = true;
          drawing?.stop();
          if (visible("k9s") && !touch.matches && !covered()) t.focus();
        }
      });
    } })).catch(() => {});
    await pty.ended.catch(() => {});
    pty = null;
    t.reset();
    t.options.disableStdin = true;
    say(Date.now() - began < 3000 ? "K9s could not start." : "K9s has ended.", true);
  }
  // The same in HTML (k9s-web.js), which needs no download
  let mode = (linked("k9s", ["terminal", "web"]) ?? kept.get("k9s")) === "web" ? "web" : "terminal";
  const web = setUpK9sWeb($("k9s-web"), { run, toast, showTerminal: () => phone.matches && showView("terminal"), visible: () => visible("k9s") && mode === "web" });
  const modes = document.querySelectorAll("[data-k9s]");
  const change = (to) => {
    mode = to;
    $("k9s-view").dataset.mode = to;
    $("k9s-web").hidden = to !== "web";
    document.querySelector(".k9s-box").hidden = to === "web";
    for (const b of modes) b.setAttribute("aria-pressed", String(b.dataset.k9s === to));
    maybe();
  };
  for (const b of modes) b.onclick = () => {
    kept.set("k9s", b.dataset.k9s);
    unlink("k9s");
    change(b.dataset.k9s);
  };
  const maybe = () => {
    if (!visible("k9s")) return;
    if (mode === "web") return web.start();
    if (!k9s) open().catch((err) => say(`K9s could not start: ${err.message}`, true));
  };
  start.onclick = () => open().catch((err) => say(`K9s could not start: ${err.message}`, true));
  for (const button of $("k9s-keys").children) {
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = () => {
      const { keys } = button.dataset;
      if (mode === "web") return web.key({ "\x1b": "Escape", "\r": "Enter" }[keys] ?? keys);
      pty?.write(keys);
      if (!touch.matches || "type" in button.dataset) k9s?.term.focus();
    };
  }
  document.addEventListener("viewchange", maybe);
  change(mode);
  setTimeout(() => fetchAhead().catch(console.debug), 1500); // after what is typed first
}

let ctrl = false;
function setCtrl(on) {
  ctrl = on;
  $("keys").querySelector("[data-key=ctrl]").setAttribute("aria-pressed", String(on));
}

// The page gets out of the way of a touch screen's keyboard
function setUpKeyboard() {
  const seen = window.visualViewport;
  seen?.addEventListener("resize", () => {
    const hidden = seen.scale === 1 && innerHeight - seen.height > 100;
    if (hidden) root.style.setProperty("--visible", `${Math.round(seen.height)}px`);
    else root.style.removeProperty("--visible");
    if (hidden) scrollTo(0, 0); // iPhones push the page up for the keyboard
  });
}
// A drag scrolls the text, or moves the selection of the program that has the screen
function setUpTouch(t, box, line) {
  let y = null;
  box.addEventListener("touchstart", (e) => { y = e.touches.length === 1 ? e.touches[0].clientY : null; }, { passive: true });
  box.addEventListener("touchmove", (e) => {
    if (y === null) return;
    const height = box.querySelector(".xterm-screen").clientHeight / t.rows;
    for (const at = e.touches[0].clientY; Math.abs(at - y) >= height;) {
      line(at > y);
      y += Math.sign(at - y) * height;
    }
  }, { passive: true });
  const typing = () => {
    root.toggleAttribute("data-typing", touch.matches && terminals().some((x) => document.activeElement === x.textarea));
    if (document.activeElement !== t.textarea) setCtrl(false);
  };
  t.textarea.addEventListener("focus", typing);
  t.textarea.addEventListener("blur", typing);
}

function showVersions({ versions: v, commit, updated }) {
  const link = (href, text) => Object.assign(document.createElement("a"), { href, textContent: text, target: "_blank", rel: "noopener" });
  const kubectl = v.kubectl.replace(/^v/, ""), k9s = v.k9s.replace(/^v/, "");
  const links = [link(`https://github.com/kubernetes/kubernetes/releases/tag/v${kubectl}`, `kubectl ${kubectl}`), link(`https://github.com/derailed/k9s/releases/tag/v${k9s}`, `K9s ${k9s}`),
    link(`https://github.com/tmux/tmux/releases/tag/${v.tmux}`, `tmux ${v.tmux}`), link(`https://www.npmjs.com/package/unkernel/v/${v.unkernel}`, `unkernel ${v.unkernel.split("-")[0]}`)];
  $("versions").replaceChildren(...links.flatMap((a, i) => (i ? [" · ", a] : [a])));
  if (!commit) return;
  const date = new Date(updated).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" });
  $("updated").replaceChildren(`Updated on ${date}, `, link(`https://github.com/lbeckman314/k8s-in-a-tab/commit/${commit}`, commit.slice(0, 7)));
}

async function main() {
  setUpThemes();
  setUpPanel();
  setUpViews();
  setUpDog();
  setUpDialogs();
  setUpKeyboard();
  const diagram = setUpDiagram($("diagram-view"), { run, toast, visible: () => visible("diagram"), showTerminal: () => showView("terminal") });
  const open = (uid) => { showView("diagram"); diagram.open(uid); };
  setUpMetrics($("metrics-view"), { toast, open, visible: () => visible("metrics") });
  setUpEvents($("events-view"), { run, toast, open, visible: () => visible("events") });
  const as = linked("diagram", ["map", "nodes", "list"]);
  if (as) document.querySelector(`#diagram-view [data-as="${as}"]`).click();
  if (linked("system", ["on"])) document.querySelector("#diagram-view .check input").click();
  for (const b of document.querySelectorAll(".commands [data-run]")) b.onclick = () => run(b.dataset.run);
  if (!calm.matches) root.classList.add("moves");

  const worker = startWorker();
  if (!crossOriginIsolated && reloadForIsolation(await worker)) return; // before there is much to see
  const closed = await closedWhile(), example = EXAMPLES.find((e) => e.file === linked("run", EXAMPLES.map((x) => x.file)));
  if (!closed && !example && kept.get("about") !== "skip" && !("shown" in $("about").dataset)) $("about").showModal();
  animate();

  const size = linked("font", [FONT.min, FONT.max]) ?? Number(kept.get("font"));
  const { t, fit } = openTerminal($("terminal"), { fontSize: size >= FONT.min && size <= FONT.max ? size : FONT.default });
  term = t;
  setUpFontSize(fit);
  setUpSharing();

  const support = await checkSupport().catch(() => null);
  if (support?.ok === false) {
    return failed(`This browser can't run the cluster (${support.problems?.join("; ") || "it is missing features"}). ` +
      "Update it (on an iPhone or iPad, update iOS), or try Chrome, Edge or Firefox on a computer.");
  }
  const info = await get("machine.json", (res) => res.json());
  showVersions(info);
  if (!crossOriginIsolated) {
    failed("The page couldn't finish setting itself up. Try again, or if this is a private window, open it in a normal one: it needs a service worker, which some browsers block there.");
    return offerReload();
  }
  if (closed) await askToTryAgain(closed);
  unlink("run"); // once, not after every reload
  if (example) run(commandOf(example), example.see);

  note("starting the machine");
  const snapshot = await download(info.snapshotParts, info);
  status("Starting the machine…");
  progress(0.9);
  const vm = await createKernel({
    kernel: await fetchSteadily("unkernel/unkernel.wasm"),
    distro: {
      kind: "http", url: new URL(info.disk, location.href).href, readOnly: true, sha256: info.distroSha256,
      ignoreValidator: true, // GitHub Pages' edge nodes disagree on ETags
    },
    memoryMiB: info.memoryMiB, cpus: info.cpus, restore: snapshot, transferRestore: true, worker: true,
    // unkernel compiles the machine's busiest code as it runs, which takes memory:
    // phones, a browser that has run out before, and ?light do without
    jit: !touch.matches && !closed && !new URLSearchParams(location.search).has("light"),
    // The machine was saved with a network device, so it needs one: to a proxy that is never there
    net: { kind: "net", backend: { kind: "wisp", servers: "wss://127.0.0.1:9/" } },
    log: () => {},
  }).catch((err) => { throw new Error(`the machine did not start (${err.message})`, { cause: err }); });

  const PROMPT = /\x1b\]133;B\x07(\x1b\[[0-9;?]*[A-Za-z])*$/; // see ../machine/prompt.sh
  let pty = null, atPrompt = false, queued = null, echoed = null, entered = null, prompted;
  const prompt = new Promise((resolve) => { prompted = resolve; });
  const plain = (text) => text.replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b./g, "");

  // Programs that take the whole screen use the terminal's other buffer; tmux also sets its title
  let title = "";
  const full = () => term.buffer.active.type === "alternate", inTmux = () => full() && title === "tmux";
  const showTmux = () => { root.toggleAttribute("data-tmux", inTmux()); busy(); };
  term.onTitleChange((to) => { title = to; showTmux(); });
  term.buffer.onBufferChange(() => { if (!full()) title = ""; showTmux(); });

  const busy = () => root.toggleAttribute("data-busy", !atPrompt && !inTmux());
  let quickEnds = 0;
  async function startShell() {
    const began = Date.now(), shell = pty = await vm.spawn(undefined, undefined, { cols: term.cols, rows: term.rows });
    const decoder = new TextDecoder();
    shell.output.pipeTo(new WritableStream({
      write(chunk) {
        term.write(chunk);
        const raw = decoder.decode(chunk, { stream: true }), text = plain(raw);
        if (echoed) return echoed(text);
        if (text.includes("\n")) entered?.();
        if (PROMPT.test(raw)) atPrompt = true;
        else if (text) atPrompt = false;
        if (!atPrompt) return;
        busy();
        prompted();
        const line = queued;
        queued = null;
        if (line) type(line);
      },
    })).catch(() => {});
    await shell.ended.catch(() => {});
    pty = null;
    atPrompt = false;
    quickEnds = Date.now() - began < 2000 ? quickEnds + 1 : 0;
    if (quickEnds > 2) return term.write("\r\n\x1b[2mThe shell keeps ending. Reload the page to start again.\x1b[0m\r\n");
    term.write("\r\n\x1b[2mThe shell ended. Here is a new one; the cluster is as it was.\x1b[0m\r\n");
    startShell().catch(console.error);
  }
  const send = (data) => {
    if (data.includes("\r")) setTimeout(busy, 300); // unless the prompt is back by then
    if (ctrl && data.length === 1) {
      data = String.fromCharCode(data.toUpperCase().charCodeAt(0) & 31);
      setCtrl(false);
    }
    pty?.write(data);
  };
  term.onData(send);
  term.onResize(({ cols, rows }) => pty?.resize(cols, rows));
  fit();
  startShell().catch(console.error);
  const said = []; // for once the loading message is gone
  const [back] = await Promise.all([keep(vm, (...what) => said.push(what)), Promise.race([prompt, sleep(8000)])]);
  if (back) said.push(["Your cluster is back. Its pods start again.", 4]);

  // The machine is up
  note("running the cluster");
  if (root.dataset.view === "terminal") $("toast").hidden = true; // it was not seen
  $("loading").hidden = true;
  $("terminal").classList.remove("waiting");
  term.options.disableStdin = false;
  term.options.cursorBlink = true;
  for (const el of ["split", "stop"]) $(el).disabled = false;
  progress(1);
  loading?.stop();
  loading = null;
  images.start(vm).catch(console.error);
  if (said.length) toast(...said[0]);
  else if (!pending) toast.timer = setTimeout(hideToast, 300);
  said.push = (what) => toast(...what); // from now on, at once
  if (!covered()) focusTerminal();

  const arrow = (letter) => () => send((term.modes.applicationCursorKeysMode ? "\x1bO" : "\x1b[") + letter);
  const keys = {
    esc: () => send("\x1b"), tab: () => send("\t"), ctrl: () => setCtrl(!ctrl), done: () => term.blur(),
    up: arrow("A"), down: arrow("B"), right: arrow("C"), left: arrow("D"),
  };
  for (const button of $("keys").children) {
    button.onmousedown = (e) => e.preventDefault(); // the terminal keeps the keyboard
    button.onclick = () => keys[button.dataset.key]();
  }
  setUpTouch(term, $("terminal"), (up) => {
    if (inTmux()) pty?.write(`\x1b[<${up ? 64 : 65};2;2M`); // the wheel, which tmux scrolls by
    else if (full()) keys[up ? "up" : "down"]();
    else term.scrollLines(up ? -1 : 1);
  });

  const tmux = (...args) => vm.exec("tmux", args, { timeout: 5000 });
  for (const button of $("tmux-keys").children) {
    button.onmousedown = (e) => e.preventDefault();
    button.onclick = () => tmux(...button.dataset.tmux.split(" ")).then(focusTerminal, (err) => toast(err.message));
  }
  $("split").onclick = async () => {
    $("examples").close();
    showView("terminal");
    if (inTmux()) return tmux("split-window", term.cols >= 100 ? "-h" : "-v").then(focusTerminal);
    type(`tmux new-session \\; split-window ${term.cols >= 100 ? "-h" : "-v"}`);
  };
  $("stop").onclick = () => { queued = null; pty?.write("\x03"); focusTerminal(); };

  async function type(line) {
    focusTerminal();
    if (inTmux()) { // to the pane in use, if it has a prompt, else to a new window
      const { stdout } = await tmux("display-message", "-p", "#{pane_current_command}");
      if (!/^(a|ba)?sh$/.test(stdout.trim())) await tmux("new-window");
      await tmux("send-keys", "-l", "--", line);
      await tmux("send-keys", "Enter");
      return;
    }
    if (!atPrompt) {
      queued = line;
      return toast(`“${line}” will run when the current command ends.`, 4);
    }
    atPrompt = false;
    hideToast();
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
    for (let i = 0; i < 5; i++) if (await within(1000, (done) => { entered = done; send("\r"); })) break;
    entered = null;
  }
  runNow = type;
  if (pending) {
    const line = pending;
    pending = null;
    type(line);
  }
  globalThis.demo = { vm, term, cluster, get k9s() { return k9s?.term; } };
  follow(vm).catch(console.error);
  setUpK9s(vm);
}

main().catch((err) => {
  console.error(err);
  clearNote();
  failed(`Something went wrong: ${err.message}`);
  offerReload(err.download);
});
