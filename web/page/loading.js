// What fills the terminal until the machine has started: Kubernetes' wheel, in the
// terminal's letters. It turns, and takes its colour as the machine arrives. The way it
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

// Draws in `canvas` until stopped. `paused` says when it needn't be seen.
export function startLoading(canvas, paused = () => false) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  let target = 0, p = 0, frame = 0, last = 0, first = true;
  function paint(time) {
    const { clientWidth: W, clientHeight: H } = canvas, ratio = Math.min(2, devicePixelRatio || 1);
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) [canvas.width, canvas.height] = [W * ratio, H * ratio].map(Math.round);
    const css = getComputedStyle(canvas), colors = { fg: css.color, accent: css.getPropertyValue("--accent") };
    const w = Math.min(10, (W * 0.8) / COLS, (H * 0.72) / ROWS / 1.95), h = w * 1.95;
    const left = (W - COLS * w) / 2, top = (H - ROWS * h) * 0.42;
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    const fonts = [400, 700].map((weight) => `${weight} ${w / 0.6}px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`);
    let font;
    wheel((x, y, c, color, alpha, bold) => {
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
