// Images that people bring: a file from "docker save", dropped on the page or chosen, goes to
// the cluster (../../upload.go) and is kept in the browser for after a reload.
import { dropImage, give, keepImage, keptImages } from "./state.js";

const mib = (n) => `${(n / 2 ** 20).toFixed(n < 10 * 2 ** 20 ? 1 : 0)} MiB`;
const nameOf = (image) => image.split("/").pop().split(/[:@]/)[0].toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "mine";

export function setUpImages(view, { open }) {
  const said = view.querySelector(".said"), own = view.querySelector(".own"), input = view.querySelector("input");
  let vm = null, turn = Promise.resolve();
  const waiting = [];
  const say = (text, bad = false) => {
    said.hidden = !text;
    said.textContent = text;
    said.classList.toggle("bad", bad);
  };

  async function load(file, tell = () => {}) {
    let sent = 0;
    const count = new TransformStream({ transform(chunk, to) { tell(sent += chunk.byteLength); to.enqueue(chunk); } });
    try {
      return JSON.parse(await give("TIME=600 api POST /images application/x-tar", file.stream().pipeThrough(count)));
    } catch (err) {
      const why = /"message":\s*"((?:[^"\\]|\\.)*)"/.exec(err.message)?.[1];
      throw new Error(why ? JSON.parse(`"${why}"`) : "the machine had no room for it, or took too long");
    }
  }
  function show(names, file) {
    for (const old of own.children) if (old.dataset.name === names[0]) old.remove();
    const li = document.createElement("li"), image = names[0];
    li.dataset.name = image;
    li.innerHTML = `<code></code> <span class="hint"></span><div class="example-buttons">
      <button type="button" class="primary"><svg class="icon" aria-hidden="true"><use href="icons.svg#player-play"/></svg>Run</button>
      <button type="button"><svg class="icon" aria-hidden="true"><use href="icons.svg#trash"/></svg>Don't keep it</button></div>`;
    li.querySelector("code").textContent = image;
    li.querySelector(".hint").textContent = mib(file.size);
    const [go, drop] = li.querySelectorAll("button");
    go.dataset.cmd = go.title = `kubectl run ${nameOf(image)} --image=${image}`;
    drop.title = "It stays in the cluster until you reload the page";
    drop.onclick = () => dropImage(image).then(() => li.remove(), (err) => say(err.message, true));
    own.append(li);
  }
  async function add(file) {
    try {
      say(`Reading ${file.name}…`);
      const { images: names, freeBytes } = await load(file, (n) => say(n < file.size ? `Reading ${file.name}: ${mib(n)} of ${mib(file.size)}` : "Unpacking the last of it…"));
      show(names, file);
      const kept = await keepImage(names, file).catch(() => false);
      say(`${names.join(", ")} is ready to run. There is room for ${mib(freeBytes)} more.${kept ? "" : " Your browser won't keep it after a reload."}`);
    } catch (err) {
      say(`${file.name} was not added: ${err.message}.`, true);
    }
  }
  const take = (files) => {
    if (!files.length) return;
    open();
    view.scrollIntoView({ block: "nearest" });
    if (!vm) {
      waiting.push(...files);
      return say("It will be added once the cluster runs.");
    }
    for (const file of files) turn = turn.then(() => add(file));
  };

  view.querySelector(".choose").onclick = () => input.click();
  input.onchange = () => { take([...input.files]); input.value = ""; };
  const hasFiles = (e) => e.dataTransfer?.types.includes("Files");
  let over;
  document.addEventListener("dragover", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    document.documentElement.toggleAttribute("data-drop", true);
    clearTimeout(over); // it is said again and again while the file is over the page
    over = setTimeout(() => document.documentElement.removeAttribute("data-drop"), 300);
  });
  document.addEventListener("drop", (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    take([...e.dataTransfer.files]);
  });

  return {
    // Once the machine runs. Pods that need an image wait for it.
    async start(machine) {
      vm = machine;
      for (const { names, file } of await keptImages().catch(() => [])) {
        turn = turn.then(() => load(file)).then(({ images }) => show(images, file), (err) => say(`${names[0]} could not be put back: ${err.message}.`, true));
      }
      take(waiting.splice(0));
    },
  };
}
