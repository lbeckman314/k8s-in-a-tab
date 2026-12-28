// Assembles the page into out/site: the page, unkernel, xterm.js, the machine's
// disk, and the saved machine in zstd-compressed parts, which the page
// decompresses as they arrive. Run build.mjs first.
//
//   node site.mjs [--out DIR]
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { zstdCompress, constants as zc } from "node:zlib";
import { join, resolve } from "node:path";
import { parseArgs, promisify } from "node:util";
import { withGuide } from "./guide.mjs";

const here = import.meta.dirname;
const mods = join(here, "node_modules");
if (import.meta.main) await main();

async function main() {
  const { values: args } = parseArgs({ options: { out: { type: "string", default: join(here, "out") } } });
  const out = resolve(args.out), site = join(out, "site");
  await assemble(site);
  const info = JSON.parse(await readFile(join(out, "machine.json"), "utf8"));
  // The names have a hash of what is in the files: a browser that has kept some
  // of them from an older machine can't mix them with this one's.
  info.versions.unkernel = JSON.parse(await readFile(join(mods, "unkernel/package.json"), "utf8")).version;
  try { // for the guide: when this version is from
    [info.commit, info.updated] = execFileSync("git", ["log", "-1", "--format=%H %cI"], { cwd: here, encoding: "utf8" }).trim().split(" ");
  } catch {}
  const hash = (bytes) => createHash("sha256").update(bytes).digest("hex").slice(0, 10);
  info.disk = `root.${info.distroSha256.slice(0, 10)}.erofs`;
  await cp(join(out, "root.erofs"), join(site, info.disk));
  const raw = await readFile(join(out, "machine.snap"));
  // Each part is a zstd frame of its own, of whole records of the snapshot (see
  // snapshotFrom in page/machine.js), after the header in the first one.
  const RECORD = 4 + 65536;
  const partBytes = 256 * RECORD; // 16 MiB
  const header = 12 + raw.readUInt32LE(8);
  const start = header + JSON.parse(raw.subarray(12, header)).inputBytes;
  const cuts = [0];
  for (let at = start + partBytes; at < raw.length; at += partBytes) cuts.push(at);
  info.snapshotParts = await Promise.all(cuts.map(async (offset, i) => {
    const slice = raw.subarray(offset, cuts[i + 1]);
    const zst = await promisify(zstdCompress)(slice, { params: { [zc.ZSTD_c_compressionLevel]: 19 } });
    const file = `machine.${String(i).padStart(3, "0")}.${hash(zst)}.zst`;
    await writeFile(join(site, file), zst);
    return { file, offset, bytes: slice.length, size: zst.length };
  }));
  info.compressedBytes = info.snapshotParts.reduce((sum, part) => sum + part.size, 0);
  await writeFile(join(site, "machine.json"), JSON.stringify(info, null, 2) + "\n");
  console.log(`site in ${site}: the machine is a download of ${(info.compressedBytes / 2 ** 20).toFixed(1)} MiB`);
}

// The page, without the machine
export async function assemble(site) {
  await rm(site, { recursive: true, force: true });
  await mkdir(join(site, "xterm"), { recursive: true });
  await cp(join(here, "page"), site, { recursive: true });
  await cp(join(mods, "unkernel/dist"), join(site, "unkernel"), { recursive: true });
  await patchUnkernel(site);
  for (const [from, to] of [["xterm/lib/xterm.mjs", "xterm.mjs"], ["xterm/css/xterm.css", "xterm.css"], ["addon-fit/lib/addon-fit.mjs", "addon-fit.mjs"]])
    await cp(join(mods, "@xterm", from), join(site, "xterm", to));
  await cp(join(mods, "fzstd/esm/index.mjs"), join(site, "fzstd.mjs"));
  await writeFile(join(site, "index.html"), await withGuide(join(here, "page")));
  await rm(join(site, "guide.md"));
  await mkdir(join(site, "examples")); // for the Examples menu, as they are in the machine
  const { EXAMPLES } = await import("./page/examples.js");
  for (const { file } of EXAMPLES) await cp(join(here, "machine", file), join(site, "examples", file));
  await writeIcons(site);
}

// The page's icons, from Tabler (MIT): one sprite, used with <svg><use href="icons.svg#sun"/></svg>
async function writeIcons(site) {
  const tabler = join(mods, "@tabler/icons");
  const names = ["apps", "arrow-bar-right", "chevron-right", "arrow-left", "code", "copy", "corner-down-left", "dog", "file-description", "flame", "help", "list-search", "logout", "logs", "maximize", "square-plus", "square-x", "switch-horizontal", "versions", "brand-github", "checklist", "clock", "database", "file-text", "gauge", "lock", "bolt", "bug", "chart-line", "file-code", "info-circle", "layout-columns", "layout-rows", "layout-sidebar-right-collapse",
    "layout-sidebar-right-expand", "list-details", "message-report", "minus", "package-import", "moon", "player-pause", "player-play", "player-stop", "plus", "refresh",
    "server-2", "share", "sitemap", "steering-wheel", "sun", "terminal-2", "text-decrease", "text-increase", "trash", "world", "x"];
  const strokes = `fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"`;
  const symbols = await Promise.all(names.map(async (name) => {
    const svg = await readFile(join(tabler, "icons/outline", `${name}.svg`), "utf8");
    const inner = svg.replace(/^[\s\S]*?<path stroke="none"[^>]*\/>/, "").replace(/^[\s\S]*?<svg[^>]*>/, "").replace(/<\/svg>\s*$/, "").trim();
    return `<symbol id="${name}" viewBox="0 0 24 24" ${strokes}>${inner}</symbol>`;
  }));
  const { version } = JSON.parse(await readFile(join(tabler, "package.json"), "utf8"));
  const license = (await readFile(join(tabler, "LICENSE"), "utf8")).replaceAll("--", "- -").trim();
  await writeFile(join(site, "icons.svg"), `<svg xmlns="http://www.w3.org/2000/svg">\n<!-- Tabler Icons ${version}, https://tabler.io/icons\n\n${license}\n-->\n${symbols.join("\n")}\n</svg>\n`);
}

// unkernel restores a snapshot from one buffer as big as the machine's memory,
// next to the memory itself: twice over is more than a phone gives a page.
// These let the page pass the snapshot in pieces (snapshot.memory.records),
// which unkernel's worker copies into place one at a time, freeing each.
// And the worker keeps what it reads of the disk (page/keep.js), and reads it with page/steady.js: a read that fails, as when
// a phone's page was left for another app, breaks the machine.
// They fit the version package.json pins; one that no longer fits stops the
// build here.
async function patchUnkernel(site) {
  const patch = async (file, find, replace) => {
    const path = join(site, "unkernel", file);
    const code = await readFile(path, "utf8");
    if (code.split(find).length !== 2) throw new Error(`unkernel/${file} has changed: update patchUnkernel in site.mjs`);
    await writeFile(path, code.replace(find, () => replace));
  };
  // the page gives the pieces to the worker, rather than copying them
  await patch("_chunks/core.mjs",
    "if (!(m.buffer instanceof ArrayBuffer)) return [sentSnapshot(s), []];",
    "if (!(m.buffer instanceof ArrayBuffer)) return [sentSnapshot(s), (m.records ?? []).map((r) => r.buffer)];");
  const { steady } = await import("./page/steady.js");
  const { keeping } = await import("./page/keep.js");
  if (/["\\]/.test(`${steady}${keeping}`)) throw new Error('page/steady.js, page/keep.js: no " or \\ in steady() and keeping(), which go into a string');
  // on one line: without their comments
  const [again, keep] = [steady, keeping].map((f) => String(f).replace(/\/\/.*$/gm, "").replace(/\s*\n\s*/g, " "));
  await patch("web.mjs", "/*unkernel-worker:web*/", `/*unkernel-worker:web*/{const said=new BroadcastChannel(\`k8s-in-a-tab-disk\`);self.fetch=(${keep})((${again})({tries:40,read:(bytes)=>said.postMessage({bytes})}),(bytes)=>said.postMessage({bytes,kept:true}));}`);
  // the worker's restoreSnapshotMemory(memory, snapshot memory, end of what the
  // kernel's module put there). The worker is in a string: no " or \ in here.
  const restore = "function ms(e,t,n=e.byteLength){";
  await patch("web.mjs", restore, restore + "if(t.records){" +
    "e.fill(0,0,n);" +
    "for(let r;r=t.records.shift();){" +
    "const v=new DataView(r.buffer,r.byteOffset);" +
    "for(let i=0;i<r.length;i+=65540)e.set(r.subarray(i+4,i+65540),v.getUint32(i,!0)*65536);" +
    "r.buffer.transfer?.(0)}" +
    "return}");
}
