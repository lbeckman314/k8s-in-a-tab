// What shows until the machine has started, and while K9s is on its way: a wave after
// Hokusai's "Under the Wave off Kanagawa" (about 1831), in the terminal's letters. The
// water flows, and takes its colour from the bottom up as the download arrives. It
// is round, and around it is a sea of dots that swells in slow waves, after Asciify's Swell background
// (https://asciify.org/backgrounds?bg=swell).
const clamp = (n) => Math.min(1, Math.max(0, n));

// The scene is painted on a small canvas, with a pixel for each letter, in these colours:
// the red says what a pixel is, its alpha how much of it there is.
const KINDS = [
  { color: "#3f74c4" }, // water
  { color: "#8fbbea", text: "~" }, // the lines in it
  { color: "#fff3e2", text: "@%&*", bold: true }, // foam
  { color: "#7d8db5", text: "/^" }, // Mount Fuji
  { color: "#d9a066", text: "=" }, // a boat
];
// where two meet, a pixel is something between them: only water, its lines and foam blend
const kind = (red) => (Math.abs(red - 155) < 12 ? 3 : Math.abs(red - 205) < 12 ? 4 : red >= 80 ? 2 : red >= 32 ? 1 : 0);
const ink = (n) => `rgb(${n * 50 + 5} 0 0)`;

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
  c.fillStyle = ink(3);
  c.beginPath(); c.moveTo(55, 52); c.lineTo(69, 39); c.lineTo(72, 39); c.lineTo(88, 52); c.fill();
  c.fillStyle = ink(2);
  c.beginPath(); c.moveTo(65.5, 42.3); c.lineTo(69, 38.6); c.lineTo(72, 38.6); c.lineTo(76, 42.3); c.lineTo(73, 41.6); c.lineTo(70.5, 43.4); c.lineTo(68, 41.6); c.fill();
  // the great wave
  c.fillStyle = ink(0);
  c.beginPath(); outline(c, sway); c.lineTo(170, 130); c.lineTo(-60, 130); c.fill();
  // lines that run up its inside, and over
  c.strokeStyle = ink(1);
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
  c.strokeStyle = c.fillStyle = ink(2);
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
      const roll = Math.sin(t * 0.9) * 0.9;
      c.fillStyle = ink(4);
      c.beginPath(); c.moveTo(40, 56 + roll); c.quadraticCurveTo(53, 61.5, 72, 53 - roll); c.quadraticCurveTo(58, 68, 45, 64); c.fill();
    }
    const move = t * (far / 14);
    c.beginPath();
    for (let x = from; x <= 170; x += 2) {
      const y = top + 2.4 * Math.sin((x - move * 3) / (far / 5)) + 1.4 * Math.sin((x + move * 2) / 3.7) - 7 * Math.exp(-(((x - 24) / 13) ** 2)) * (top < 60);
      if (x === from) c.moveTo(x, y); else c.lineTo(x, y);
    }
    c.strokeStyle = ink(2);
    c.lineWidth = 1.3;
    c.stroke();
    c.lineTo(170, 130); c.lineTo(from, 130);
    c.fillStyle = ink(0);
    c.fill();
  }
  c.strokeStyle = ink(1);
  c.lineWidth = 1;
  for (let y = 69; y < 130; y += 6) {
    c.setLineDash([11, 6, 5, 9]);
    c.lineDashOffset = -t * (2 + (y % 5)) + y * 7;
    c.beginPath(); c.moveTo(-60, y); c.lineTo(170, y); c.stroke();
  }
  c.setLineDash([]);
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

// Draws in `canvas` until stopped, in letters of `word`. The picture is in the middle of
// `box`, an element over it. `paused` says when it needn't be seen.
export function startLoading(canvas, paused = () => false, word = "k8s", box = canvas) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  const small = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  let target = 0, p = 0, frame = 0, last = 0, first = true;
  function paint(time) {
    const { clientWidth: W, clientHeight: H } = canvas, ratio = Math.min(2, devicePixelRatio || 1), t = time / 1000;
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) [canvas.width, canvas.height] = [W * ratio, H * ratio].map(Math.round);
    const css = getComputedStyle(canvas), from = canvas.getBoundingClientRect(), at = box.getBoundingClientRect();
    const R = Math.min(at.width * 0.45, at.height * 0.42, 330), X = at.left - from.left + at.width / 2, Y = at.top - from.top + at.height * 0.47;
    const w = Math.min(9, Math.max(4.4, R / 32)), h = w * 1.9, cols = Math.ceil(W / w), rows = Math.ceil(H / h);
    const unit = R / 41, left = X - 45 * unit, up = Y - 37 * unit;
    // not quite a circle: its edge moves with the water
    const inside = (x, y, more = 0) => {
      const a = Math.atan2(y - Y, x - X);
      return Math.hypot(x - X, y - Y) < R * (1 + 0.012 * Math.sin(a * 5 + t * 0.8) + 0.01 * Math.sin(a * 8 - t * 0.6)) + more;
    };
    if (small.canvas.width !== cols || small.canvas.height !== rows) [small.canvas.width, small.canvas.height] = [cols, rows];
    small.setTransform(1, 0, 0, 1, 0, 0);
    small.clearRect(0, 0, cols, rows);
    small.setTransform(unit / w, 0, 0, unit / h, left / w, up / h);
    scene(small, t);
    const pixels = small.getImageData(0, 0, cols, rows).data;

    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, W, H);
    swell(ctx, W, H, t, css.getPropertyValue("--accent"), (x, y) => !inside(x, y, 9));
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    const font = (weight) => `${weight} ${w / 0.6}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;
    const high = Math.max(0, Math.floor((Y - R) / h) - 1), low = Math.min(rows, Math.ceil((Y + R) / h) + 1); // its rows
    for (const [k, { color, text = word, bold }] of KINDS.entries()) {
      ctx.font = font(bold ? 700 : 400);
      for (let row = high; row < low; row++) {
        let line = "", start = -1;
        for (let col = 0; col < cols; col++) {
          const i = (row * cols + col) * 4;
          const is = pixels[i + 3] >= 90 && kind(pixels[i]) === k && inside((col + 0.5) * w, (row + 0.5) * h);
          if (is && start < 0) start = col;
          if (start >= 0) line += is ? text[(col + row) % text.length] : " ";
        }
        if (start < 0) continue;
        const has = 1 - (row - high) / (low - high) <= p * 1.04; // it fills up from the bottom
        ctx.fillStyle = has ? color : css.color;
        ctx.globalAlpha = has ? 1 : k === 2 ? 0.45 : 0.2;
        ctx.fillText(line.trimEnd(), start * w, (row + 0.5) * h);
      }
    }
  }
  function tick(time) {
    frame = requestAnimationFrame(tick);
    if (time - last < 66 || (paused() && !first)) return; // about 15 a second
    p += (target - p) * (calm.matches ? 1 : Math.min(1, (time - last) / 250));
    last = time;
    first = false;
    paint(calm.matches ? 0 : time);
  }
  frame = requestAnimationFrame(tick);
  return { progress: (to) => { target = to; }, stop: () => cancelAnimationFrame(frame) };
}
