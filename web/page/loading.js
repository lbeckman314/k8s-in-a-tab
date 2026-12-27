// What shows until the machine has started, and while K9s is on its way: a wave after
// Hokusai's "Under the Wave off Kanagawa" (about 1831), in big pixels. It rises, curls
// over, crashes and washes out, again and again, and takes its colour from the bottom up
// as the download arrives. Around it is a sea of dots that swells in slow waves, after
// Asciify's Swell background (https://asciify.org/backgrounds?bg=swell).
const clamp = (n) => Math.min(1, Math.max(0, n));
const CYCLE = 5.6; // seconds from one wave to the next

// The scene is painted on a small canvas, with a pixel for each of the big ones, in these
// colours. While it is painted, the red says which of them a pixel has.
const COLORS = ["#2f5fae", "#6fa3e0", "#fff3e2", "#7d8db5", "#e0a066"]; // water, its lines, foam, Mount Fuji, a boat
const [WATER, LINES, FOAM, FUJI, BOAT] = COLORS.keys();
const ink = (n) => `rgb(${n * 50 + 5} 0 0)`;
// where two meet, a pixel is something between them: only water, its lines and foam blend
const kind = (red) => (Math.abs(red - 155) < 12 ? FUJI : Math.abs(red - 205) < 12 ? BOAT : red >= 80 ? FOAM : red >= 32 ? LINES : WATER);

// The wave's outline at moments of its cycle, in a picture 100 wide and 60 high: a point to
// start from, then three for each curve. The ninth and tenth are its crest and tip.
const POSES = [
  [0, [-60, 50, -30, 49, -12, 48, 2, 46, 14, 44, 24, 43, 32, 44, 37, 44.6, 41, 45.5, 45, 46.6, 44, 46.8, 44, 47, 46, 47.5, 48, 48.5, 52, 49.5, 56, 50, 62, 51, 70, 51, 80, 49, 95, 46, 120, 44, 170, 46]], // a swell
  [0.3, [-60, 38, -30, 36, -12, 32, 0, 24, 8, 16, 20, 9, 31, 10, 37, 10.5, 42, 13, 44, 18, 41, 19, 39, 21, 37, 25, 34, 33, 36, 44, 49, 49, 58, 52, 70, 52, 80, 48, 95, 42, 120, 39, 170, 44]], // it has risen
  [0.52, [-60, 34, -30, 30, -12, 25, 2, 14, 14, 4, 34, -1, 48, 7, 56, 11, 60, 18, 59, 25, 53, 17, 43, 15, 36, 22, 29, 30, 31, 43, 46, 49, 58, 53, 70, 52, 80, 47, 95, 40, 120, 38, 170, 44]], // it curls over
  [0.68, [-60, 42, -30, 40, -12, 36, 4, 27, 18, 19, 38, 15, 54, 23, 65, 29, 72, 39, 72, 51, 65, 40, 56, 34, 48, 37, 42, 40, 42, 47, 50, 51, 58, 54, 68, 54, 80, 50, 95, 43, 120, 40, 170, 44]], // it lands
  [0.81, [-60, 46, -30, 45, -12, 43, 4, 40, 18, 37, 36, 37, 52, 41, 62, 44, 70, 48, 76, 51, 72, 51, 66, 51, 62, 51, 60, 51, 60, 52, 62, 52, 68, 53, 74, 52, 82, 50, 95, 45, 120, 42, 170, 45]], // it washes out
];
// the outline in between: a smooth curve through the poses, that ends where it began
function pose(at) {
  const n = POSES.length, i = POSES.findLastIndex(([when]) => when <= at);
  const near = (k) => { const j = ((k % n) + n) % n; return [POSES[j][0] + Math.floor(k / n), POSES[j][1]]; };
  const [[t0, a], [t1, b], [t2, c], [t3, d]] = [i - 1, i, i + 1, i + 2].map(near), long = t2 - t1, u = (at - t1) / long;
  return b.map((from, k) => {
    const out = ((c[k] - a[k]) / (t2 - t0)) * long * 0.7, into = ((d[k] - b[k]) / (t3 - t1)) * long * 0.7;
    return (2 * u ** 3 - 3 * u ** 2 + 1) * from + (u ** 3 - 2 * u ** 2 + u) * out + (3 * u ** 2 - 2 * u ** 3) * c[k] + (u ** 3 - u ** 2) * into;
  });
}
const mix = (a, b, by) => a + (b - a) * by;
const bump = (at, from, top, to) => clamp(Math.min((at - from) / (top - from), (to - at) / (to - top)));

function scene(c, t) {
  const at = (t / CYCLE) % 1, o = pose(at), P = (i) => [o[i * 2], o[i * 2 + 1]];
  const curl = bump(at, 0.25, 0.5, 0.78), landed = (at - 0.66) / 0.34; // the crash: from 0 to 1
  c.lineJoin = c.lineCap = "round";
  // Mount Fuji, far away, with snow
  c.fillStyle = ink(FUJI);
  c.beginPath(); c.moveTo(55, 52); c.lineTo(69, 39); c.lineTo(72, 39); c.lineTo(88, 52); c.fill();
  c.fillStyle = ink(FOAM);
  c.beginPath(); c.moveTo(65.5, 42.3); c.lineTo(69, 38.6); c.lineTo(72, 38.6); c.lineTo(76, 42.3); c.lineTo(73, 41.6); c.lineTo(70.5, 43.4); c.lineTo(68, 41.6); c.fill();
  // the great wave
  c.fillStyle = ink(WATER);
  c.beginPath(); c.moveTo(...P(0));
  for (let i = 1; i < o.length / 2; i += 3) c.bezierCurveTo(...P(i), ...P(i + 1), ...P(i + 2));
  c.lineTo(170, 130); c.lineTo(-60, 130); c.fill();
  // lines that the water runs up, from its foot to its tip: between its back and its inside
  const back = [[-26, 66], [-18, 54], [(P(3)[0] - 14), P(3)[1] + 14], P(3), P(4), P(5), P(9)], inside = [P(15), P(14), P(13), P(12), P(11), P(10), P(9)];
  c.strokeStyle = ink(LINES);
  c.lineWidth = 1.7;
  c.setLineDash([15, 6]);
  for (let i = 1; i < 6; i++) {
    const q = back.map(([x, y], k) => [mix(x, inside[k][0], i / 6), mix(y, inside[k][1], i / 6)]);
    c.lineDashOffset = -t * 13 - i * 8;
    c.beginPath(); c.moveTo(...q[0]); c.bezierCurveTo(...q[1], ...q[2], ...q[3]); c.bezierCurveTo(...q[4], ...q[5], ...q[6]); c.stroke();
  }
  c.setLineDash([]);
  // foam along the crest, whose fingers reach down like claws
  c.strokeStyle = c.fillStyle = ink(FOAM);
  c.lineWidth = 1.4 + 1.8 * bump(at, 0.02, 0.45, 1);
  c.beginPath(); c.moveTo(...P(3)); c.bezierCurveTo(...P(4), ...P(5), ...P(6)); c.bezierCurveTo(...P(7), ...P(8), ...P(9)); c.stroke();
  c.lineWidth = 1.6;
  for (let i = 0; i < 8 && curl; i++) {
    const u = i / 8, v = 1 - u, [x, y] = [0, 1].map((k) => v ** 3 * P(9)[k] + 3 * v * v * u * P(10)[k] + 3 * v * u * u * P(11)[k] + u ** 3 * P(12)[k]);
    const reach = curl * (5 + 1.8 * Math.sin(t * 4 + i * 1.9));
    c.beginPath(); c.moveTo(x, y - 1.5); c.quadraticCurveTo(x + 3.5, y + reach * 0.4, x + 0.8, y + reach); c.stroke();
  }
  // drops that the wind takes from the tip
  for (let i = 0; i < 9 && curl; i++) {
    const age = (t * 0.9 + i * 0.618) % 1;
    c.globalAlpha = curl * (1 - age);
    c.fillRect(P(9)[0] - 3 + ((i * 37) % 11) + age * 9, P(9)[1] - 9 + ((i * 17) % 9) + age * age * 14, 1.9, 1.9);
  }
  c.globalAlpha = 1;
  if (landed > 0) { // the crash: foam that spreads over the sea, and what it throws up
    const wide = 7 + 26 * Math.sqrt(landed), high = 5.5 * (1 - landed);
    c.beginPath();
    for (let i = 0; i < 9; i++) c.ellipse(70 + (i / 4 - 1) * wide, 51.5, wide / 6 + 0.6, high * (0.6 + 0.4 * Math.sin(i * 2.4 + t * 5)) + 0.4, 0, 0, 7);
    c.fill();
    for (let i = 0; i < 34; i++) {
      const go = landed * 0.34 * CYCLE - (i % 4) * 0.05, a = -Math.PI * (0.16 + 0.7 * ((i * 0.618) % 1)), fast = 26 + ((i * 29) % 23);
      const x = 71 + Math.cos(a) * fast * go, y = 50 + Math.sin(a) * fast * 1.35 * go + 34 * go * go, size = i % 3 ? 1.9 : 3;
      if (go > 0 && y < 53) c.fillRect(x, y, size, size);
    }
  }
  // smaller waves in front, and a boat between them, that the crash rocks
  for (const [top, far] of [[55, 31], [63, 23]]) {
    if (top > 60) {
      const rock = 0.9 + 3 * bump(at, 0.64, 0.72, 1), roll = Math.sin(t * 2.2) * rock, lift = -3 * bump(at, 0.66, 0.76, 0.95);
      c.fillStyle = ink(BOAT);
      c.beginPath(); c.moveTo(38, 56 + roll + lift); c.quadraticCurveTo(51, 61.5 + lift, 70, 53 - roll + lift); c.quadraticCurveTo(56, 68 + lift, 43, 64 + lift); c.fill();
    }
    const y = (x) => top + 2.4 * Math.sin((x - t * far * 0.22) / (far / 5)) + 1.4 * Math.sin((x + t * far * 0.15) / 3.7);
    c.beginPath(); c.moveTo(-60, y(-60));
    for (let x = -58; x <= 170; x += 2) c.lineTo(x, y(x));
    c.strokeStyle = ink(FOAM);
    c.lineWidth = 1.5;
    c.stroke();
    c.lineTo(170, 130); c.lineTo(-60, 130);
    c.fillStyle = ink(WATER);
    c.fill();
  }
  c.strokeStyle = ink(LINES);
  c.lineWidth = 1.2;
  c.setLineDash([11, 6, 5, 9]);
  for (let y = 69; y < 90; y += 6) {
    c.lineDashOffset = -t * (3 + (y % 5)) + y * 7;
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

// Draws in `canvas` until stopped, the wave in the middle of `box`, an element over it.
// `paused` says when it needn't be seen.
export function startLoading(canvas, paused = () => false, box = canvas) {
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  const small = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  let target = 0, p = 0, frame = 0, last = 0, began = 0;
  function paint(t) {
    const { clientWidth: W, clientHeight: H } = canvas, ratio = Math.min(2, devicePixelRatio || 1);
    if (!W || !H) return;
    if (canvas.width !== Math.round(W * ratio) || canvas.height !== Math.round(H * ratio)) [canvas.width, canvas.height] = [W * ratio, H * ratio].map(Math.round);
    const css = getComputedStyle(canvas), from = canvas.getBoundingClientRect(), at = box.getBoundingClientRect();
    const R = Math.min(at.width * 0.45, at.height * 0.44, 330), size = Math.max(4, Math.round(R / 30)), n = Math.ceil(R / size) + 1; // big pixels from the middle to the edge
    const X = Math.round(at.left - from.left + at.width / 2), Y = Math.round(at.top - from.top + at.height * 0.47), unit = R / 41;
    // not quite a circle: its edge moves with the water
    const edge = (x, y) => { const a = Math.atan2(y, x); return R * (1 + 0.012 * Math.sin(a * 5 + t * 0.8) + 0.01 * Math.sin(a * 8 - t * 0.6)); };
    small.canvas.width = small.canvas.height = n * 2; // which clears it, too
    small.setTransform(unit / size, 0, 0, unit / size, n - (45 * unit) / size, n - (37 * unit) / size);
    scene(small, t);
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
    if (time - last < 66 || (paused() && began)) return; // about 15 a second
    began ||= time;
    p += (target - p) * (calm.matches ? 1 : Math.min(1, (time - last) / 250));
    last = time;
    paint(calm.matches ? CYCLE * 0.52 : (time - began) / 1000 + CYCLE * 0.08);
  }
  frame = requestAnimationFrame(tick);
  return { progress: (to) => { target = to; }, stop: () => cancelAnimationFrame(frame) };
}
