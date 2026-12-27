// A small dog that keeps you company: it trots about the floor of the terminal, near and
// far, looks at the pointer, brings back a ball, and likes to be petted. It keeps out of
// the way: once you type it goes to the corner, and it soon falls asleep there. The button
// by the theme's sends it away, by jet pack, and calls it back, by parachute.
//
// It is drawn in flat pixels, but moves in three dimensions: x is along the floor, z goes
// from 0, near you, to 1, far away, and `high` is over the floor.
const COLORS = { b: "#e0a066", d: "#a8683a", w: "#fff3e2", k: "#2a1a12", n: "#7d5147", c: "#12c195", p: "#f0828c", // coat, ears, bib, eye, nose, collar, tongue
  r: "#e5484d", s: "#8f9cba", l: "#9aa7bd", y: "#ffd35c", o: "#ff8a3d" }; // and what it plays and flies with
// From its side
const HEAD = ["................", "..........dd....", "..........bbbb..", "..........dbkb..", "..........dbbwwn", "..........dbbww."];
const BODY = ["..bbbbbbbbccbb..", "..bbbbbbbbbcc...", "..bbbbbbbwwb....", "..bbbbbbbwwb...."];
const TAILS = [["d...............", ".d..............", ".db............."], ["................", "dd..............", "..b............."]];
const LEGS = [["..b.b....b.b....", "..b.b....b.b...."], ["..bb.....bb.....", ".b..b...b..b...."], ["...bb.....bb....", "...bb.....bb...."]];
const SITS = ["................", ".......dd.......", ".......bbbb.....", ".......dbkb.....", ".......dbbwwn...", ".......dbbww....", "......bbccb.....", ".....bbbbbb.....", "....bbbbwwb....."];
const RUMPS = [["d..bbbbbwwb.....", ".dbbbbbbbb......", "..bbbbbbbbb....."], ["...bbbbbwwb.....", "ddbbbbbbbb......", "..bbbbbbbbb....."]];
// From the front: its face moves over its head as it looks about
const SKULL = ["................", "....dbbbbbbd....", "...ddbbbbbbdd...", "...ddbbbbbbdd...", "...ddbbbbbbdd...", "....dbbbbbbd....", ".....bbbbbb....."];
const FACE = ["", "......bwwb......", "......bwwb......", ".....kbwwbk.....", ".....bbwwbb.....", "......wnnw......", "......wwww......"];
const CHEST = [".....cccccc.....", ".....bwwwwb.....", "....bbwwwwbb....", "....bbbwwbbb....", "....wwb..bww...."];
const COMES = [[".....cccccc.....", ".....bwwwwb.....", ".....bbwwbb.....", ".....bb..bb.....", ".....ww........."], [".....cccccc.....", ".....bwwwwb.....", ".....bbwwbb.....", ".....bb..bb.....", ".........ww....."]];
// and from behind
const GOES = [["....cccccc", "....bbbbbb", "....bbbbbb", "....bb..bb", "....bb"], ["....cccccc", "....bbbbbb", "....bbbbbb", "....bb..bb", "........bb"]].map((rows) => rows.map((row) => `.${row}`.padEnd(16, ".")));
const asleep = (breath) => [...Array(breath ? 7 : 6).fill("................"), ...(breath ? [] : ["....bbbb........"]), "...bbbbbb.......", "..bbbbbbbbdbbb..", ".dbbbbbbbddbbbn.", ".dbbbbbbccdddbb.", "..dbbbbbbbbbbbb."];
const PACK = ["..r...r..", ".rrr.rrr.", ".sws.sws.", ".sssssss.", ".sss.sss.", ".sss.sss."];
const FLAMES = [[".yyy.yyy.", ".oyo.oyo.", "..o...o.."], [".yoy.yoy.", "..y...y..", "..o......"]];
const CHUTE = [".......rrrwwwwrrr.......", ".....rrrrwwwwwwrrrr.....", "...wwrrrrwwwwwwrrrrww...", "..wwwrrrrwwwwwwrrrrwww..", "..wwwrrrrwwwwwwrrrrwww..", "..ww.rrr..wwww..rrr.ww..", "..l...l..........l...l..", "...l..l..........l..l...",
  "....l..l........l..l....", ".....l.l........l.l.....", "......l.l......l.l......", ".......ll......ll.......", "........l......l........", "........ll....ll........", ".........l....l........."];
const BALL = ["rrr", "rrr", "rrr"];

const W = 24, H = 34, LEFT = 4, TOP = 16; // its picture, and where the dog is in that
const PIXEL = 3, WIDTH = 16 * PIXEL, DEPTH = 74, PACE = 48; // px: of a pixel, of the dog, of the floor from near to far, and in a second
const clamp = (n, low = 0, high = 1) => Math.min(high, Math.max(low, n)), mix = (a, b, by) => a + (b - a) * by;
const size = (z) => 1 - 0.45 * z; // what is far away is smaller

// `floor()` is where it walks, {left, right, bottom} in the page, or nothing where it isn't
// wanted. With `lands` it comes down from above.
export function startDog(el, floor, lands = false) {
  const dog = el.querySelector("button"), [canvas, things] = el.querySelectorAll("canvas"), ball = el.querySelector("i"), says = el.querySelector("span");
  const calm = matchMedia("(prefers-reduced-motion: reduce)"), ctx = canvas.getContext("2d");
  let x = 0, z = 0, high = 0, rises = 0, to = null, left = false, view = "side", state = "sit", idle = 0;
  let timer = 0, frame = 0, thrown = null, carries = false, home = false, was = null, last = "";
  let before = 0, clock = 0, joy = 0, blink = 2, look = 0, tilt = 0, glances = 0, sighed = 0, pointer = null;
  const say = (text) => {
    says.textContent = text;
    says.getAnimations().forEach((a) => { a.cancel(); a.play(); });
  };
  const watch = (e) => { pointer = { x: e.clientX, when: performance.now() }; };
  addEventListener("pointermove", watch, { passive: true });
  addEventListener("pointerdown", watch, { passive: true });

  // Its picture, from sprites: [rows, x, y, whether to mirror them], each over the one before
  function draw(sprites) {
    const key = JSON.stringify(sprites);
    if (key === last) return;
    last = key;
    ctx.clearRect(0, 0, W, H);
    for (const [rows, dx, dy, mirrored] of sprites) rows.forEach((row, y) => [...row].forEach((c, i) => {
      if (!COLORS[c]) return;
      ctx.fillStyle = COLORS[c];
      ctx.fillRect(dx + (mirrored ? 15 - i : i), dy + y, 1, 1);
    }));
  }
  function sprites(walks) {
    const step = Math.floor(clock * (thrown || carries ? 14 : 9)) & 1, wags = Math.floor(clock * (joy ? 12 : 4)) & 1, shut = blink < 0 || (joy > 0.4 && !walks);
    const eyes = (rows) => (shut ? rows.map((r) => r.replaceAll("k", "d")) : rows), pants = joy > 0 && !carries;
    if (state === "sleep") return [[asleep(Math.floor(clock * 0.9) & 1), LEFT, TOP, left]];
    if (view === "side") {
      const head = walks ? 0 : -3, out = [];
      if (walks || high) out.push([[...Array(6).fill(""), ...BODY, ...LEGS[high ? 1 : 1 + step]], LEFT, TOP, left], [["", "", "", ...TAILS[wags]], LEFT, TOP, left], [eyes(HEAD), LEFT, TOP, left]);
      else out.push([[...eyes(SITS), ...RUMPS[wags]], LEFT, TOP, left]);
      const muzzle = (rows, dx, dy) => out.push([rows, LEFT + (left ? -dx - (high ? 0 : head) : dx + (high ? 0 : head)), TOP + dy, left]);
      if (pants) muzzle(["p"], 14, 6);
      if (carries) muzzle(BALL, 14, 4);
      return out;
    }
    if (view === "back") {
      const tail = [["w", "d", "d"], ["d", "d", "d"]][wags];
      return [[SKULL, LEFT, TOP], [GOES[walks ? step : 0].map((r, i) => (walks || i < 4 ? r : ".....bb..bb.....")), LEFT, TOP + 7], [tail, LEFT + (wags ? 8 : 7), TOP + 7]];
    }
    const down = walks || high ? COMES[step] : CHEST, dx = clamp(look, -1, 1), skew = walks ? 0 : tilt;
    const out = [[down, LEFT, TOP + 7]];
    SKULL.forEach((row, y) => out.push([[row], LEFT + (y < 3 ? skew : 0), TOP + y])); // with its head to one side
    eyes(FACE).forEach((row, y) => out.push([[row], LEFT + dx + (y < 3 ? skew : 0), TOP + y]));
    if (pants) out.push([["pp"], LEFT + 7 + dx, TOP + 7]);
    if (carries) out.push([BALL, LEFT + 6 + dx, TOP + 5]);
    return out;
  }
  // Puts everything in its place in the page
  function place(where, sway = 0) {
    const s = size(z), up = z * DEPTH + high;
    const put = `translate(${Math.round(x + sway)}px, ${Math.round(-up)}px) scale(${s.toFixed(3)})`;
    dog.style.transform = put;
    canvas.style.transform = `${put} translate(${-LEFT * PIXEL}px, ${(H - TOP - 12) * PIXEL}px)`;
    says.style.left = `${Math.round(x) + (left ? 4 : WIDTH - 12)}px`;
    says.style.bottom = `${Math.round(up + 34 * s)}px`;
    Object.assign(el.style, { left: `${where.left}px`, width: `${where.right - where.left}px`, top: `${where.bottom}px` });
  }
  const roll = () => {
    ball.style.transform = `translate(${thrown.x}px, ${-thrown.z * DEPTH - thrown.y}px) scale(${size(thrown.z)})`;
    ball.style.zIndex = thrown.z > z ? -1 : 1;
  };
  function drop() { thrown = null; carries = false; ball.hidden = true; }

  // Off by jet pack, or down by parachute, in the time that `play` takes; then `done`
  function film(play, done) {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    const where = floor();
    if (!where || calm.matches || document.hidden) return done();
    let began = 0, then = 0;
    el.hidden = false;
    drop();
    const step = (time) => {
      frame = requestAnimationFrame(step);
      began ||= then = time;
      if (time - then < 25 && time !== began) return;
      clock += (time - then) / 1000;
      then = time;
      if (!play((time - began) / 1000, where)) return;
      cancelAnimationFrame(frame);
      things.hidden = true;
      delete el.dataset.flies;
      done();
    };
    frame = requestAnimationFrame(step);
  }
  function leave(done) {
    const where = floor(), end = where ? where.right - where.left - WIDTH : 0, from = { x, z, high }, landing = el.dataset.flies === "chute";
    const side = x > end / 2 ? -1 : 1, lies = clamp(x + side * 62, 0, end); // where the pack comes down
    el.dataset.flies = "pack";
    state = "sit";
    joy = 0;
    blink = 9;
    const pen = things.getContext("2d");
    pen.clearRect(0, 0, 9, 6);
    PACK.forEach((row, y) => [...row].forEach((c, i) => { if (COLORS[c]) { pen.fillStyle = COLORS[c]; pen.fillRect(i, y, 1, 1); } }));
    film((t, at) => {
      if (landing) t += 1.75; // in the air already: straight off
      const on = t > 1.75, gone = Math.max(0, t - 2.4);
      if (t < 0.65) { // the pack falls, and bounces; the dog looks
        view = "side";
        left = lies < x;
        high = mix(from.high, 0, clamp(t * 5));
        if (t < 0.1) say("!");
      } else if (t < 1.35) { // goes to it
        x = mix(from.x, lies, clamp((t - 0.65) / 0.6));
        z = mix(from.z, 0, clamp((t - 0.65) / 0.6));
      } else if (!on) { // turns its back, and hops into it
        view = "back";
        high = 60 * Math.sin(clamp((t - 1.35) / 0.4) * Math.PI) * 0.35;
      } else { // away, up and into the distance
        view = "back";
        high = (landing ? from.high : 0) + 60 * gone + 260 * gone * gone;
        z = clamp(from.z * landing + gone * 0.75);
        x = clamp((landing ? from.x : lies) + Math.sin(gone * 3.2) * 46 * side * -1, -20, end + 20);
      }
      things.hidden = on;
      const falls = Math.max(0, 1 - t / 0.4), hops = t > 0.4 && t < 0.64 ? Math.sin((t - 0.4) * 13) * 11 : 0;
      things.style.transform = `translate(${lies + 10}px, ${-Math.round(falls * falls * at.bottom + hops)}px)`;
      const flame = FLAMES[Math.floor(t * 16) & 1];
      draw([...sprites(!on && t > 0.65 && t < 1.35), ...(on ? [[PACK, LEFT + 4, TOP + 6], [flame.slice(0, gone ? 3 : 1 + (Math.floor(t * 9) & 1)), LEFT + 4, TOP + 11]] : [])]);
      place(at, on && !gone ? (Math.floor(t * 30) & 1) * 2 - 1 : 0); // it shakes as it warms up
      return high + z * DEPTH > at.bottom + 60;
    }, done);
  }
  function land(done) {
    el.dataset.flies = "chute";
    view = "front";
    joy = 9;
    const at = floor(), end = at ? at.right - at.left - WIDTH : 0, down = end * (0.25 + Math.random() * 0.5), over = Math.random() < 0.5 ? -1 : 1;
    film((t, where) => { // out of the distance, from side to side
      const far = 1 - clamp(t / 3.4);
      z = far * 0.95;
      high = (where.bottom + 40) * far;
      look = Math.round(Math.sin(t * 2));
      x = clamp(down + Math.sin(t * 2.2) * 60 * far * over, 0, end);
      draw([[CHUTE, 0, 1], ...sprites(true)]);
      place(where);
      return !far;
    }, () => { high = z = 0; joy = 1.6; done(); });
  }

  const go = (tx, tz = 0) => { to = { x: tx, z: tz }; state = "walk"; idle = 0; };
  const leap = (speed) => { if (!calm.matches && !high) { rises = speed; high = 0.1; } };
  function tick() {
    const where = floor(), now = performance.now(), by = Math.min(0.12, (now - before) / 1000);
    before = now;
    el.hidden = !where || where.right - where.left < WIDTH * 2;
    timer = setTimeout(tick, el.hidden || document.hidden || (calm.matches && state !== "walk") ? 1000 : state === "sleep" ? 500 : 50);
    if (el.hidden || document.hidden) return;
    clock += state === "sleep" ? 0.5 : by;
    joy = Math.max(0, joy - by);
    if (was !== null) x = Math.max(0, x + was - where.left); // the floor is another one
    was = where.left;
    const end = where.right - where.left - WIDTH;
    if (thrown) { // it bounces off the floor and the edges, slower and slower
      thrown.vy -= 520 * by;
      for (const [k, most] of [["x", end + WIDTH - 12], ["z", 1]]) {
        thrown[k] += thrown[`v${k}`] * by;
        if (thrown[k] < 0 || thrown[k] > most) { thrown[k] = clamp(thrown[k], 0, most); thrown[`v${k}`] *= -0.75; }
        thrown[`v${k}`] *= Math.exp(-by * (thrown.y ? 0.35 : 1.6));
      }
      thrown.y = Math.max(0, thrown.y + thrown.vy * by);
      if (!thrown.y) thrown.vy = Math.abs(thrown.vy) > 60 ? Math.abs(thrown.vy) * 0.62 : 0;
      go(clamp(thrown.x - WIDTH / 2, 0, end), thrown.z);
      roll();
    }
    x = state === "sleep" ? end : clamp(x, 0, end);
    if (high) {
      rises -= 900 * by;
      high = Math.max(0, high + rises * by);
    }
    if (state === "walk") {
      to.x = Math.min(to.x, end);
      const dx = to.x - x, dz = (to.z - z) * DEPTH * 1.8, far = Math.hypot(dx, dz), pace = (calm.matches ? 1e6 : thrown ? 150 : carries ? 105 : PACE) * by;
      if (far > 2) { // which side of it is seen; it doesn't turn back and forth
        if (Math.abs(dx) > 3) left = dx < 0;
        const along = Math.abs(dz) > Math.abs(dx) * (view === "side" ? 1.3 : 0.8);
        view = along ? (dz > 0 ? "back" : "front") : "side";
      }
      const part = far ? Math.min(1, pace / far) : 1;
      x += dx * part;
      z += (to.z - z) * part;
      if (far <= pace + 1) {
        if (thrown) {
          if (thrown.y < 16 && Math.hypot(thrown.vx, thrown.vz * DEPTH) < 60) { // caught: back it comes
            const { back } = thrown;
            drop();
            carries = true;
            leap(120);
            go(Math.min(back, end), 0);
          }
        } else {
          state = home ? "sleep" : "sit";
          view = "front";
          idle = 0;
          if (carries) { drop(); joy = 2.5; leap(170); say("♥"); }
        }
      }
    } else if (state === "sit") {
      idle += by;
      if (idle > 3.5 && !calm.matches && Math.random() < by * 0.45) go(Math.random() * end, Math.random() < 0.6 ? Math.random() : 0);
    } else if ((sighed += by) > 1.2) {
      sighed = 0;
      say("z");
    }
    if (!calm.matches) {
      if ((blink -= by) < -0.13) blink = 1.5 + Math.random() * 3.5;
      // it looks at the pointer, or else about, with its head to one side now and then
      if ((glances -= by) < 0) {
        glances = 0.9 + Math.random() * 2;
        tilt = Math.random() < 0.3 ? (Math.random() < 0.5 ? -1 : 1) : 0;
        look = Math.floor(Math.random() * 3) - 1;
      }
      if (pointer && now - pointer.when < 5000) { const dx = pointer.x - where.left - x - WIDTH / 2; look = Math.abs(dx) < 40 ? 0 : Math.sign(dx); }
      if (state === "walk") look = 0;
    }
    draw(sprites(state === "walk"));
    place(where);
  }
  dog.onclick = () => {
    if (el.dataset.flies) return say("♥"); // in the air
    const throws = state !== "sleep" && !thrown && !carries && !calm.matches && ++el.petted % 2 === 0;
    home = false;
    if (!thrown && !carries) { state = "sit"; view = "front"; }
    idle = 0;
    joy = 2;
    leap(170);
    say("♥");
    if (throws) {
      const away = x > el.clientWidth / 2 ? -1 : 1;
      thrown = { x: x + WIDTH / 2, z, y: 26, vx: away * (170 + Math.random() * Math.min(300, el.clientWidth / 2)), vz: 0.7 + Math.random() * 0.9, vy: 230, back: x };
      ball.hidden = false;
      roll();
    }
    clearTimeout(timer);
    tick();
  };
  const stop = () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    removeEventListener("pointermove", watch);
    removeEventListener("pointerdown", watch);
    delete el.dataset.flies;
    drop();
    el.hidden = things.hidden = true;
  };
  el.petted = 0;
  delete el.dataset.flies;
  things.hidden = true;
  if (lands) land(() => { before = performance.now(); leap(110); tick(); });
  else tick();
  return {
    // out of the way, to sleep in the corner
    rest() {
      if (home || el.dataset.flies) return;
      home = true;
      drop();
      go(1e5);
    },
    leave: () => leave(stop),
    stop,
  };
}
