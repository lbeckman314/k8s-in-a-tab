// What shows until the machine has started, and while K9s is on its way: a wave after
// Hokusai's "Under the Wave off Kanagawa" (about 1831), in big pixels. Its water flows,
// and takes its colour from the bottom up as the download arrives. Around it is a sea of
// dots that swells in slow waves, after Asciify's Swell background
// (https://asciify.org/backgrounds?bg=swell).
const clamp = (n) => Math.min(1, Math.max(0, n));

// The scene is painted on a small canvas, with a pixel for each of the big ones, in these
// colours. While it is painted, the red says which of them a pixel has.
export const COLORS = ["#2f5fae", "#6fa3e0", "#fff3e2", "#7d8db5", "#e0a066"]; // water, its lines, foam, Mount Fuji, a boat
const [WATER, LINES, FOAM, FUJI, BOAT] = COLORS.keys();
const ink = (n) => `rgb(${n * 50 + 5} 0 0)`;
// where two meet, a pixel is something between them: only water, its lines and foam blend
const kind = (red) => (Math.abs(red - 155) < 12 ? FUJI : Math.abs(red - 205) < 12 ? BOAT : red >= 80 ? FOAM : red >= 32 ? LINES : WATER);

// The wave's outline, in a picture 100 wide and 60 high. `sway` moves the crest.
function outline(c, sway) {
  c.moveTo(-60, 34);
  c.bezierCurveTo(-30, 30, -12, 25, 2, 14 + sway);
  c.bezierCurveTo(14, 4 + sway, 34, -1 + sway, 48, 7 + sway);
  c.bezierCurveTo(56, 11 + sway, 60, 18 + sway, 59, 25 + sway); // the tip
  c.bezierCurveTo(53, 17 + sway, 43, 15 + sway, 36, 22);
  c.bezierCurveTo(29, 30, 31, 43, 46, 49);
  c.bezierCurveTo(58, 53, 70, 52, 80, 47 - sway);
  c.bezierCurveTo(95, 40 - sway, 120, 38, 170, 44);
}
function scene(c, t) {
  const sway = Math.sin(t * 0.7) * 1.3;
  c.lineJoin = c.lineCap = "round";
  // Mount Fuji, far away, with snow
  c.fillStyle = ink(FUJI);
  c.beginPath(); c.moveTo(55, 52); c.lineTo(69, 39); c.lineTo(72, 39); c.lineTo(88, 52); c.fill();
  c.fillStyle = ink(FOAM);
  c.beginPath(); c.moveTo(65.5, 42.3); c.lineTo(69, 38.6); c.lineTo(72, 38.6); c.lineTo(76, 42.3); c.lineTo(73, 41.6); c.lineTo(70.5, 43.4); c.lineTo(68, 41.6); c.fill();
  // the great wave
  c.fillStyle = ink(WATER);
  c.beginPath(); outline(c, sway); c.lineTo(170, 130); c.lineTo(-60, 130); c.fill();
  // lines that run up its inside, and over
  c.strokeStyle = ink(LINES);
  c.lineWidth = 1.7;
  for (let i = 0; i < 6; i++) {
    const d = i * 5.4 + 2.5;
    c.setLineDash([17, 5]);
    c.lineDashOffset = -t * (6 + i * 0.6) - i * 7;
    c.beginPath();
    c.moveTo(62 - i * 2, 56 + d);
    c.bezierCurveTo(40 - d, 54 + d * 0.8, 24 - d * 1.1, 42, 27 - d, 25 + d * 0.3 + sway);
    c.bezierCurveTo(29 - d, 17 + d * 0.3 + sway, 34 - d, 12 + d * 0.4 + sway, 40 - d * 1.2, 9 + d * 0.5 + sway);
    c.stroke();
  }
  c.setLineDash([]);
  // foam along the crest, whose fingers reach down like claws
  c.strokeStyle = c.fillStyle = ink(FOAM);
  c.lineWidth = 2.6;
  c.beginPath(); c.moveTo(2, 14 + sway); c.bezierCurveTo(14, 4 + sway, 34, -1 + sway, 48, 7 + sway); c.bezierCurveTo(56, 11 + sway, 60, 18 + sway, 59, 25 + sway); c.stroke();
  c.lineWidth = 1.5;
  for (let i = 0; i < 9; i++) {
    const a = i / 8, x = 59.5 - a * 22, y = 23.5 - Math.sin(a * 1.7) * 11 + a * 2 + sway, reach = 4.5 + 1.6 * Math.sin(t * 1.7 + i * 1.9);
    c.beginPath(); c.moveTo(x, y - 2); c.quadraticCurveTo(x + 3.5, y + reach * 0.4, x + 0.5, y + reach); c.stroke();
  }
  // spray, that falls from the tip
  for (let i = 0; i < 14; i++) {
    const age = (t * 0.32 + i * 0.618) % 1, x = 56 + ((i * 37) % 23) - 6 + age * 6, y = 14 + ((i * 17) % 11) + age * age * 24 + sway;
    c.globalAlpha = 1 - age;
    c.fillRect(x, y, 1.2, 1.7);
  }
  c.globalAlpha = 1;
  // smaller waves in front, and a boat between them
  for (const [from, top, far] of [[-60, 55, 31], [-60, 63, 23]]) {
    if (top > 60) {
      const roll = Math.sin(t * 0.9) * 1.3;
      c.fillStyle = ink(BOAT);
      c.beginPath(); c.moveTo(40, 56 + roll); c.quadraticCurveTo(53, 61.5, 72, 53 - roll); c.quadraticCurveTo(58, 68, 45, 64); c.fill();
    }
    const move = t * (far / 14);
    c.beginPath();
    for (let x = from; x <= 170; x += 2) {
      const y = top + 2.4 * Math.sin((x - move * 3) / (far / 5)) + 1.4 * Math.sin((x + move * 2) / 3.7) - 7 * Math.exp(-(((x - 24) / 13) ** 2)) * (top < 60);
      if (x === from) c.moveTo(x, y); else c.lineTo(x, y);
    }
    c.strokeStyle = ink(FOAM);
    c.lineWidth = 1.3;
    c.stroke();
    c.lineTo(170, 130); c.lineTo(from, 130);
    c.fillStyle = ink(WATER);
    c.fill();
  }
  c.strokeStyle = ink(LINES);
  c.lineWidth = 1;
  for (let y = 69; y < 130; y += 6) {
    c.setLineDash([11, 6, 5, 9]);
    c.lineDashOffset = -t * (2 + (y % 5)) + y * 7;
    c.beginPath(); c.moveTo(-60, y); c.lineTo(170, y); c.stroke();
  }
  c.setLineDash([]);
}

// Gulls, each of which circles about a place of its own: it beats its wings to climb, and
// glides down again. They are too small to paint: these are their pixels, with the wings
// up, level and down. `n` is half the picture, in pixels.
const GULL = [["#.....#", ".##.##.", "...#..."], [".......", "###.###", "...#..."], [".......", "..###..", "##.#.##"]];
function gulls(c, n, t) {
  c.fillStyle = ink(FOAM);
  c.globalCompositeOperation = "destination-over";
  for (const [i, [x0, y0, pace]] of [[0.5, -0.57, 0.75], [0.62, -0.17, 0.6], [0.02, -0.1, 0.68]].entries()) {
    const at = t * pace + i * 2.1, climbs = Math.cos(at * 2) < 0.2; // it goes in a flat figure of eight
    const left = Math.round(n * (1 + x0 + 0.13 * Math.sin(at)) - 3.5), up = Math.round(n * (1 + y0 + 0.07 * Math.sin(at * 2)));
    const wings = GULL[climbs ? [0, 1, 2, 1][Math.floor(t * 6 + i) % 4] : 1];
    wings.forEach((row, y) => [...row].forEach((dot, x) => dot === "#" && c.fillRect(left + x, up + y, 1, 1)));
  }
  c.globalCompositeOperation = "source-over";
}
const GAP = 12, SIZES = 5;
function swell(ctx, W, H, t, color, free) {
  const dots = Array.from({ length: SIZES }, () => new Path2D());
  for (let y = GAP / 2; y < H; y += GAP) {
    for (let x = GAP / 2; x < W; x += GAP) {
      if (!free(x, y)) continue;
      const wave = Math.sin(x * 0.006 + y * 0.004 + t * 0.35) + Math.sin(y * 0.009 - x * 0.003 - t * 0.27) + Math.sin(Math.hypot(x - W, y) * 0.007 - t * 0.4);
      const size = Math.round(clamp(wave / 2.6 + 0.4) * SIZES);
      if (size) dots[size - 1].rect(x - size * 0.45, y - size * 0.45, size * 0.9, size * 0.9);
    }
  }
  ctx.globalAlpha = 0.34;
  ctx.fillStyle = color;
  for (const path of dots) ctx.fill(path);
}

// Draws in `canvas` until stopped, the wave in the middle of `box`, an element over it.
// `paused` says when it needn't be seen.
export function startLoading(canvas, paused = () => false, box = canvas) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  const small = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  let target = 0, p = 0, frame = 0, last = 0, drawn = false;
  function paint(t) {
    const { clientWidth: W, clientHeight: H } = canvas, ratio = Math.min(2, devicePixelRatio || 1);
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) [canvas.width, canvas.height] = [W * ratio, H * ratio].map(Math.round);
    const css = getComputedStyle(canvas), from = canvas.getBoundingClientRect(), at = box.getBoundingClientRect();
    const R = Math.min(at.width * 0.45, at.height * 0.42, 330), size = Math.max(4, Math.round(R / 28)), n = Math.ceil(R / size) + 1; // big pixels from the middle to the edge
    const X = Math.round(at.left - from.left + at.width / 2), Y = Math.round(at.top - from.top + at.height * 0.47), unit = R / 41;
    // not quite a circle: its edge moves with the water
    const edge = (x, y) => { const a = Math.atan2(y, x); return R * (1 + 0.012 * Math.sin(a * 5 + t * 0.8) + 0.01 * Math.sin(a * 8 - t * 0.6)); };
    small.canvas.width = small.canvas.height = n * 2; // which clears it, too
    small.setTransform(unit / size, 0, 0, unit / size, n - (45 * unit) / size, n - (37 * unit) / size);
    scene(small, t);
    small.setTransform(1, 0, 0, 1, 0, 0);
    gulls(small, n, t);
    const pixels = small.getImageData(0, 0, n * 2, n * 2).data;

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, W, H);
    swell(ctx, W, H, t, css.getPropertyValue("--accent"), (x, y) => Math.hypot(x - X, y - Y) > edge(x - X, y - Y) + 9);
    const come = COLORS.map(() => new Path2D()), due = COLORS.map(() => new Path2D());
    for (let row = 0; row < n * 2; row++) {
      const paths = 1 - row / (n * 2) <= p * 1.04 ? come : due; // it fills up from the bottom
      for (let col = 0; col < n * 2; col++) {
        const i = (row * n * 2 + col) * 4, x = (col - n) * size, y = (row - n) * size;
        if (pixels[i + 3] >= 110 && Math.hypot(x + size / 2, y + size / 2) < edge(x, y)) paths[kind(pixels[i])].rect(X + x, Y + y, size, size);
      }
    }
    for (const [k, color] of COLORS.entries()) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = color;
      ctx.fill(come[k]);
      ctx.globalAlpha = [0.13, 0.2, 0.42, 0.26, 0.32][k];
      ctx.fillStyle = css.color;
      ctx.fill(due[k]);
    }
  }
  function tick(time) {
    frame = requestAnimationFrame(tick);
    if (time - last < 66 || (paused() && drawn)) return; // about 15 a second
    drawn = true;
    p += (target - p) * (calm.matches ? 1 : Math.min(1, (time - last) / 250));
    last = time;
    paint(calm.matches ? 0 : Math.floor(time / 1000 * 6) / 6); // in steps, as suits big pixels
  }
  frame = requestAnimationFrame(tick);
  return { progress: (to) => { target = to; }, stop: () => cancelAnimationFrame(frame) };
}
