// A small dog that keeps you company: it walks along the bottom of the terminal, fetches
// a ball, and likes to be petted. It keeps out of the way: once you type it goes to the
// corner, and it soon falls asleep there. The button by the theme's sends it away, by jet pack,
// and calls it back, by parachute.
const COLORS = { b: "#e0a066", d: "#a8683a", w: "#fff3e2", k: "#2a1a12", n: "#7d5147", c: "#12c195" }; // coat, ears, bib, eye, nose, collar
const HEAD = ["................", "..........dd....", "..........bbbb..", "..........dbkb..", "..........dbbbbn", "..........dbbbb."];
const BODY = ["..bbbbbbbbccbb..", "..bbbbbbbbbcc...", "..bbbbbbbwwb....", "..bbbbbbbwwb...."];
const TAILS = [["d...............", ".d..............", ".db............."], ["................", "dd..............", "..b............."]];
const LEGS = [["..b.b....b.b....", "..b.b....b.b...."], ["..bb.....bb.....", ".b..b...b..b...."], ["...bb.....bb....", "...bb.....bb...."]];
const over = (rows, top, from) => rows.map((row, y) => [...row].map((c, x) => { const o = top[y - from]?.[x]; return o && o !== "." ? o : c; }).join(""));
const standing = (tail, legs) => over([...HEAD, ...BODY, ...LEGS[legs]], TAILS[tail], 3);
const sitting = (tail) => ["................", ".......dd.......", ".......bbbb.....", ".......dbkb.....", ".......dbbbbn...", ".......dbbbb....", "......bbccb.....",
  ".....bbbbbb.....", "....bbbbwwb.....", tail ? "...bbbbbwwb....." : "d..bbbbbwwb.....", tail ? "ddbbbbbbbb......" : ".dbbbbbbbb......", "..bbbbbbbbb....."];
const asleep = (breath) => [...Array(breath ? 7 : 6).fill("................"), ...(breath ? [] : ["....bbbb........"]), "...bbbbbb.......", "..bbbbbbbbdbbb..", ".dbbbbbbbddbbbn.", ".dbbbbbbccdkkbb.", "..dbbbbbbbbbbbb."];
// What it flies with: in a picture of 24 by 32, that has the dog at 4, 14
const GEAR = { r: "#e5484d", w: "#fff3e2", l: "#9aa7bd", g: "#7d8db5", y: "#ffd35c", o: "#ff8a3d" };
const CHUTE = [".......rrrwwwwrrr.......", ".....rrrrwwwwwwrrrr.....", "...wwrrrrwwwwwwrrrrww...", "..wwwrrrrwwwwwwrrrrwww..", "..wwwrrrrwwwwwwrrrrwww..", "..ww.rrr..wwww..rrr.ww..", "..l...l....ll....l...l..", "...l..l....ll....l..l...",
  "....l..l...ll...l..l....", ".....l.l...ll...l.l.....", "......l.l..ll..l.l......", ".......ll..ll..ll.......", "........l..ll..l........", ".........l.ll.l.........", "..........llll.........."];
const PACK = [...Array(20).fill(""), ".....rr", "....rrrr", "....gggg", "....gwgg", "....gggg", "....gggg", ".....gg"];
const FLAMES = [[".....yy", "....oyyo", ".....oo", ".....o"], ["....oyyo", ".....yy", "....oyo", "......o"]];
const PIXEL = 3, WIDTH = 16 * PIXEL, STEP = 110; // ms for a step

// `floor()` is where it walks, {left, right, bottom} in the page, or nothing where it isn't wanted
// With `lands` it comes down from above.
export function startDog(el, floor, lands = false) {
  const dog = el.querySelector("button"), ball = el.querySelector("i"), says = el.querySelector("span"), ctx = dog.firstElementChild.getContext("2d"), gear = el.querySelector(":scope > canvas");
  const calm = matchMedia("(prefers-reduced-motion: reduce)");
  let x = 0, to = null, left = false, state = "sit", ticks = 0, idle = 0, hop = 0, timer = 0, thrown = null, last = "", home = false, was = null, high = 0, frame = 0;
  const say = (text) => {
    says.textContent = text;
    says.getAnimations().forEach((a) => { a.cancel(); a.play(); });
  };
  function draw(rows) {
    const key = rows.join("") + left;
    if (key === last) return;
    last = key;
    ctx.clearRect(0, 0, 16, 12);
    rows.forEach((row, y) => [...row].forEach((c, i) => {
      if (c === ".") return;
      ctx.fillStyle = COLORS[c];
      ctx.fillRect(left ? 15 - i : i, y, 1, 1);
    }));
  }
  function wear(rows) {
    const c = gear.getContext("2d");
    c.clearRect(0, 0, 24, 32);
    rows.forEach((row, y) => [...row].forEach((k, i) => {
      if (!GEAR[k]) return;
      c.fillStyle = GEAR[k];
      c.fillRect(left ? 23 - i : i, y, 1, 1);
    }));
  }
  function place(at, dx = 0) {
    dog.style.transform = `translate(${Math.round(x + dx)}px, ${Math.round(-high)}px)`;
    gear.style.transform = `translate(${Math.round(x + dx) - 4 * PIXEL}px, ${Math.round(-high) + 6 * PIXEL}px)`;
    Object.assign(el.style, { left: `${at.left}px`, width: `${at.right - at.left}px`, top: `${at.bottom}px` });
  }
  // Off by jet pack, or down by parachute; then `done`
  function fly(up, done) {
    const at = floor();
    clearTimeout(timer);
    cancelAnimationFrame(frame);
    if (!at || calm.matches || document.hidden) return done();
    const top = at.bottom + 60, from = high, end = at.right - at.left - WIDTH; // out of sight
    let began = 0;
    el.hidden = gear.hidden = false;
    ball.hidden = true;
    thrown = null;
    if (!up) { x = end * (0.25 + Math.random() * 0.5); left = Math.random() < 0.5; high = top; }
    const step = (time) => {
      frame = requestAnimationFrame(step);
      began ||= time;
      const t = (time - began) / 1000, beat = Math.floor(t * 12) & 1;
      if (up) {
        const lift = Math.max(0, t - 0.45); // it warms up first
        high = from + 90 * lift + 620 * lift * lift;
        draw(sitting(beat));
        wear([...PACK, ...FLAMES[beat]]);
        place(at, lift ? Math.sin(t * 9) * 2 : beat * 2 - 1);
      } else {
        high = Math.max(0, top * (1 - t / 3)); // three seconds
        draw(standing(beat, 0));
        wear(CHUTE);
        place(at, Math.sin(t * 2.6) * Math.min(16, high / 6));
      }
      if (up ? high < top : high > 0) return;
      cancelAnimationFrame(frame);
      gear.hidden = true;
      done();
    };
    frame = requestAnimationFrame(step);
  }
  const go = (where) => { to = where; state = "walk"; idle = 0; };
  function tick() {
    const at = floor();
    el.hidden = !at || at.right - at.left < WIDTH * 2;
    timer = setTimeout(tick, el.hidden || document.hidden ? 1000 : state === "sleep" ? 900 : STEP);
    if (el.hidden || document.hidden) return;
    ticks++;
    if (was !== null) x = Math.max(0, x + was - at.left); // the floor is another one
    was = at.left;
    const end = at.right - at.left - WIDTH;
    if (thrown) { // it bounces, slower and slower
      thrown.x = Math.min(end + WIDTH / 2, Math.max(0, thrown.x + thrown.vx));
      thrown.vx *= 0.9;
      thrown.vy -= 5;
      thrown.y = Math.max(0, thrown.y + thrown.vy);
      if (!thrown.y) thrown.vy = Math.abs(thrown.vy) > 7 ? Math.abs(thrown.vy) * 0.55 : 0;
      ball.style.transform = `translate(${thrown.x}px, ${-thrown.y}px)`;
      to = Math.min(end, Math.max(0, thrown.x - WIDTH / 2));
      state = "walk";
    }
    x = state === "sleep" ? end : Math.min(x, end);
    if (to !== null) to = Math.min(to, end);
    if (state === "walk") {
      const by = to - x, pace = thrown ? 14 : 5;
      if (Math.abs(by) > 1) left = by < 0;
      x += Math.sign(by) * Math.min(pace, Math.abs(by));
      if (Math.abs(to - x) < 1) {
        if (thrown && !thrown.y && Math.abs(thrown.vx) < 1) { thrown = null; ball.hidden = true; say("♥"); hop = 4; }
        if (!thrown) { state = home ? "sleep" : "sit"; idle = 0; }
      }
      draw(standing(ticks & 1, 1 + (ticks & 1)));
    } else if (state === "sit") {
      draw(hop ? standing(ticks & 1, 0) : sitting(ticks >> 2 & 1));
      if (++idle > 25 && !calm.matches) {
        if (idle > 25 && Math.random() < 0.06) go(Math.random() * end);
      }
    } else {
      draw(asleep(ticks & 1));
      if (ticks % 6 === 0) say("z");
    }
    if (hop) hop--;
    high = hop % 4 ? 9 : 0;
    place(at);
    says.style.left = `${Math.round(x) + (left ? 4 : WIDTH - 12)}px`;
  }
  dog.onclick = () => {
    if (!gear.hidden) return say("♥"); // in the air
    const throws = state !== "sleep" && !thrown && !calm.matches && ++el.petted % 2 === 0;
    home = false;
    state = thrown ? state : "sit";
    idle = 0;
    hop = calm.matches ? 0 : 4;
    say("♥");
    if (throws) {
      const away = x > el.clientWidth / 2 ? -1 : 1;
      thrown = { x: x + WIDTH / 2, y: 20, vx: away * (12 + Math.random() * Math.min(24, el.clientWidth / 28)), vy: 22 };
      ball.hidden = false;
    }
    clearTimeout(timer);
    tick();
  };
  el.petted = 0;
  gear.hidden = true;
  if (lands) fly(false, () => { hop = 3; tick(); });
  else tick();
  return {
    // out of the way, to sleep in the corner
    rest() {
      if (home || !gear.hidden) return;
      home = true;
      thrown = null;
      ball.hidden = true;
      go(1e5);
      if (calm.matches) x = 1e5;
    },
    leave() { fly(true, () => this.stop()); },
    stop() { clearTimeout(timer); cancelAnimationFrame(frame); el.hidden = gear.hidden = true; },
  };
}
