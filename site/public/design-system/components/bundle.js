/* Hermitbox — pixel beach engine. One classic script, assigns window.Hermitbox.
   Scenes: <div data-hb-scene data-time="day|dusk|night" data-crabs="4" data-interactive></div>
   then Hermitbox.mount(). Everything is drawn at low resolution and scaled by whole numbers. */
(function () {
  'use strict';

  // ---------- colour ----------
  function hex(h) {
    h = h.replace('#', '');
    var r = parseInt(h.substr(0, 2), 16), g = parseInt(h.substr(2, 2), 16), b = parseInt(h.substr(4, 2), 16);
    return (255 << 24 | b << 16 | g << 8 | r) >>> 0;
  }
  var BAYER = [0, 32, 8, 40, 2, 34, 10, 42, 48, 16, 56, 24, 50, 18, 58, 26, 12, 44, 4, 36, 14, 46, 6, 38, 60, 28, 52, 20, 62, 30, 54, 22, 3, 35, 11, 43, 1, 33, 9, 41, 51, 19, 59, 27, 49, 17, 57, 25, 15, 47, 7, 39, 13, 45, 5, 37, 63, 31, 55, 23, 61, 29, 53, 21];
  function bayer(x, y) { return (BAYER[(y & 7) * 8 + (x & 7)] + 0.5) / 64; }

  // Sprite palette (fixed in every scene)
  var SP = { K: '#0B1150', B: '#F58F1F', b: '#C0620A', t: '#FFB75A', d: '#1A1F5C', L: '#FFF5D6', R: '#FF4A26', r: '#C62A0B', P: '#9440FF', p: '#5E1FB8', W: '#FFFFFF', Z: '#4DF2D9', T: '#FFF0C2', X: '#FF2D55', S: '#FFE135', N: '#0B1150' };
  var SPU = {}; Object.keys(SP).forEach(function (k) { SPU[k] = hex(SP[k]); });

  // Scene palettes
  var TIMES = {
    deep: {
      sky: ['#0A1150', '#0E1862', '#16247A', '#243898', '#4560C0', '#8098E2'], sea: ['#5E78D2', '#3A54B4', '#2A42A2', '#1F3390', '#18287E'],
      shallow: '#4A65C8', foam: '#C9D6FF', wet: '#121D62', sand: '#16236E', sandDark: '#0F1958', sandLight: '#24348C',
      sun: '#E8EEFF', halo: '#8FA5F0', cloud: '#6A84D8', cloudShade: '#4660C0', glint: '#C9D6FF', shell: '#5E78D2', star: null, foot: '#0B1450', streak: true
    },
    day: {
      sky: ['#3FB4FF', '#6CCBFF', '#9BDCFF', '#C8EEFF'], sea: ['#0A55D9', '#0B6FE6', '#1192F2', '#22B4FA', '#5ACDFF'],
      shallow: '#8FE0FF', foam: '#FFFFFF', wet: '#E9AE45', sand: '#FFE49C', sandDark: '#F2BE57', sandLight: '#FFF6D2',
      sun: '#FFE135', halo: '#FFF3A8', cloud: '#FFFFFF', cloudShade: '#CDEBFF', glint: '#E9F8FF', shell: '#FF9EB0', star: null, foot: '#E9A93A'
    },
    dusk: {
      sky: ['#3B2AA8', '#7A3CC9', '#E2507A', '#FF8A5C', '#FFC46B'], sea: ['#2A1F8F', '#3C2DB0', '#5A3CC8', '#9450C8', '#E86A7A'],
      shallow: '#FFA27A', foam: '#FFF0C2', wet: '#C77A55', sand: '#FFC68A', sandDark: '#E79B62', sandLight: '#FFE0B0',
      sun: '#FFE135', halo: '#FFB35C', cloud: '#FF9E8A', cloudShade: '#C75A8A', glint: '#FFD36E', shell: '#FFF0C2', star: null, foot: '#D9844F'
    },
    night: {
      sky: ['#030824', '#060F3D', '#0A1A6B', '#12298F'], sea: ['#050B30', '#081446', '#0B1D5E', '#102A7E', '#173A9C'],
      shallow: '#1F4FB8', foam: '#4DE3D0', wet: '#141C5E', sand: '#1E2878', sandDark: '#161F68', sandLight: '#2C3890',
      sun: '#FFF0C2', halo: '#2A3FA8', cloud: '#1A2C8A', cloudShade: '#0F1E6E', glint: '#4DE3D0', shell: '#6F7BC4', star: '#C9D6FF', foot: '#111A58'
    }
  };
  function upal(p) {
    var o = {}; Object.keys(p).forEach(function (k) {
      var v = p[k]; o[k] = v == null ? null : typeof v === 'boolean' ? v : Array.isArray(v) ? v.map(hex) : hex(v);
    }); return o;
  }

  // ---------- sprite grids (36 x 26, feet on row 23) ----------
  var SW = 36, SH = 26;
  var CLAW = ['...PPPPP....', '..PPPPPPPP..', '.PPLPPPPPPPP', 'PPPPPPP.....', 'PPPPPP......', 'PPPLPPPPPP..', '.pppppppp...', '..pppp......'];
  var CLAW_SHUT = ['...PPPPP....', '..PPPPPPPP..', '.PPLPPPPPPPP', 'PPPPPPPPPP..', 'PPPPPPPPPP..', 'PPPLPPPPPP..', '.pppppppp...', '..pppp......'];
  function grid() { var g = []; for (var y = 0; y < SH; y++) { g.push([]); for (var x = 0; x < SW; x++) g[y].push('.'); } return g; }
  function rect(g, x0, y0, x1, y1, c) { for (var y = y0; y <= y1; y++) for (var x = x0; x <= x1; x++) if (x >= 0 && x < SW && y >= 0 && y < SH) g[y][x] = c; }
  function dot(g, x, y, c) { if (x >= 0 && x < SW && y >= 0 && y < SH) g[y][x] = c; }
  function stamp(g, ox, oy, rows) { rows.forEach(function (row, j) { for (var i = 0; i < row.length; i++) if (row[i] !== '.') dot(g, ox + i, oy + j, row[i]); }); }
  function box(g, o) {
    rect(g, 2, 4, 21, 21, 'B'); rect(g, 2, 4, 21, 6, 't'); rect(g, 2, 7, 21, 7, 'b'); rect(g, 10, 4, 12, 7, 'b'); rect(g, 20, 4, 21, 21, 'b');
    if (o.label !== false) { rect(g, 4, 10, 9, 14, 'L'); [[5, 11], [6, 12], [5, 13], [7, 13], [8, 13]].forEach(function (p) { dot(g, p[0], p[1], 'K'); }); }
    if (!o.tape) { rect(g, 12, 10, 21, 21, 'd'); rect(g, 12, 10, 21, 10, 'K'); }
    else { rect(g, 2, 5, 21, 5, 'T'); rect(g, 10, 4, 12, 21, 'T'); }
  }
  function eyes(g, kind, y, look) {
    var a = look < 0 ? 15 : 16, b = look < 0 ? 18 : 19;
    if (kind === 'open') { rect(g, 15, y, 16, y + 1, 'W'); dot(g, a, y + 1, 'K'); rect(g, 18, y, 19, y + 1, 'W'); dot(g, b, y + 1, 'K'); }
    else if (kind === 'closed') { rect(g, 15, y + 1, 16, y + 1, 'W'); rect(g, 18, y + 1, 19, y + 1, 'W'); }
    else if (kind === 'x') { stamp(g, 14, y, ['XW.WX', '.X.X.', 'XW.WX']); }
    else if (kind === 'wide') { rect(g, 15, y - 1, 16, y + 1, 'W'); dot(g, a, y, 'K'); rect(g, 18, y - 1, 19, y + 1, 'W'); dot(g, b, y, 'K'); }
  }
  var LEGS = [
    [[14, 22], [13, 23], [17, 22], [17, 23], [20, 22], [21, 23]],
    [[14, 22], [14, 23], [17, 22], [18, 23], [20, 22], [20, 23]],
    [[14, 22], [15, 23], [17, 22], [16, 23], [20, 22], [19, 23]],
    [[14, 22], [14, 23], [17, 22], [18, 23], [20, 22], [20, 23]]
  ];
  // pose: {out:0..3, eye:'open'|'closed'|'x'|'wide'|'none', legs:0..3|-1, claw:0|1|2 (up)|3 (shut), look:1|-1, tape, label,
  //        under:0..3 (legs under the box: moving), dots:0..3 (queue bubble), antenna:0|1|2 (offline: mast, mast + red X)}
  var UNDER = [[4, 7, 10, 13, 16, 19], [5, 8, 11, 14, 17, 20]];
  function drawPose(o) {
    var g = grid(); o = o || {};
    var out = o.out == null ? 3 : o.out, eye = o.eye || 'open', look = o.look || 1;
    box(g, o);
    if (!o.tape) {
      if (out === 3) {
        rect(g, 14, 16, 21, 21, 'R'); rect(g, 14, 20, 21, 21, 'r'); rect(g, 13, 17, 13, 21, 'R');
        if (eye !== 'x') [[16, 14], [16, 15], [19, 14], [19, 15]].forEach(function (p) { dot(g, p[0], p[1], 'R'); });
        eyes(g, eye, eye === 'x' ? 13 : 12, look);
        var cy = o.claw === 2 ? 10 : 13;
        stamp(g, 22, cy, o.claw === 3 ? CLAW_SHUT : CLAW);
        if (o.claw === 2) rect(g, 22, 18, 23, 20, 'R');
        rect(g, 22, 21, 24, 22, 'R');
        if (o.legs !== -1) (LEGS[o.legs || 0]).forEach(function (p) { dot(g, p[0], p[1], 'r'); });
      } else if (out === 2) {
        rect(g, 13, 18, 21, 21, 'R'); rect(g, 13, 20, 21, 21, 'r');
        eyes(g, eye, 15, look); rect(g, 22, 17, 26, 20, 'P'); rect(g, 22, 20, 26, 21, 'p'); dot(g, 24, 18, 'L');
      } else if (out === 1) {
        if (eye !== 'none') eyes(g, eye, 15, look);
        rect(g, 13, 20, 21, 21, 'r');
      }
    }
    if (o.under != null) { rect(g, 3, 22, 20, 22, 'R'); UNDER[o.under & 1].forEach(function (x) { dot(g, x, 23, 'r'); }); }
    if (o.dots != null) { stamp(g, 24, 0, ['LLLLLLLLLLL', 'LLLLLLLLLLL', 'LLLLLLLLLLL', 'LL.........']); for (var k = 0; k < o.dots; k++) rect(g, 25 + k * 3, 1, 26 + k * 3, 1, 'K'); }
    if (o.antenna) { rect(g, 6, 1, 6, 3, 'L'); if (o.antenna === 2) stamp(g, 4, 0, ['X...X', '.X.X.', '..X..']); else dot(g, 6, 0, 'L'); }
    return outline(g);
  }
  function outline(g) {
    var o = g.map(function (r) { return r.slice(); });
    for (var y = 0; y < SH; y++) for (var x = 0; x < SW; x++) if (g[y][x] === '.') {
      var n = [[1, 0], [-1, 0], [0, 1], [0, -1]];
      for (var i = 0; i < 4; i++) {
        var X = x + n[i][0], Y = y + n[i][1];
        if (X >= 0 && X < SW && Y >= 0 && Y < SH && 'Kd.'.indexOf(g[Y][X]) < 0) { o[y][x] = 'K'; break; }
      }
    }
    return o;
  }
  var cache = {};
  function frame(o) {
    var key = JSON.stringify(o);
    if (cache[key]) return cache[key];
    var g = drawPose(o), px = [];
    for (var y = 0; y < SH; y++) for (var x = 0; x < SW; x++) if (g[y][x] !== '.') px.push(x, y, SPU[g[y][x]]);
    return (cache[key] = px);
  }

  // ---------- animation library (shared with the Animations page) ----------
  // fps is the art frame rate. Pixels move in whole steps; nothing eases.
  var ANIM = {
    walk: { fps: 8, loop: true, frames: [{ legs: 0, dy: 0 }, { legs: 1, dy: -1 }, { legs: 2, dy: 0 }, { legs: 3, dy: -1 }], note: 'Default travel. 8 fps, 1 px bob on the lifted frames; feet print the sand on frames 1 and 3.' },
    scuttle: { fps: 16, loop: true, frames: [{ legs: 0, dy: 0, eye: 'wide' }, { legs: 1, dy: -1, eye: 'wide' }, { legs: 2, dy: 0, eye: 'wide' }, { legs: 3, dy: -1, eye: 'wide' }], note: 'Running from a wave or a click. Same cycle at 16 fps with wide eyes.' },
    idle: { fps: 8, loop: true, frames: [{}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, {}, { eye: 'closed' }, {}], note: 'Standing still: blinks once every ~2 s. Never perfectly frozen.' },
    look: { fps: 4, loop: true, frames: [{}, {}, { look: -1 }, { look: -1 }, {}, {}], note: 'Glances back over its box. Used while waiting on a slow call.' },
    wave: { fps: 8, loop: true, frames: [{}, { claw: 2 }, { claw: 2 }, {}, { claw: 2 }, { claw: 2 }, {}, {}, {}, {}], note: 'Hello. On hover, on first load, after a box is created.' },
    snap: { fps: 10, loop: true, frames: [{}, { claw: 3 }, {}, { claw: 3 }, {}, {}, {}, {}], note: 'Claw snaps twice. Snapshot taken, command copied.' },
    hide: { fps: 14, loop: false, frames: [{ out: 3, eye: 'wide' }, { out: 2 }, { out: 1 }, { out: 0 }], note: 'Into the box: fast, 4 frames at 14 fps. stop(), a scare, a failed request.' },
    peek: { fps: 8, loop: false, frames: [{ out: 0 }, { out: 1, eye: 'closed' }, { out: 1 }, { out: 1, look: -1 }, { out: 1 }, { out: 2 }, { out: 3, claw: 2 }, { out: 3 }], note: 'Out of the box: slower and careful, checks both ways. start(), wake(), a box arriving.' },
    starting: { fps: 6, loop: true, frames: [{ out: 1 }, { out: 1 }, { out: 1, eye: 'closed' }, { out: 1 }, { out: 1, look: -1 }, { out: 1 }], note: 'Eyes in the doorway while creating, starting or restoring.' },
    sleep: { fps: 2, loop: true, frames: [{ out: 1, eye: 'closed' }, { out: 1, eye: 'closed' }], z: true, note: 'Eyes shut in the doorway, a z rises every 1.2 s. sleep(): memory kept, compute paused.' },
    rest: { fps: 1, loop: true, frames: [{ tape: true }], note: 'Box taped shut. rest(): compute released, files kept.' },
    stopped: { fps: 1, loop: true, frames: [{ out: 0 }], note: 'Empty doorway. Stopped, or an empty state.' },
    failed: { fps: 12, loop: true, frames: [{ eye: 'x', dx: 0 }, { eye: 'x', dx: 1 }, { eye: 'x', dx: 0 }, { eye: 'x', dx: -1 }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }, { eye: 'x' }], smoke: true, note: 'X eyes and a 1 px shudder, a puff of smoke. Failed state and 5xx errors.' },
    moving: { fps: 8, loop: true, frames: [{ out: 1, under: 0, dy: 0 }, { out: 1, under: 1, dy: -1 }, { out: 1, under: 2, dy: 0 }, { out: 1, under: 3, dy: -1 }], note: 'The box walks: legs under it, eyes in the doorway. move(): the sandbox is moving to another host.' },
    queued: { fps: 3, loop: true, frames: [{ out: 1, dots: 0 }, { out: 1, dots: 1 }, { out: 1, dots: 2 }, { out: 1, dots: 3 }, { out: 1, dots: 3, eye: 'closed' }, { out: 1, dots: 3 }], note: 'Eyes in the doorway under a … bubble that fills one dot at a time. queue(): waiting for capacity.' },
    offline: { fps: 2, loop: true, frames: [{ out: 1, antenna: 2 }, { out: 1, antenna: 1, look: -1 }, { out: 1, antenna: 2, look: -1 }, { out: 1, antenna: 1 }], note: 'An antenna on the box blinks a red X; the crab looks both ways. offline(): the host stopped answering. Nothing is lost.' },
    dangle: { fps: 12, loop: true, frames: [{ legs: 0, eye: 'wide', dy: -4 }, { legs: 2, eye: 'wide', dy: -5 }, { legs: 1, eye: 'wide', dy: -4 }, { legs: 3, eye: 'wide', claw: 2, dy: -5 }], note: 'Picked up: legs paddle in the air. Dragging a box.' }
  };

  // ---------- scene ----------
  function Scene(el, opts) {
    if (!(this instanceof Scene)) return new Scene(el, opts);
    this.el = el; var d = el.dataset || {};
    opts = opts || {};
    this.o = {
      time: opts.time || d.time || 'deep',
      px: +(opts.px || d.px || 4),
      crabs: +(opts.crabs != null ? opts.crabs : (d.crabs != null ? d.crabs : 3)),
      sky: +(opts.sky != null ? opts.sky : (d.sky != null ? d.sky : 0.42)),
      shore: +(opts.shore != null ? opts.shore : (d.shore != null ? d.shore : 0.62)),
      interactive: opts.interactive != null ? opts.interactive : ('interactive' in d),
      labels: opts.labels != null ? opts.labels : ('labels' in d),
      sun: opts.sun != null ? +opts.sun : (d.sun != null ? +d.sun : 0.78),
      clouds: +(opts.clouds != null ? opts.clouds : (d.clouds != null ? d.clouds : 4)),
      seed: +(opts.seed || d.seed || 7),
      hint: opts.hint != null ? opts.hint : ('hint' in d),
      max: +(opts.max || d.max || 9),
      still: opts.still || ('still' in d),
      tide: +(opts.tide != null ? opts.tide : (d.tide != null ? d.tide : 1)),
      asleep: opts.asleep || ('asleep' in d),
      fade: opts.fade || d.fade || d.fadeBottom || null,
      fadeTop: opts.fadeTop || d.fadeTop || null,
      fadeRows: +(opts.fadeRows || d.fadeRows || 24),
      wander: opts.wander != null ? opts.wander : !('nowander' in d),
      names: opts.names || (d.names ? d.names.split(',').map(function (n) { return n.trim(); }).filter(Boolean) : null)
    };
    // fade colour 'page' = the page background (--bg), so one scene works in Deep and Paper
    var pageBg = function (v) { if (v !== 'page') return v; var c = getComputedStyle(el).getPropertyValue('--bg').trim(); return c || '#0A1150'; };
    this.o.fade = this.o.fade && pageBg(this.o.fade); this.o.fadeTop = this.o.fadeTop && pageBg(this.o.fadeTop);
    this.pal = upal(TIMES[this.o.time] || TIMES.deep); this.streak = !!(TIMES[this.o.time] || {}).streak;
    this.rand = mulberry(this.o.seed);
    this.crabs = []; this.parts = []; this.t = 0; this.listeners = []; this.nextId = 1;
    var cs = getComputedStyle(el); if (cs.position === 'static') el.style.position = 'relative';
    el.style.overflow = 'hidden';
    this.cv = document.createElement('canvas');
    this.cv.style.cssText = 'position:absolute;left:0;top:0;image-rendering:pixelated;image-rendering:crisp-edges;display:block;touch-action:none';
    this.cv.setAttribute('aria-hidden', 'true');
    el.insertBefore(this.cv, el.firstChild);
    this.ctx = this.cv.getContext('2d');
    this.layer = document.createElement('div');
    this.layer.style.cssText = 'position:absolute;inset:0;pointer-events:none';
    el.appendChild(this.layer);
    if (this.o.hint && this.o.interactive) {
      var h = document.createElement('div'); h.className = 'hb-scene-hint';
      h.textContent = 'click sand: create · click crab: sleep / wake · drag: fork · drag into the sea: delete';
      el.appendChild(h);
    }
    this.reduced = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.resize();
    var self = this;
    if (window.ResizeObserver) { this.ro = new ResizeObserver(function () { self.resize(); }); this.ro.observe(el); }
    var n0 = this.o.names && opts.crabs == null && d.crabs == null ? this.o.names.length : this.o.crabs;
    for (var i = 0; i < n0; i++) { var c0 = this.add((i + 0.5 + (this.rand() - 0.5) * 0.4) * this.w / n0, this.sandY(), { mode: 'idle', quiet: true, name: this.o.names ? this.o.names[i] : null }); if (this.o.asleep) { c0.mode = 'sleep'; c0.z = this.rand() * 1.2; } }
    if (this.o.interactive) this.bind();
    this.step(0.016); this.draw();
    if (!(this.o.still || this.reduced)) this.loop();
    if ('IntersectionObserver' in window) {
      this.io = new IntersectionObserver(function (e) { self.visible = e[0].isIntersecting; }); this.io.observe(el);
    } else this.visible = true;
  }
  function mulberry(a) { return function () { a |= 0; a = a + 0x6D2B79F5 | 0; var t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }

  Scene.prototype.resize = function () {
    var r = this.el.getBoundingClientRect(), p = this.o.px;
    var w = Math.max(40, Math.ceil(r.width / p)), h = Math.max(30, Math.ceil(r.height / p));
    if (w === this.w && h === this.h) return;
    this.w = w; this.h = h;
    this.cv.width = w; this.cv.height = h; this.cv.style.width = (w * p) + 'px'; this.cv.style.height = (h * p) + 'px';
    this.img = this.ctx.createImageData(w, h); this.buf = new Uint32Array(this.img.data.buffer);
    this.skyH = Math.round(h * this.o.sky); this.shoreY = Math.round(h * this.o.shore);
    var R = mulberry(this.o.seed * 31);
    this.grain = new Uint8Array(w * h); for (var i = 0; i < w * h; i++) this.grain[i] = (R() * 255) | 0;
    this.foot = new Float32Array(w * h);
    this.wet = new Float32Array(w); for (var x = 0; x < w; x++) this.wet[x] = this.shoreY;
    this.stars = []; for (i = 0; i < w * this.skyH / 140; i++) this.stars.push([(R() * w) | 0, (R() * this.skyH * 0.9) | 0, R() * 6]);
    this.cloudsL = []; for (i = 0; i < this.o.clouds; i++) this.cloudsL.push(this.mkCloud(R, R() * w));
    this.glints = []; for (i = 0; i < w * (this.shoreY - this.skyH) / 40; i++) this.glints.push([R() * w, this.skyH + 1 + R() * (this.shoreY - this.skyH - 2), 1 + (R() * 4 | 0), R() * 6]);
    this.shells = []; for (i = 0; i < w / 30; i++) this.shells.push([(R() * w) | 0, this.shoreY + 6 + ((R() * (h - this.shoreY - 8)) | 0), R() < 0.5 ? 0 : 1]);
    var self = this; this.crabs.forEach(function (c) { c.x = Math.min(c.x, self.w - 10); c.y = Math.max(Math.min(c.y, self.h - 2), self.shoreY + 26); });
  };
  Scene.prototype.mkCloud = function (R, x) {
    var n = 3 + (R() * 3 | 0), blobs = [], s = 3 + R() * 4;
    for (var i = 0; i < n; i++) blobs.push([i * s * 1.3 - n * s * 0.6, -R() * s * 0.6, s * (0.7 + R() * 0.6)]);
    return { x: x, y: 2 + R() * Math.max(2, this.skyH * 0.55), v: 0.6 + R() * 1.2, b: blobs };
  };
  Scene.prototype.sandX = function () { return 22 + this.rand() * Math.max(10, this.w - 44); };
  Scene.prototype.sandY = function () { var top = this.shoreY + 30, bot = this.h - 3 - (this.o.fade ? Math.round(this.o.fadeRows * 0.75) : 0); if (bot < top) bot = top; return top + this.rand() * Math.max(1, bot - top); };
  // the emptiest patch of sand: best of 12 tries, scored by distance to the nearest crab
  Scene.prototype.free = function () {
    var best = null, bd = -1, self = this;
    for (var k = 0; k < 12; k++) {
      var x = this.sandX(), y = this.sandY(), md = 1e9;
      this.crabs.forEach(function (o) { md = Math.min(md, Math.hypot((o.x - x) / 40, (o.y - y) / 12)); });
      if (md > bd) { bd = md; best = [x, y]; }
    }
    return best;
  };
  Scene.prototype.spot = function (c, nearShore) {
    var best = null, bd = -1, self = this;
    for (var k = 0; k < 8; k++) {
      var x = Math.max(18, Math.min(this.w - 18, c.x + (this.rand() - 0.5) * 140)), y = nearShore ? this.shoreY + 24 + this.rand() * 4 : this.sandY();
      var md = 1e9; this.crabs.forEach(function (o) { if (o !== c) md = Math.min(md, Math.hypot((o.x - x) / 40, (o.y - y) / 10)); });
      if (md > bd) { bd = md; best = [x, y]; }
    }
    return best;
  };
  Scene.prototype.on = function (f) { this.listeners.push(f); };
  Scene.prototype.emit = function (ev, c) {
    var counts = { running: 0, sleeping: 0, total: this.crabs.length, by: {} }, self = this;
    this.crabs.forEach(function (k) { var w = self.state(k); counts.by[w] = (counts.by[w] || 0) + 1; if (w === 'sleeping') counts.sleeping++; else if (w === 'running') counts.running++; });
    this.listeners.forEach(function (f) { f(ev, c, counts); });
  };
  var NAMES = ['box-7a2', 'box-c1f', 'box-90e', 'box-4bd', 'box-e33', 'box-a08', 'box-51c', 'box-d6f', 'box-2e9', 'box-b47', 'box-f15', 'box-38a'];
  Scene.prototype.add = function (x, y, o) {
    o = o || {};
    var c = { id: this.nextId++, x: x, y: y, dir: this.rand() < 0.5 ? 1 : -1, mode: o.mode || 'drop', t: 0, f: 0, wait: 1 + this.rand() * 3, z: 0, alt: o.alt || 0, vy: 0, name: o.name || NAMES[(this.nextId - 2) % NAMES.length], data: o.data };
    if (c.mode === 'drop') { c.alt = 70 + this.rand() * 20; }
    this.crabs.push(c);
    if (this.o.labels) this.label(c);
    if (!o.quiet) this.emit('create', c);
    return c;
  };
  Scene.prototype.label = function (c) {
    var t = document.createElement('div'); t.className = 'hb-scene-tag'; t.textContent = c.name; this.layer.appendChild(t); c.tag = t;
  };
  // names: every crab carries its sandbox's name (c.name). find() and rename() key on it.
  Scene.prototype.find = function (name) { for (var i = 0; i < this.crabs.length; i++) if (this.crabs[i].name === name) return this.crabs[i]; return null; };
  Scene.prototype.rename = function (c, name) { if (typeof c === 'string') c = this.find(c); if (!c) return null; c.name = name; if (c.tag) c.tag.textContent = name; this.emit('rename', c); return c; };
  // the word a crab shows: the API state for its mode
  var WORD = { drop: 'creating', peek: 'starting', idle: 'running', walk: 'running', flee: 'running', snap: 'snapshotting', hide: 'running', sleep: 'sleeping', drag: 'running', stopped: 'stopped', rest: 'resting', fail: 'failed', leave: 'deleting', wash: 'deleting', move: 'moving', queued: 'queued', offline: 'offline' };
  Scene.prototype.state = function (c) { return c.mode === 'hold' ? c.word : (WORD[c.mode] || 'running'); };

  // waterline: sea covers rows above it
  Scene.prototype.water = function (x) {
    var t = this.t * this.o.tide, p = t * 0.55;
    var reach = 7 * (0.5 + 0.5 * Math.sin(p)) + 2.2 * Math.sin(x * 0.07 + p * 1.3) + 1.2 * Math.sin(x * 0.19 - t * 1.1) + 0.8 * Math.sin(x * 0.031 + t * 0.4);
    return this.shoreY + reach;
  };

  Scene.prototype.loop = function () {
    var self = this, last = performance.now(), acc = 0;
    function f(now) {
      var dt = Math.min(0.1, (now - last) / 1000); last = now; acc += dt;
      if (acc >= 1 / 24) { if (self.visible !== false) { self.step(acc); self.draw(); } acc = 0; }
      self.raf = requestAnimationFrame(f);
    }
    this.raf = requestAnimationFrame(f);
  };
  Scene.prototype.destroy = function () { cancelAnimationFrame(this.raf); if (this.ro) this.ro.disconnect(); if (this.io) this.io.disconnect(); };

  // ---------- behaviour ----------
  Scene.prototype.step = function (dt) {
    this.t += dt; var self = this, W = this.w;
    for (var x = 0; x < W; x++) { var wl = this.water(x); if (wl > this.wet[x]) this.wet[x] = wl; else this.wet[x] = Math.max(wl, this.wet[x] - dt * 0.9); }
    // fade footprints, clear under water
    for (var i = 0; i < this.foot.length; i++) if (this.foot[i] > 0) this.foot[i] -= dt / 14;
    for (x = 0; x < W; x++) { var lim = Math.min(this.h, Math.ceil(this.water(x)) + 1); for (var y = this.skyH; y < lim; y++) this.foot[y * W + x] = 0; }
    this.cloudsL.forEach(function (c) { c.x += c.v * dt; if (c.x > W + 30) { c.x = -30; } });
    this.crabs.slice().forEach(function (c) { self.think(c, dt); });
    this.parts = this.parts.filter(function (p) { p.life -= dt; p.x += p.vx * dt; p.y += p.vy * dt; p.vy += (p.g || 0) * dt; return p.life > 0; });
    if (this.o.time === 'night' && this.rand() < dt * 3) { var gx = this.rand() * W; this.parts.push({ x: gx, y: this.water(gx | 0) - 1, vx: 0, vy: 0, life: 0.6 + this.rand(), c: this.pal.foam, k: 'spark' }); }
  };
  Scene.prototype.anim = function (c, name) { if (c.anim !== name) { c.anim = name; c.f = 0; c.ft = 0; } };
  Scene.prototype.think = function (c, dt) {
    var A, self = this;
    c.t += dt; c.ft = (c.ft || 0) + dt;
    var a = ANIM[c.anim] || ANIM.idle;
    if (c.ft >= 1 / a.fps) {
      c.ft = 0; c.f++;
      if (c.f >= a.frames.length) { c.f = a.loop ? 0 : a.frames.length - 1; c.done = !a.loop; } else c.done = false;
      var fr = a.frames[c.f];
      if ((c.anim === 'walk' || c.anim === 'scuttle' || c.anim === 'moving') && fr.dy === 0) this.print(c);
    }
    var safe = this.shoreY + 22;
    switch (c.mode) {
      case 'drop':
        this.anim(c, 'stopped');
        c.vy += 260 * dt; c.alt -= c.vy * dt;
        if (c.alt <= 0) {
          c.alt = 0;
          if (c.vy > 40) { for (var i = 0; i < 10; i++) this.parts.push({ x: c.x + (this.rand() - 0.5) * 20, y: c.y, vx: (this.rand() - 0.5) * 30, vy: -10 - this.rand() * 14, g: 50, life: 0.5, c: this.pal.sandLight }); c.vy = -c.vy * 0.25; c.alt = 0.01; }
          else { c.vy = 0; c.mode = 'peek'; this.anim(c, 'peek'); }
        }
        break;
      case 'hold':
        this.anim(c, 'starting'); break;
      case 'peek':
        if (c.done && c.want && c.want !== 'running' && c.want !== 'creating' && c.want !== 'starting') { var w0 = c.want; c.want = null; this.set(c, w0); break; }
        if (c.done) { c.want = null; c.mode = 'idle'; c.wait = 0.6 + this.rand() * 1.5; this.anim(c, 'wave'); c.waveT = 1.2; }
        break;
      case 'idle':
        if (c.waveT > 0) { c.waveT -= dt; if (c.waveT <= 0) this.anim(c, 'idle'); }
        else if (c.anim !== 'look' && c.anim !== 'snap') this.anim(c, 'idle');
        c.wait -= dt;
        if (c.wait < 0) {
          var r = this.rand();
          if (r < 0.62 && this.o.wander) { c.mode = 'walk'; var sp2 = this.spot(c, this.rand() < 0.3); c.tx = sp2[0]; c.ty = sp2[1]; }
          else if (r < 0.75) { this.anim(c, 'look'); c.wait = 1.5; }
          else if (r < 0.85) { this.anim(c, 'snap'); c.wait = 0.8; }
          else if (r < 0.93) { c.mode = 'hide'; this.anim(c, 'hide'); c.hold = 1 + this.rand() * 2; }
          else { this.anim(c, 'wave'); c.waveT = 1.2; c.wait = 1.4; }
          if (c.mode === 'idle' && c.wait < 0) c.wait = 1 + this.rand() * 3;
        }
        break;
      case 'walk': case 'flee':
        var sp = c.mode === 'flee' ? 30 : 11;
        this.anim(c, c.mode === 'flee' ? 'scuttle' : 'walk');
        var dx = c.tx - c.x, dy = c.ty - c.y, d = Math.hypot(dx, dy);
        if (Math.abs(dx) > 1) c.dir = dx > 0 ? 1 : -1;
        if (d < 1.5) { c.mode = 'idle'; c.wait = 0.8 + this.rand() * 2.5; }
        else { c.x += dx / d * sp * dt; c.y += dy / d * sp * dt * 0.7; }
        // a wave is coming: run
        if (c.mode === 'walk' && this.water(c.x | 0) > c.y - 26) { c.mode = 'flee'; c.tx = c.x + (this.rand() - 0.5) * 30; c.ty = Math.min(this.h - 3 - (this.o.fade ? Math.round(this.o.fadeRows * 0.75) : 0), c.y + 22 + this.rand() * 10); }
        break;
      case 'hide':
        if (c.done) { c.hold -= dt; if (c.hold < 0) { c.mode = 'peek'; this.anim(c, 'peek'); } }
        break;
      case 'sleep':
        this.anim(c, 'sleep'); c.z -= dt;
        if (c.z < 0) { c.z = 1.2; this.parts.push({ x: c.x + (c.dir > 0 ? 2 : -2), y: c.y - 22, vx: 3 * c.dir, vy: -6, life: 2.2, c: SPU.Z, k: 'z' }); }
        break;
      case 'drag':
        this.anim(c, 'dangle'); break;
      case 'move':
        this.anim(c, 'moving');
        var mx = c.tx - c.x, my = c.ty - c.y, md2 = Math.hypot(mx, my);
        if (Math.abs(mx) > 1) c.dir = mx > 0 ? 1 : -1;
        if (md2 < 1.5) { c.mode = 'peek'; this.anim(c, 'peek'); this.emit('moved', c); }
        else { c.x += mx / md2 * 9 * dt; c.y += my / md2 * 9 * dt * 0.7; }
        break;
      case 'queued':
        this.anim(c, 'queued'); break;
      case 'offline':
        this.anim(c, 'offline'); break;
      case 'stopped':
        if (c.anim !== 'hide' || c.done) this.anim(c, 'stopped'); break;
      case 'rest':
        this.anim(c, 'rest'); break;
      case 'snap':
        this.anim(c, 'snap'); c.hold -= dt; if (c.hold < 0) { c.mode = 'idle'; c.wait = 1; } break;
      case 'fail':
        this.anim(c, 'failed'); c.z -= dt; if (c.z < 0) { c.z = 0.9; for (var s2 = 0; s2 < 3; s2++) this.parts.push({ x: c.x - 6 + s2 * 3, y: c.y - 24, vx: (s2 - 1) * 3, vy: -8, life: 1, c: hex('#8E9BDA') }); } break;
      case 'leave':
        this.anim(c, 'walk'); c.dir = c.tx > c.x ? 1 : (c.tx < c.x ? -1 : c.dir);
        var ddx = c.tx - c.x, ddy = this.water(c.x | 0) + 6 - c.y, dd2 = Math.hypot(ddx, ddy);
        if (dd2 < 2 || c.y < this.water(c.x | 0) + 8) { c.mode = 'wash'; c.sink = 0; this.anim(c, 'hide'); }
        else { c.x += ddx / dd2 * 14 * dt; c.y += ddy / dd2 * 14 * dt; }
        break;
      case 'wash':
        c.sink = (c.sink || 0) + dt * 8; c.x += Math.sin(this.t * 3) * dt * 4; c.y -= dt * 3;
        if (this.rand() < dt * 10) this.parts.push({ x: c.x + (this.rand() - 0.5) * 20, y: c.y - c.sink, vx: (this.rand() - 0.5) * 20, vy: -14, g: 40, life: 0.5, c: this.pal.foam });
        if (c.sink > 26) { this.remove(c); this.emit('delete', c); }
        break;
    }
    if (c.mode !== 'drag' && c.mode !== 'wash' && c.mode !== 'drop' && c.mode !== 'leave' && c.mode !== 'move' && c.y < safe - 2 && c.mode !== 'flee' && c.mode !== 'walk') { c.mode = 'walk'; c.tx = c.x; c.ty = safe + 8; }
    if (c.tag) { var p = this.o.px; c.tag.style.transform = 'translate(' + Math.round((c.x + (c.dir > 0 ? -5 : 5)) * p) + 'px,' + Math.round((c.y - 27 - (c.alt || 0)) * p) + 'px) translate(-50%,-100%)'; c.tag.dataset.state = this.state(c); }
  };
  Scene.prototype.print = function (c) {
    var W = this.w, fx = c.x | 0, fy = (c.y | 0);
    var pts = c.dir > 0 ? [-3, 0, 3] : [3, 0, -3];
    for (var i = 0; i < pts.length; i++) { var x = fx + pts[i] + ((c.f >> 1) & 1); if (x >= 0 && x < W && fy < this.h) this.foot[fy * W + x] = 1; }
  };
  Scene.prototype.remove = function (c) { var i = this.crabs.indexOf(c); if (i >= 0) this.crabs.splice(i, 1); if (c.tag) c.tag.remove(); };

  // public actions
  // create(x, y, {name, data}) or create({name, data}); x and y are optional
  Scene.prototype.create = function (x, y, o) {
    if (x && typeof x === 'object') { o = x; x = y = null; }
    if (this.crabs.length >= this.o.max) return null; o = o || {};
    var sp = x == null ? this.free() : [x, y == null ? this.sandY() : y];
    return this.add(sp[0], sp[1], { mode: o.instant ? 'idle' : 'drop', name: o.name, data: o.data, quiet: o.instant });
  };
  // move(c, x, y): the box walks to a new spot (another host); it peeks out when it arrives and emits 'moved'
  Scene.prototype.move = function (c, x, y) { var sp = x == null ? this.spot(c) : [x, y == null ? c.y : y]; c.mode = 'move'; c.tx = sp[0]; c.ty = Math.max(this.shoreY + 26, sp[1]); this.emit('move', c); };
  // queue(c): waiting for capacity. start() or wake() lets it out.
  Scene.prototype.queue = function (c) { c.mode = 'queued'; this.anim(c, 'hide'); this.emit('queue', c); };
  // offline(c): the host stopped answering. online(c) or start() brings it back.
  Scene.prototype.offline = function (c) { c.mode = 'offline'; this.emit('offline', c); };
  Scene.prototype.online = function (c) { c.mode = 'peek'; this.anim(c, 'peek'); this.emit('online', c); };
  Scene.prototype.sleep = function (c) { c.mode = 'sleep'; c.z = 0.3; this.anim(c, 'hide'); this.emit('sleep', c); };
  Scene.prototype.wake = function (c) { c.mode = 'peek'; this.anim(c, 'peek'); this.emit('wake', c); };
  Scene.prototype.stop = function (c) { c.mode = 'stopped'; this.anim(c, 'hide'); this.emit('stop', c); };
  Scene.prototype.start = function (c) { c.mode = 'peek'; this.anim(c, 'peek'); this.emit('start', c); };
  Scene.prototype.rest = function (c) { c.mode = 'rest'; this.emit('rest', c); };
  Scene.prototype.fail = function (c) { c.mode = 'fail'; c.z = 0; this.emit('fail', c); };
  Scene.prototype.snapshot = function (c) {
    c.mode = 'snap'; c.hold = 0.8;
    for (var i = 0; i < 16; i++) { var a = i / 16 * Math.PI * 2; this.parts.push({ x: c.x - 6 + Math.cos(a) * 4, y: c.y - 12 + Math.sin(a) * 4, vx: Math.cos(a) * 40, vy: Math.sin(a) * 30, life: 0.35, c: SPU.W }); }
    this.emit('snapshot', c);
  };
  Scene.prototype.del = function (c) { c.mode = 'leave'; c.tx = c.x + (this.rand() - 0.5) * 30; this.emit('delete-start', c); };
  Scene.prototype.fork = function (c, x, y) {
    if (this.crabs.length >= this.o.max) return null;
    var n = this.add(x, y, { mode: 'peek', quiet: true }); n.dir = c.dir; this.anim(n, 'peek');
    for (var i = 0; i < 12; i++) this.parts.push({ x: x + (this.rand() - 0.5) * 24, y: y - 12 + (this.rand() - 0.5) * 18, vx: 0, vy: -4, life: 0.4 + this.rand() * 0.3, c: SPU.W, k: 'spark' });
    this.emit('fork', n); return n;
  };

  // set(c, word): put a crab in an API state without the transition animation where there is none to play
  Scene.prototype.set = function (c, w) {
    if (typeof c === 'string') c = this.find(c); if (!c || this.state(c) === w) return c;
    switch (w) {
      case 'running': if (c.mode === 'idle') break; if (c.mode === 'offline') this.online(c); else if (c.mode === 'sleep') this.wake(c); else this.start(c); break;
      case 'creating': case 'starting': case 'restoring': c.mode = 'hold'; c.word = w; this.anim(c, 'starting'); this.emit(w, c); break;
      case 'sleeping': this.sleep(c); break;
      case 'stopped': this.stop(c); break;
      case 'resting': this.rest(c); break;
      case 'failed': this.fail(c); break;
      case 'queued': this.queue(c); break;
      case 'offline': this.offline(c); break;
      case 'moving': this.move(c); break;
      case 'snapshotting': this.snapshot(c); break;
      case 'deleting': this.del(c); break;
    }
    return c;
  };
  // sync([{name, state, data}]): match the beach to a live list. The first call places every crab in its state at once; after that new names drop in, missing names walk into the sea,
  // and every crab takes its row's state. Returns the crabs in list order.
  Scene.prototype.sync = function (list) {
    var self = this, keep = {}, out = [], first = !this.synced; this.synced = true;
    list.forEach(function (r) { keep[r.name] = 1; });
    this.crabs.slice().forEach(function (c) { if (!keep[c.name] && c.mode !== 'leave' && c.mode !== 'wash') self.del(c); });
    list.forEach(function (r) {
      var c = self.find(r.name);
      if (!c) { c = self.create({ name: r.name, data: r.data, instant: first }); if (!c) return; if (first) self.set(c, r.state); else c.want = r.state; }
      else { c.data = r.data != null ? r.data : c.data; if (c.mode === 'drop' || c.mode === 'peek') c.want = r.state; else self.set(c, r.state); }
      out.push(c);
    });
    return out;
  };

  Scene.prototype.bind = function () {
    var self = this, cv = this.cv, drag = null;
    this.el.style.cursor = 'pointer';
    function pos(e) { var r = cv.getBoundingClientRect(); return [(e.clientX - r.left) / self.o.px, (e.clientY - r.top) / self.o.px]; }
    function hit(x, y) {
      for (var i = self.crabs.length - 1; i >= 0; i--) { var c = self.crabs[i]; if (x > c.x - 18 && x < c.x + 18 && y > c.y - 24 - (c.alt || 0) && y < c.y + 2) return c; }
      return null;
    }
    cv.addEventListener('pointerdown', function (e) {
      var p = pos(e), c = hit(p[0], p[1]);
      if (c && c.mode !== 'wash' && c.mode !== 'drop') { drag = { c: c, x0: p[0], y0: p[1], moved: false }; cv.setPointerCapture(e.pointerId); e.preventDefault(); }
      else if (!c && p[1] > self.shoreY + 22) { self.create(p[0], p[1]); }
    });
    cv.addEventListener('pointermove', function (e) {
      if (!drag) return; var p = pos(e);
      if (!drag.moved && Math.hypot(p[0] - drag.x0, p[1] - drag.y0) > 4) {
        drag.moved = true;
        drag.ghost = { x: p[0], y: p[1] };
        drag.prev = drag.c.mode; drag.c.mode = 'drag';
        drag.c.alt = 10; drag.ox = drag.c.x; drag.oy = drag.c.y;
      }
      if (drag.moved) { drag.c.x = p[0]; drag.c.y = p[1] + 14; }
    });
    function end() {
      if (!drag) return; var c = drag.c;
      if (!drag.moved) { if (c.mode === 'sleep' || c.mode === 'stopped' || c.mode === 'rest') self.wake(c); else self.sleep(c); }
      else {
        c.alt = 0;
        if (c.y - 6 < self.water(c.x | 0) + 4) { c.mode = 'wash'; c.sink = 0; self.anim(c, 'hide'); }
        else {
          // fork: the original goes home, a copy lands where you let go
          var nx = c.x, ny = Math.min(self.h - 3, c.y); c.x = drag.ox; c.y = drag.oy; c.mode = 'idle'; c.wait = 1;
          self.fork(c, nx, ny);
        }
      }
      drag = null;
    }
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
  };

  // ---------- drawing ----------
  Scene.prototype.draw = function () {
    var W = this.w, H = this.h, b = this.buf, P = this.pal, t = this.t, i, x, y;
    var sky = P.sky, sea = P.sea, skyH = this.skyH;
    // sky: ordered-dither bands
    for (y = 0; y < skyH; y++) {
      var v = (y / Math.max(1, skyH - 1)) * (sky.length - 1), k = Math.min(sky.length - 2, v | 0), fr = v - k;
      for (x = 0; x < W; x++) b[y * W + x] = fr > bayer(x, y) ? sky[k + 1] : sky[k];
    }
    if (P.star) for (i = 0; i < this.stars.length; i++) { var s = this.stars[i]; if (Math.sin(t * 2 + s[2] * 7) > -0.3) b[s[1] * W + s[0]] = P.star; }
    // sun / moon
    var self_t = this.o.time, sx = Math.round(W * this.o.sun), sy = Math.round(skyH * (this.o.time === 'dusk' ? 0.86 : 0.32)), sr = this.o.time === 'night' ? 6 : (this.o.time === 'dusk' ? 11 : 8);
    if (skyH > 8) {
      for (y = sy - sr - 4; y <= sy + sr + 4; y++) for (x = sx - sr - 4; x <= sx + sr + 4; x++) {
        if (x < 0 || x >= W || y < 0 || y >= skyH) continue; var dd = Math.hypot(x - sx, y - sy);
        if (dd <= sr) b[y * W + x] = P.sun; else if (self_t !== 'night' && dd <= sr + 4 && ((x + y) & 1) === 0 && (dd - sr) / 4 < 0.5 + 0.5 * bayer(x, y)) b[y * W + x] = P.halo;
      }
      if (this.o.time === 'night') for (y = sy - sr; y <= sy + sr; y++) for (x = sx - sr; x <= sx + sr; x++) { if (Math.hypot(x - sx - 3, y - sy + 1) <= sr - 1 && y >= 0 && y < skyH && x >= 0 && x < W) b[y * W + x] = sky[1]; }
    }
    // clouds
    var cl = this.cloudsL;
    if (this.streak) for (i = 0; i < cl.length; i++) {
      var sc = cl[i];
      for (var j2 = 0; j2 < sc.b.length; j2++) {
        var sb = sc.b[j2], sy0 = Math.round(sc.y + sb[1] * 0.6 + j2 * 2), half2 = sb[2] * 3.2, sx0 = sc.x + sb[0] * 1.6;
        if (sy0 < 0 || sy0 >= skyH) continue;
        for (x = Math.floor(sx0 - half2); x <= sx0 + half2; x++) { if (x < 0 || x >= W) continue; var edge = Math.abs(x - sx0) / half2; if (edge > 0.6 && edge - 0.6 > bayer(x, sy0) * 0.4) continue; b[sy0 * W + x] = j2 % 2 ? P.cloudShade : P.cloud; }
      }
    }
    if (!this.streak) for (i = 0; i < cl.length; i++) {
      var c = cl[i];
      for (var j = 0; j < c.b.length; j++) {
        var bl = c.b[j], cx = c.x + bl[0], cy = c.y + bl[1], r = bl[2];
        for (y = Math.floor(cy - r); y <= cy + r; y++) for (x = Math.floor(cx - r * 1.6); x <= cx + r * 1.6; x++) {
          if (x < 0 || x >= W || y < 0 || y >= skyH) continue;
          var q = ((x - cx) / 1.6) * ((x - cx) / 1.6) + (y - cy) * (y - cy);
          if (q <= r * r && y <= c.y + 1) b[y * W + x] = (y > c.y - 1) ? P.cloudShade : P.cloud;
        }
      }
    }
    // sea
    var top = skyH;
    for (x = 0; x < W; x++) {
      var wl = this.water(x), wli = Math.floor(wl), seaRows = Math.max(1, this.shoreY - top);
      for (y = top; y < Math.min(H, wli); y++) {
        var dv = Math.min(1, (y - top) / seaRows) * (sea.length - 1), kk = Math.min(sea.length - 2, dv | 0), ff = dv - kk;
        var col = ff > bayer(x, y) ? sea[kk + 1] : sea[kk];
        // swell lines that drift
        var depth = (y - top) / seaRows, row = (y - top);
        if (row % 5 === 2) { var sp = (x + Math.floor(t * (3 + depth * 10) * (row % 2 ? 1 : -1))) % 17; if (sp < 0) sp += 17; if (sp < 4 + depth * 4) col = sea[Math.min(sea.length - 1, kk + 1)]; }
        if (wli - y <= 3) col = (wli - y <= 1 || ((x + y) & 1)) ? P.shallow : col;
        b[y * W + x] = col;
      }
      // foam edge
      if (wli >= top && wli < H) { b[wli * W + x] = P.foam; if (wli - 1 >= top && (Math.sin(x * 0.7 + t * 4) > 0.2)) b[(wli - 1) * W + x] = P.foam; }
      // sand
      var wet = this.wet[x];
      for (y = Math.max(top, wli + 1); y < H; y++) {
        var gi = y * W + x, g = this.grain[gi], base = y < wet + 1 ? P.wet : P.sand;
        if (g < 10) base = P.sandDark; else if (g > 246 && y > wet) base = P.sandLight;
        if (this.foot[gi] > 0 && this.foot[gi] > bayer(x, y) * 0.6) base = y < wet + 1 ? P.sandDark : P.foot;
        b[gi] = base;
      }
    }
    // glints on the water
    for (i = 0; i < this.glints.length; i++) {
      var gl = this.glints[i], on = Math.sin(t * 1.7 + gl[3] * 5);
      if (on > 0.45) { var gx = Math.floor(gl[0] + t * 1.5) % W, gy = gl[1] | 0; for (var n = 0; n < gl[2]; n++) { var xx = (gx + n) % W; if (gy < this.water(xx) - 2) b[gy * W + xx] = P.glint; } }
    }
    if (this.o.time !== 'day') { // sun/moon path on water
      for (y = top + 1; y < this.shoreY - 2; y += 2) { var wob = Math.round(Math.sin(y * 1.3 + t * 3) * 2), half = 2 + ((y - top) / 4 | 0); for (x = sx - half + wob; x < sx + half + wob; x += 2) if (x >= 0 && x < W && Math.sin(x * 2.1 + y + t * 5) > 0) b[y * W + x] = P.glint; }
    }
    // shells on the sand
    for (i = 0; i < this.shells.length; i++) {
      var sh = this.shells[i]; if (sh[1] >= H) continue; var s0 = sh[1] * W + sh[0];
      if (sh[1] > this.wet[sh[0]] + 1) { b[s0] = P.shell; if (sh[0] + 1 < W) b[s0 + 1] = P.shell; if (sh[2] && sh[1] - 1 >= 0) b[s0 - W] = P.shell; }
    }
    // crabs, back to front
    var cr = this.crabs.slice().sort(function (a, b) { return a.y - b.y; });
    for (i = 0; i < cr.length; i++) this.drawCrab(cr[i]);
    // particles
    for (i = 0; i < this.parts.length; i++) {
      var p = this.parts[i], px = Math.round(p.x), py = Math.round(p.y);
      if (p.k === 'z') { var Z = [[0, 0], [1, 0], [2, 0], [1, 1], [0, 2], [1, 2], [2, 2]]; for (j = 0; j < Z.length; j++) this.put(px + Z[j][0], py + Z[j][1], p.c); }
      else if (p.k === 'spark') { if (Math.sin(p.life * 20) > 0) this.put(px, py, p.c); }
      else this.put(px, py, p.c);
    }
    if (this.o.fade) {
      var fc = hex(this.o.fade), fr0 = Math.max(0, H - this.o.fadeRows);
      for (y = fr0; y < H; y++) { var ft = (y - fr0 + 1) / (H - fr0); for (x = 0; x < W; x++) if (ft > bayer(x, y)) b[y * W + x] = fc; }
    }
    if (this.o.fadeTop) {
      var tc = hex(this.o.fadeTop), tr = Math.min(H, this.o.fadeRows);
      for (y = 0; y < tr; y++) { var tt = 1 - (y + 1) / tr; for (x = 0; x < W; x++) if (tt > bayer(x, y)) b[y * W + x] = tc; }
    }
    this.ctx.putImageData(this.img, 0, 0);
  };
  Scene.prototype.put = function (x, y, c) { if (x >= 0 && y >= 0 && x < this.w && y < this.h) this.buf[y * this.w + x] = c; };
  Scene.prototype.drawCrab = function (c) {
    var a = ANIM[c.anim] || ANIM.idle, fr = a.frames[Math.min(c.f || 0, a.frames.length - 1)] || {};
    var pose = { out: fr.out, eye: fr.eye, legs: fr.legs, claw: fr.claw, look: fr.look, tape: fr.tape, under: fr.under, dots: fr.dots, antenna: fr.antenna };
    if (c.mode !== 'walk' && c.mode !== 'flee' && c.mode !== 'drag' && c.mode !== 'leave' && c.mode !== 'move') { if (pose.legs == null) pose.legs = 0; }
    var px = frame(pose), dir = c.dir, alt = Math.round(c.alt || 0), ox = Math.round(c.x) - (dir > 0 ? 17 : 18), oy = Math.round(c.y) - 23 + (fr.dy || 0) - alt + (fr.dx ? 0 : 0);
    ox += fr.dx || 0;
    // shadow on the sand
    if (c.mode !== 'wash') {
      var sw = alt > 0 ? Math.max(4, 14 - alt / 6) : 13, cxs = Math.round(c.x) + (dir > 0 ? -5 : 5);
      for (var x = cxs - sw; x <= cxs + sw; x++) { if (alt > 0 && ((x + Math.round(c.y)) & 1)) continue; this.put(x, Math.round(c.y) + 1, this.pal.sandDark); }
    }
    var cut = c.mode === 'wash' ? Math.round(c.y) - Math.round(c.sink || 0) + 1 : 1e9;
    for (var i = 0; i < px.length; i += 3) {
      var sx = dir > 0 ? px[i] : SW - 1 - px[i], X = ox + sx, Y = oy + px[i + 1];
      if (Y > cut) continue;
      this.put(X, Y, px[i + 2]);
    }
  };

  // ---------- standalone sprite players (Animations page, status chips) ----------
  function Player(el, name, opts) {
    opts = opts || {}; var p = opts.px || 4, cv = document.createElement('canvas');
    cv.width = SW; cv.height = SH + 6; cv.style.cssText = 'width:' + SW * p + 'px;height:' + (SH + 6) * p + 'px;image-rendering:pixelated;display:block';
    el.appendChild(cv); var ctx = cv.getContext('2d'), img = ctx.createImageData(SW, SH + 6), b = new Uint32Array(img.data.buffer);
    var a = ANIM[name], f = 0, ft = 0, last = performance.now(), parts = [], zt = 0, t = 0, ground = opts.ground ? hex(opts.ground) : 0, foot = opts.foot ? hex(opts.foot) : 0;
    function put(x, y, c) { if (x >= 0 && y >= 0 && x < SW && y < SH + 6) b[y * SW + x] = c; }
    function render() {
      b.fill(0);
      if (ground) { for (var x = 0; x < SW; x++) for (var y = SH + 1; y < SH + 6; y++) b[y * SW + x] = ground; }
      var fr = a.frames[f] || {}, px = frame({ out: fr.out, eye: fr.eye, legs: fr.legs == null ? 0 : fr.legs, claw: fr.claw, look: fr.look, tape: fr.tape, under: fr.under, dots: fr.dots, antenna: fr.antenna });
      if (foot) for (x = 6; x < 26; x++) put(x, SH - 1, foot);
      for (var i = 0; i < px.length; i += 3) put(px[i] + (fr.dx || 0), px[i + 1] + (fr.dy || 0) + 2, px[i + 2]);
      parts.forEach(function (q) { var Z = q.k === 'z' ? [[0, 0], [1, 0], [2, 0], [1, 1], [0, 2], [1, 2], [2, 2]] : [[0, 0], [1, 0], [0, 1], [1, 1]]; Z.forEach(function (z) { put(Math.round(q.x) + z[0], Math.round(q.y) + z[1], q.c); }); });
      ctx.putImageData(img, 0, 0);
    }
    function tick(now) {
      var dt = Math.min(0.1, (now - last) / 1000); last = now; ft += dt; t += dt;
      if (ft >= 1 / a.fps) { ft = 0; f++; if (f >= a.frames.length) f = a.loop ? 0 : (opts.hold ? a.frames.length - 1 : 0); }
      if (a.z) { zt -= dt; if (zt < 0) { zt = 1.2; parts.push({ x: 24, y: 10, vx: 3, vy: -5, life: 2, c: SPU.Z, k: 'z' }); } }
      if (a.smoke && f === 1 && !parts.length) for (var i = 0; i < 4; i++) parts.push({ x: 14 + i * 2, y: 6, vx: (i - 1.5) * 2, vy: -6, life: 0.9, c: hex('#8E9BDA') });
      parts = parts.filter(function (q) { q.life -= dt; q.x += q.vx * dt; q.y += q.vy * dt; return q.life > 0 && q.y > -3; });
      render(); req = requestAnimationFrame(tick);
    }
    var req; render();
    if (!(window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches)) req = requestAnimationFrame(tick);
    return { stop: function () { cancelAnimationFrame(req); }, canvas: cv };
  }

  // copy buttons: <button data-copy="text"> (install line, agent prompt). Label flips to "copied" for 2 s.
  function bindCopy(root) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-copy]'), function (b) {
      if (b._hbc) return; b._hbc = 1;
      b.addEventListener('click', function () {
        var t = b.getAttribute('data-copy'), lab = b.querySelector('span') || b, old = lab.textContent;
        function done() { b.setAttribute('data-copied', ''); lab.textContent = 'copied'; setTimeout(function () { b.removeAttribute('data-copied'); lab.textContent = old; }, 2000); }
        try { navigator.clipboard.writeText(t).then(done, done); } catch (e) { done(); }
      });
    });
  }
  // tabs: <div data-hb-tabs> with [role=tab][aria-controls] buttons and [role=tabpanel] panels
  function bindTabs(root) {
    Array.prototype.forEach.call(root.querySelectorAll('[data-hb-tabs]'), function (box) {
      if (box._hbt) return; box._hbt = 1;
      var tabs = box.querySelectorAll('[role="tab"]');
      Array.prototype.forEach.call(tabs, function (t) {
        t.addEventListener('click', function () {
          Array.prototype.forEach.call(tabs, function (u) { var on = u === t; u.setAttribute('aria-selected', on); var pnl = document.getElementById(u.getAttribute('aria-controls')); if (pnl) pnl.hidden = !on; });
          var cp = box.querySelector('[data-copy-from]'); if (cp) { var pn = document.getElementById(t.getAttribute('aria-controls')); if (pn) cp.setAttribute('data-copy', pn.textContent.replace(/^\$ /gm, '')); }
        });
      });
    });
  }
  // docs depth gauge: <nav class="hb-depth" data-hb-depth> … <div class="hb-depth__track"><ol>…</ol><i class="hb-pip hb-depth__crab" data-state="running"></i></div>
  // Marks the section you are reading, moves the crab to it, and fills empty depth labels (1 m per 48 px of page).
  // Returns a handle { nav, mark(i), destroy() }. Calling depth() again on the same nav returns the same handle.
  // destroy() removes the window scroll and resize listeners and the link listeners. A page swap without a reload
  // must call it for the old page's gauge before removing it: Hermitbox.depth(oldNav).destroy().
  function depth(nav, o) {
    if (nav._hbd) return nav._hbd; o = o || {};
    var links = Array.prototype.slice.call(nav.querySelectorAll('a[href^="#"]')), crab = nav.querySelector('.hb-depth__crab'), track = nav.querySelector('.hb-depth__track') || nav;
    var heads = links.map(function (a) { return document.getElementById(decodeURIComponent(a.getAttribute('href').slice(1))); });
    var top0 = heads[0] ? heads[0].getBoundingClientRect().top + scrollY : 0;
    links.forEach(function (a, i) { var d = a.querySelector('.d'); if (d && !d.textContent && heads[i]) d.textContent = Math.max(0, Math.round((heads[i].getBoundingClientRect().top + scrollY - top0) / 48)) + ' m'; });
    function mark(i) {
      links.forEach(function (a, j) { if (j === i) a.setAttribute('aria-current', 'true'); else a.removeAttribute('aria-current'); });
      if (crab && links[i]) { var r = links[i].getBoundingClientRect(), t = track.getBoundingClientRect(); crab.style.transform = 'translateY(' + Math.round(r.top - t.top + r.height / 2 - 7) + 'px)'; }
    }
    function current() { return Math.max(0, links.findIndex(function (a) { return a.getAttribute('aria-current') === 'true'; })); }
    function spy() {
      var off = (o.offset || 96), cur = 0;
      heads.forEach(function (h, i) { if (h && h.getBoundingClientRect().top - off <= 0) cur = i; });
      if (innerHeight + scrollY >= document.documentElement.scrollHeight - 2) cur = heads.length - 1;
      mark(cur);
    }
    function onResize() { mark(current()); }
    var clicks = links.map(function (a, i) { var f = function () { setTimeout(function () { mark(i); }, 0); }; a.addEventListener('click', f); return f; });
    var start = links.findIndex(function (a) { return a.getAttribute('aria-current') === 'true'; });
    if (start >= 0) mark(start); else spy();
    var spying = !o.static && !nav.hasAttribute('data-static');
    if (spying) addEventListener('scroll', spy, { passive: true });
    addEventListener('resize', onResize);
    var handle = {
      nav: nav, mark: mark,
      destroy: function () {
        if (spying) removeEventListener('scroll', spy, { passive: true });
        removeEventListener('resize', onResize);
        links.forEach(function (a, i) { a.removeEventListener('click', clicks[i]); });
        if (nav._hbd === handle) nav._hbd = null;
      }
    };
    nav._hbd = handle;
    return handle;
  }
  // docs theme switch: <div class="hb-dtheme"><button>deep</button><button>paper</button><button>auto</button></div>
  // Reflects and sets data-theme on <html> (dark = deep, light = paper; auto follows the system).
  function bindTheme(root) {
    Array.prototype.forEach.call(root.querySelectorAll('.hb-dtheme'), function (g) {
      if (g._hbth) return; g._hbth = 1; var bs = g.querySelectorAll('button'), de = document.documentElement;
      function show() { var t = de.getAttribute('data-theme-choice') || (de.getAttribute('data-theme') === 'light' ? 'paper' : 'deep'); Array.prototype.forEach.call(bs, function (b) { b.setAttribute('aria-pressed', b.textContent.trim() === t); }); }
      Array.prototype.forEach.call(bs, function (b) { b.addEventListener('click', function () { var w = b.textContent.trim(); de.setAttribute('data-theme-choice', w); de.setAttribute('data-theme', w === 'paper' ? 'light' : w === 'deep' ? 'dark' : (matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark')); show(); }); });
      show();
    });
  }
  function mount(root) {
    root = root || document; var out = []; bindCopy(root); bindTabs(root); bindTheme(root);
    Array.prototype.forEach.call(root.querySelectorAll('[data-hb-depth]'), function (el) { depth(el); });
    Array.prototype.forEach.call(root.querySelectorAll('[data-hb-scene]'), function (el) { if (!el._hb) { el._hb = new Scene(el); out.push(el._hb); } });
    Array.prototype.forEach.call(root.querySelectorAll('[data-hb-anim]'), function (el) { if (!el._hb) el._hb = Player(el, el.dataset.hbAnim, { px: +(el.dataset.px || 4), ground: el.dataset.ground, foot: el.dataset.foot }); });
    return out;
  }

  window.Hermitbox = { Scene: Scene, Player: Player, mount: mount, bindCopy: bindCopy, bindTabs: bindTabs, bindTheme: bindTheme, depth: depth, ANIM: ANIM, TIMES: TIMES, SPRITE: SP, frame: frame, version: '3.1.0' };
})();
