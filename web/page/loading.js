// What fills the terminal until the machine has started: Kubernetes' wheel, in the
// terminal's letters. It turns, and takes its colour as the machine arrives. K9s, which
// is another download, has a dog's paw that fills up. The way it
// is drawn comes from the browser demo of nf-ga4gh (Apache License 2.0).
const COLS = 45, ROWS = 23, TURN = Math.PI * 2, SPOKES = 7;
const clamp = (n) => Math.min(1, Math.max(0, n));

function wheel(put, p, t) {
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const x = (col - (COLS - 1) / 2) / (COLS / 2), y = (row - (ROWS - 1) / 2) / (ROWS / 2);
      const r = Math.hypot(x, y), angle = (Math.atan2(y, x) + TURN - (t * 0.35) % TURN + TURN) % TURN;
      const part = TURN / SPOKES, off = Math.abs(((angle + part / 2) % part) - part / 2) * r; // from the nearest spoke
      const rim = r > 0.62 && r < 0.76, hub = r < 0.13, spoke = off < 0.045 && r < 0.98;
      if (!rim && !hub && !spoke) continue;
      const lit = ((Math.atan2(x, -y) + TURN) % TURN) / TURN < p; // from the top, clockwise
      put(col, row, rim ? "k8s"[(col + row) % 3] : hub ? "●" : r > 0.76 ? "o" : "·", lit ? "accent" : "fg", (lit ? 1 : 0.35) * (rim || hub ? 1 : 0.8), rim);
    }
  }
}

// x and y of the middle, half the width and height, and how it leans
const PAW = [[0, 0.36, 0.44, 0.4, 0], [-0.68, -0.12, 0.17, 0.27, -0.45], [-0.25, -0.55, 0.18, 0.3, -0.12], [0.25, -0.55, 0.18, 0.3, 0.12], [0.68, -0.12, 0.17, 0.27, 0.45]];
export function paw(put, p, t) {
  for (let row = 0; row < ROWS; row++) {
    for (let col = 0; col < COLS; col++) {
      const x = (col - (COLS - 1) / 2) / (COLS / 2), y = (row - (ROWS - 1) / 2) / (ROWS / 2);
      const i = PAW.findIndex(([cx, cy, w, h, lean], n) => {
        const dx = x - cx, dy = y - cy + (n ? 0.035 * Math.sin(t * 2.2 - n * 0.8) : 0), c = Math.cos(lean), s = Math.sin(lean); // the toes move
        return Math.hypot((dx * c + dy * s) / w, (dy * c - dx * s) / h) < 1;
      });
      if (i < 0) continue;
      const lit = (1 - y) / 2 + 0.03 * Math.sin(x * 7 + t * 2) < p; // from the bottom, in waves
      put(col, row, "k9s"[(col + row) % 3], lit ? "accent" : "fg", lit ? 1 : 0.35, true);
    }
  }
}

// Behind them, a sea of dots that swells in slow waves and is calm in the middle, after
// Asciify's Swell background (https://asciify.org/backgrounds?bg=swell)
const GAP = 12, SIZES = 5;
function swell(ctx, W, H, t, color) {
  const dots = Array.from({ length: SIZES }, () => new Path2D());
  for (let y = GAP / 2; y < H; y += GAP) {
    for (let x = GAP / 2; x < W; x += GAP) {
      const wave = Math.sin(x * 0.006 + y * 0.004 + t * 0.35) + Math.sin(y * 0.009 - x * 0.003 - t * 0.27) + Math.sin(Math.hypot(x - W, y) * 0.007 - t * 0.4);
      const calm = clamp(Math.hypot((x - W / 2) / Math.max(W, 520), (y - H / 2) / H) * 3 - 0.55);
      const size = Math.round(clamp(wave / 2.4 + 0.15) * calm * SIZES);
      if (size) dots[size - 1].rect(x - size * 0.45, y - size * 0.45, size * 0.9, size * 0.9);
    }
  }
  ctx.globalAlpha = 0.34;
  ctx.fillStyle = color;
  for (const path of dots) ctx.fill(path);
}

// Draws in `canvas` until stopped, the picture in the middle of `box`, an element over it. `paused` says when it needn't be seen.
export function startLoading(canvas, paused = () => false, picture = wheel, box = canvas) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  let target = 0, p = 0, frame = 0, last = 0, first = true;
  function paint(time) {
    const { clientWidth: W, clientHeight: H } = canvas, ratio = Math.min(2, devicePixelRatio || 1);
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) [canvas.width, canvas.height] = [W * ratio, H * ratio].map(Math.round);
    const css = getComputedStyle(canvas), colors = { fg: css.color, accent: css.getPropertyValue("--accent") };
    const from = canvas.getBoundingClientRect(), at = box.getBoundingClientRect();
    const w = Math.min(10, (at.width * 0.8) / COLS, (at.height * 0.72) / ROWS / 1.95), h = w * 1.95;
    const left = at.left - from.left + (at.width - COLS * w) / 2, top = at.top - from.top + (at.height - ROWS * h) * 0.42;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, W, H);
    swell(ctx, W, H, time / 1000, colors.accent);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const fonts = [400, 700].map((weight) => `${weight} ${w / 0.6}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`);
    let font;
    picture((x, y, c, color, alpha, bold) => {
      ctx.globalAlpha = clamp(alpha);
      ctx.fillStyle = colors[color];
      if (font !== fonts[+bold]) ctx.font = font = fonts[+bold];
      ctx.fillText(c, left + (x + 0.5) * w, top + (y + 0.5) * h);
    }, p, time / 1000);
  }
  function tick(time) {
    frame = requestAnimationFrame(tick);
    if (time - last < 45 || (paused() && !first)) return; // about 20 a second
    p += (target - p) * (calm.matches ? 1 : Math.min(1, (time - last) / 250));
    last = time;
    first = false;
    paint(calm.matches ? 0 : time);
  }
  frame = requestAnimationFrame(tick);
  return { progress: (to) => { target = to; }, stop: () => cancelAnimationFrame(frame) };
}
