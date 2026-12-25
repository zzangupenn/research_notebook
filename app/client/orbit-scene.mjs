import { roleColors as color } from './orbit-layout.mjs';

export function mountOrbit(root, graph, onSelect, onHover) {
  const $ = (s) => root.querySelector(s),
    canvas = $('canvas'),
    c = canvas.getContext('2d'),
    detail = $('footer');
  let { nodes, groups, edges, byId } = graph;
  const stars = [],
    dust = [],
    sprites = [];
  const pi = Math.PI,
    tau = 2 * pi,
    clamp = (value, low, high) => Math.min(high, Math.max(low, value));
  let W,
    H,
    Y,
    S,
    dpr,
    sel = null,
    hover = null,
    zoom = 1,
    yaw = 0,
    pitch = 0,
    roll = 0,
    center = [0, 0, 0],
    goal = center.slice(),
    frame,
    seed = 459,
    portrait = false;
  const rnd = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  const design = { cloud: 0.4, glow: 0.5 };
  let panX = 0,
    panY = 0,
    stageH = 0;

  function glow(g, x, y, r, rgb, alpha) {
    const f = g.createRadialGradient(x, y, 0, x, y, r);
    f.addColorStop(0, rgb);
    f.addColorStop(1, rgb + '00');
    g.globalAlpha = alpha;
    g.fillStyle = f;
    g.fillRect(x - r, y - r, r * 2, r * 2);
    g.globalAlpha = 1;
  }
  function dot(g, x, y, r, fill) {
    g.beginPath();
    g.arc(x, y, r, 0, tau);
    g.fillStyle = fill;
    g.fill();
  }
  function background() {
    if (stars.length) return;
    seed = 95012;
    for (let i = 0; i < 139000; i++) {
      const a = tau * rnd(),
        h = rnd() * 2 - 1,
        dist = 2800 + 1300 * rnd(),
        r = Math.sqrt(1 - h * h) * dist;
      stars.push([r * Math.cos(a), h * dist, r * Math.sin(a), rnd() ** 7, rnd()]);
    }
    for (let j = 0; j < 9; j++) {
      const tex = document.createElement('canvas');
      tex.width = tex.height = 192;
      const g = tex.getContext('2d'),
        pixels = g.createImageData(192, 192),
        raw = pixels.data;
      const grid = Float32Array.from({ length: 16384 }, rnd),
        v = (x, y) => grid[(x & 127) + ((y & 127) << 7)],
        mix = (a, b, t) => a + t * (b - a);
      function noise(x, y) {
        let i = Math.floor(x),
          k = Math.floor(y),
          a = x - i,
          b = y - k;
        a *= a * (3 - 2 * a);
        b *= b * (3 - 2 * b);
        return mix(mix(v(i, k), v(i + 1, k), a), mix(v(i, k + 1), v(i + 1, k + 1), a), b);
      }
      const col = [
        [47, 99, 205],
        [103, 68, 218],
        [48, 143, 183],
      ][j % 3];
      for (let i = 0, p = 0; i < 192; i++)
        for (let k = 0; k < 192; k++) {
          let x = k / 96 - 1,
            y = i / 96 - 1,
            falloff = Math.max(0, 1 - x * x - y * y),
            q = 0,
            m = 0.61;
          x = x * 3 + 13;
          y = y * 3 + 11;
          for (let u = 0; u < 6; u++) {
            q += m * noise(x, y);
            [x, y] = [x * 1.8 - y * 0.98, y * 1.8 + x * 0.98];
            m *= 0.52;
          }
          raw[p++] = col[0];
          raw[p++] = col[1];
          raw[p++] = col[2];
          raw[p++] = Math.min(255, Math.max(0, q - 0.28) ** 2 * 380 * falloff ** 1.7);
        }
      g.putImageData(pixels, 0, 0);
      sprites.push(tex);
    }
    for (let i = 0; i < 360; i++) {
      const a = (i * tau) / 360,
        r = 3000 + 1030 * rnd(),
        x = r * Math.cos(a),
        z = r * Math.sin(a);
      const y = -0.36 * x + 290 * Math.cos(5 * a) + 540 * (rnd() + rnd() - 1);
      dust.push([
        x,
        y,
        z,
        210 + 680 * rnd() ** 2,
        (i % 3) * 3 + (Math.sin(a * 5) > 0.26 ? 1 : Math.sin(a * 5) < -0.54 ? 2 : 0),
      ]);
    }
  }
  // The sky shares the same world, camera orientation, projection, zoom and pan as the journals.
  function drawSky(px, py, basis) {
    c.fillStyle = '#030711';
    c.fillRect(0, 0, W, H);
    const scale = S * zoom * 1600,
      ox = W / 2 + px,
      oy = Y + py,
      [ux, uy, uz, vx, vy, vz, wx, wy, wz] = basis;
    const [ax, ay, az] = center;
    c.globalCompositeOperation = 'lighter';
    for (let i = 0; i < dust.length; i++) {
      const [X, Y0, Z, size, k] = dust[i],
        x = X - ax,
        y = Y0 - ay,
        z = Z - az,
        d = 1600 - (wx * x + wy * y + wz * z);
      if (d < 150) continue;
      const s = scale / d,
        u = ox + s * (ux * x + uy * y + uz * z),
        v = oy + s * (vx * x + vy * y + vz * z),
        r = size * s;
      if (u < -r || u > W + r || v < -r || v > H + r) continue;
      c.globalAlpha = Math.min(1, design.cloud * 0.39);
      c.drawImage(sprites[k], u - r, v - r, 2 * r, 2 * r);
    }
    c.fillStyle = '#bedbff';
    for (let i = 0; i < stars.length; i++) {
      const st = stars[i],
        x = st[0] - ax,
        y = st[1] - ay,
        z = st[2] - az,
        d = 1600 - (wx * x + wy * y + wz * z);
      if (d < 100) continue;
      const k = scale / d,
        u = ox + k * (ux * x + uy * y + uz * z);
      if (u < 0 || u > W) continue;
      const v = oy + k * (vx * x + vy * y + vz * z);
      if (v < 0 || v > H) continue;
      const a = st[3],
        r = (0.41 + a * 0.87) * clamp(Math.sqrt(k * 3), 0.52, 2.3);
      if (a > 0.88) {
        glow(c, u, v, r * 5, '#7aabff', a * 0.24);
        c.fillStyle = '#bedbff';
      }
      c.globalAlpha = (0.33 + 0.51 * st[4]) * clamp(zoom, 0.35, 1);
      c.fillRect(u - r * 0.6, v - r * 0.6, r * 1.2, r * 1.2);
    }
    c.globalAlpha = 1;
    c.globalCompositeOperation = 'source-over';
  }

  function clearHover() {
    hover = null;
    onHover(null);
  }
  function placeControls() {
    detail.classList.toggle('overflow', detail.scrollHeight > detail.clientHeight + 1);
    root.style.setProperty('--info-height', detail.offsetHeight + 'px');
  }
  let top = 0,
    markers = [],
    centroids = [],
    idLabels = [];
  function tint(hex, amount) {
    const rgb = parseInt(hex.slice(1), 16);
    const channel = (v) => Math.round(v + (amount > 0 ? 255 - v : v) * amount);
    return 'rgb(' + [channel(rgb >> 16), channel((rgb >> 8) & 255), channel(rgb & 255)].join(',') + ')';
  }
  function starlight(n) {
    const { u: x, v: y, screenR: r, col, power } = n;
    const lit = n.layer > 0,
      alpha = lit ? 1 : n.light * clamp(0.97 + 0.00035 * n.zp, 0.74, 1);
    if (r < 1.05) {
      c.globalAlpha = alpha;
      dot(c, x, y, 0.85 * r, col);
      return;
    }
    const hot = n === sel ? color.focus : tint(col, lit ? 0.34 : 0.29 + 0.52 * power),
      z = r * 1.84;
    const f = c.createRadialGradient(x, y, 0, x, y, z);
    f.addColorStop(0, hot);
    f.addColorStop(0.19, hot);
    f.addColorStop(0.4, col + 'b8');
    f.addColorStop(0.69, col + '37');
    f.addColorStop(1, col + '00');
    c.globalAlpha = alpha;
    c.fillStyle = f;
    c.fillRect(x - z, y - z, z * 2, z * 2);
  }
  function fit() {
    cancelAnimationFrame(frame);
    zoom = 1;
    pitch = yaw = roll = panX = panY = 0;
    center = goal = [0, 0, 0];
    lastAnchor = null;
    clearHover();
    resize();
  }
  function resize() {
    const w = root.clientWidth,
      h = root.clientHeight,
      stage = h - Math.min(h * 0.19, w < 540 ? 146 : 122);
    if (!w || !h) return;
    if (W !== w || stageH !== stage) lastAnchor = null;
    const change = W !== w || H !== h;
    W = w;
    H = h;
    stageH = stage;
    portrait = W < 540;
    top = $('header').offsetHeight;
    Y = (stage + top) / 2;
    S = Math.max(
      0.08,
      portrait
        ? Math.min((W - 20) / 491, (stage - top - 54) / 962)
        : Math.min((W - 24) / 990, (stage - top - 32) / 495),
    );
    dpr = Math.min(2, window.devicePixelRatio || 1);
    if (change) {
      clearHover();
      canvas.width = W * dpr;
      canvas.height = H * dpr;
      background();
    }
    placeControls();
    draw();
  }
  function draw() {
    if (!W) return;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    const px = panX * W,
      py = panY * stageH;
    const ca = Math.cos(yaw),
      sa = Math.sin(yaw),
      cp = Math.cos(pitch),
      sp = Math.sin(pitch),
      cr = Math.cos(roll),
      sr = Math.sin(roll);
    // Apply the same camera rotation to stars, edges, hit targets and label positions.
    const right = [ca * cr - sa * sp * sr, -cp * sr, sa * cr + ca * sp * sr],
      down = [ca * sr + sa * sp * cr, cp * cr, sa * sr - ca * sp * cr],
      forward = [-sa * cp, sp, ca * cp];
    if (portrait) {
      for (const axis of [right, down, forward]) [axis[0], axis[1]] = [axis[1], -axis[0]];
    }
    const basis = [...right, ...down, ...forward];
    const [ux, uy, uz, vx, vy, vz, wx, wy, wz] = basis;
    function project(X, Z, D) {
      const x = X - center[0],
        y = Z - center[1],
        z = D - center[2],
        depth = wx * x + wy * y + wz * z,
        scale = 1600 / (1600 - depth);
      return {
        u: W / 2 + px + (ux * x + uy * y + uz * z) * S * zoom * scale,
        v: Y + py + (vx * x + vy * y + vz * z) * S * zoom * scale,
        zp: depth,
        scale,
      };
    }
    drawSky(px, py, basis);
    c.save();
    const shown = nodes;
    for (const n of shown) {
      Object.assign(n, project(n.x, n.y, n.z));
      const ratio = zoom * n.scale;
      n.screenR = Math.max(0.31, n.r * clamp(S ** 0.84, 0.49, 1.2) * ratio ** (ratio <= 1 ? 0.96 : 0.57));
      const out = sel?.out.has(n.id),
        inc = sel?.incoming.has(n.id);
      n.kind = n === sel ? 'focus' : out ? 'out' : inc ? 'inc' : 'other';
      n.col = n.kind === 'other' ? groups[n.group][7] : color[n.kind];
      n.layer = n === sel ? 2 : n.kind === 'other' ? 0 : 1;
    }
    centroids = [];
    {
      groups.forEach(([name, x, y, z, rx, ry, rot, col, unused], i) => {
        const q = project(x, y, z),
          r = rx * S * zoom * q.scale;
        c.save();
        c.translate(q.u, q.v);
        const a = project(x + rx * Math.cos(rot), y + rx * Math.sin(rot), z),
          b = project(x - ry * Math.sin(rot), y + ry * Math.cos(rot), z + ry * 0.48);
        c.transform((a.u - q.u) / r, (a.v - q.v) / r, (b.u - q.u) / r, (b.v - q.v) / r, 0, 0);
        glow(c, 0, 0, r * 1.34, groups[i][7], 0.105);
        glow(c, 0, 0, r * 0.82, groups[i][7], 0.06);
        c.restore();
        centroids.push({ ...q, name, r, rx, ry, i });
      });
    }
    c.globalCompositeOperation = 'source-over';
    for (const [a, b] of edges) {
      const active = a === sel || b === sel,
        near = hover && (a === hover || b === hover),
        p = a === sel ? b : a,
        dx = b.u - a.u,
        dy = b.v - a.v;

      const between = a.group !== b.group;
      c.strokeStyle = active ? color[p.kind] : near ? '#d4e6ff' : between ? '#ffffff' : groups[a.group][7];
      c.globalAlpha = active
        ? 0.75
        : near
          ? 0.56
          : between
            ? clamp(0.057 * Math.sqrt(zoom), 0.024, 0.095)
            : clamp(0.06 * zoom, 0.014, 0.15);
      c.lineWidth = active ? 1.2 : near ? 1 : between ? 0.62 : 0.72;
      c.beginPath();
      c.moveTo(a.u, a.v);
      c.quadraticCurveTo((a.u + b.u) / 2 - dy * 0.08, (a.v + b.v) / 2 + dx * 0.08, b.u, b.v);
      c.stroke();
      if (active) {
        c.globalAlpha = 0.07;
        c.lineWidth = 4;
        c.stroke();
      }
    }
    c.globalAlpha = 1;
    const sorted = shown
      .filter(
        (n) =>
          n.u > -4 * n.screenR && n.u < W + 4 * n.screenR && n.v > -4 * n.screenR && n.v < H + 4 * n.screenR,
      )
      .sort((a, b) => Number(a === sel) - Number(b === sel) || a.zp - b.zp);
    // Composite the halos behind the opaque surfaces so crowded cores retain their colors.
    for (const n of sorted) {
      const fade = sel && !n.layer ? 0.36 : 1;
      glow(c, n.u, n.v, 3.8 * n.screenR, n.col, (0.09 + 0.35 * n.power * n.power) * design.glow * fade);
    }
    for (const n of sorted) starlight(n);
    c.globalAlpha = 1;
    for (const n of new Set([sel, hover])) {
      if (!n) continue;
      const { u: x, v: y, screenR: r } = n,
        focus = n === sel,
        ring = focus ? color.focus : '#cee7fc';
      c.lineWidth = focus ? 1.5 : 1;
      c.strokeStyle = ring;
      c.beginPath();
      c.arc(x, y, r + 5, 0, tau);
      c.stroke();
      if (focus) {
        c.strokeStyle = ring + '99';
        c.beginPath();
        c.arc(x, y, r + 9, pi * 1.14, pi * 1.66);
        c.stroke();
        c.beginPath();
        c.arc(x, y, r + 9, 0.14 * pi, 0.66 * pi);
        c.stroke();
      }
    }
    markers = [];
    idLabels = [];
    const used = [],
      labelBottom = H - detail.offsetHeight - 4;
    for (const key of ['header', '.orbit-tools']) {
      const el = $(key);
      if (el.offsetWidth)
        used.push([
          el.offsetLeft - 6,
          el.offsetTop - 6,
          el.offsetLeft + el.offsetWidth + 6,
          el.offsetTop + el.offsetHeight + 6,
        ]);
    }
    const selected = sel ? [sel] : [];
    for (const n of selected) {
      const pad = n.screenR + 9;
      used.push([n.u - pad, n.v - pad, n.u + pad, n.v + pad]);
    }
    function label(x, y, text, col, size, bg, weight = 500) {
      c.font = weight + ' ' + size + 'px system-ui,sans-serif';
      const fw = c.measureText(text).width + 12,
        h = size + 9;
      const l = x - fw / 2,
        r = x + fw / 2,
        t = y - h / 2,
        b = y + h / 2;
      if (
        l < 2 ||
        r > W - 2 ||
        t < 3 ||
        b > labelBottom ||
        used.some(([a, b1, c, d]) => l < c && r > a && t < d && b > b1)
      )
        return false;
      used.push([l - 2, t - 2, r + 2, b + 2]);
      c.fillStyle = bg;
      c.beginPath();
      c.roundRect(l, t, fw, h, 5);
      c.fill();
      c.textAlign = 'center';
      c.textBaseline = 'middle';
      c.fillStyle = col;
      c.fillText(text, x, y);
      return true;
    }
    if (sel && sel.u >= 0 && sel.u <= W && sel.v >= 0 && sel.v <= labelBottom) {
      const { u, v } = sel,
        d = sel.screenR + 24,
        t = sel.label;
      const choices = [
        [u, v + d],
        [u, v - d],
        [u + d + 21, v],
        [u - d - 21, v],
        [u + d + 15, v - d],
        [u - d - 15, v + d],
        [u + d + 15, v + d],
        [u - d - 15, v - d],
      ];
      const cost = ([x, y]) =>
        sel.adj.reduce((s, p) => s + Number(Math.abs(x - p.u) < 30 && Math.abs(y - p.v) < 17), 0);
      for (const [x, y] of choices.sort((a, b) => cost(a) - cost(b))) {
        if (label(x, y, t, color.focus, 13, '#040d1eee', 650)) {
          idLabels.push({ x, y, n: sel, half: c.measureText(t).width / 2 + 6 });
          break;
        }
      }
    }
    const bounds = groups.map(() => ({ left: W, right: 0, high: labelBottom, low: 0, count: 0 }));
    for (const n of shown) {
      if (n.u < 0 || n.u > W || n.v < 0 || n.v > labelBottom) continue;
      const b = bounds[n.group];
      b.left = Math.min(b.left, n.u);
      b.right = Math.max(b.right, n.u);
      b.high = Math.min(b.high, n.v);
      b.low = Math.max(b.low, n.v);
      b.count++;
    }
    centroids.sort(
      (a, b) =>
        Number(b.i === sel?.group) - Number(a.i === sel?.group) || bounds[b.i].count - bounds[a.i].count,
    );
    for (const q of centroids) {
      const b = bounds[q.i];
      if (!b.count) continue;
      const g = groups[q.i],
        size = portrait || zoom < 0.7 ? 11 : 12;
      const t = (portrait && zoom < 1.35) || zoom < 0.7 ? g[0] : g[0] + '  ·  ' + g[8];
      c.font = '550 ' + size + 'px system-ui,sans-serif';
      const half = c.measureText(t).width / 2 + 6,
        mid = (b.left + b.right) / 2;
      const x = clamp(q.u, b.left, b.right),
        off = (portrait ? g[4] : g[5]) * S * zoom * q.scale + 12;
      const locs = [
        [x, q.v - off],
        [mid, b.high - 21],
        [mid, b.low + 21],
        [x, q.v + off],
        [mid, 22],
        [mid, labelBottom - 20],
        [mid, 60],
        [mid, (b.high + b.low) / 2],
      ];
      for (const [cx, y] of locs) {
        const lx = clamp(cx, half + 5, W - half - 5);
        if (y < b.high - 52 || y > b.low + 52) continue;
        if (label(lx, y, t, g[7], size, '#071325ee', 550)) {
          markers.push({ x: lx, y, g: q.i, half });
          break;
        }
      }
    }
    c.restore();
  }
  function fly(toZoom = zoom) {
    clearHover();
    const fromZoom = zoom;
    cancelAnimationFrame(frame);
    const from = center.slice(),
      start = performance.now(),
      sx = panX,
      sy = panY;
    function animation(t) {
      const f = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : clamp((t - start) / 530, 0, 1),
        k = f * f * (3 - 2 * f);
      center = goal.map((v, i) => from[i] + (v - from[i]) * k);
      zoom = fromZoom + (toZoom - fromZoom) * k;
      panX = sx * (1 - k);
      panY = sy * (1 - k);
      draw();
      if (f < 1) frame = requestAnimationFrame(animation);
    }
    frame = requestAnimationFrame(animation);
  }

  function choose(n, focus = true) {
    sel = n ?? null;
    goal = center.slice();
    clearHover();
    cancelAnimationFrame(frame);
    onSelect(sel?.id ?? null);
    if (sel && focus) {
      goal = [sel.x, sel.y, sel.z];
      lastAnchor = null;
      fly(Math.max(zoom, 2.7));
    } else draw();
  }
  function replace(next) {
    if (next.nodes === nodes) return;
    ({ nodes, groups, edges, byId } = next);
    sel = byId.get(sel?.id) ?? null;
    clearHover();
    draw();
  }
  const events = new AbortController();
  let idle;
  function showControls() {
    root.classList.add('awake');
    clearTimeout(idle);
    idle = setTimeout(() => root.classList.remove('awake'), 1500);
  }
  for (const ev of ['pointermove', 'pointerdown', 'wheel'])
    root.addEventListener(ev, showControls, { passive: true, signal: events.signal });
  root.addEventListener(
    'pointerleave',
    (e) => {
      if (e.pointerType === 'mouse') root.classList.remove('awake');
    },
    { signal: events.signal },
  );
  let lastAnchor = null;
  function scaleAndTwist(factor, angle, [x, y]) {
    const next = clamp(zoom * factor, 0.25, 10),
      ratio = next / zoom,
      cos = ratio * Math.cos(angle),
      sin = ratio * Math.sin(angle),
      dx = W / 2 + panX * W - x,
      dy = Y + panY * stageH - y;
    // Keep the world point under the pinch center fixed while scaling and twisting.
    panX = (x - W / 2 + dx * cos - dy * sin) / W;
    panY = (y - Y + dx * sin + dy * cos) / stageH;
    zoom = next;
    roll += angle;
  }
  function magnify(f, anchor = lastAnchor) {
    cancelAnimationFrame(frame);
    goal = center.slice();
    scaleAndTwist(f, 0, anchor || [W / 2, Y]);
    clearHover();
    draw();
  }
  const pointers = new Map();
  let moved = false,
    origin,
    gesture,
    gestureFrame,
    panning = false;
  function rotate(dx, dy) {
    const cos = Math.cos(roll), sin = Math.sin(roll);
    yaw += (dx * cos + dy * sin) * 0.006;
    pitch = clamp(pitch - (dy * cos - dx * sin) * 0.006, -1.55, 1.55);
  }
  function pair() {
    const [a, b] = pointers.values(),
      dx = b[0] - a[0],
      dy = b[1] - a[1];
    return {
      anchor: [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2],
      span: Math.hypot(dx, dy),
      angle: Math.atan2(dy, dx),
    };
  }
  function beginPair() {
    gesture = pair();
    lastAnchor = gesture.anchor;
  }
  // Sample both fingers together once per frame. Each motion can start independently.
  function updatePair() {
    gestureFrame = null;
    const now = pair(),
      dx = now.anchor[0] - gesture.anchor[0],
      dy = now.anchor[1] - gesture.anchor[1];
    gesture.dragging ||= Math.hypot(dx, dy) >= 4;
    if (gesture.dragging) {
      rotate(dx, dy);
      gesture.anchor = now.anchor;
    }
    // Nearly coincident fingers have an unstable angle and distance ratio.
    if (Math.min(now.span, gesture.span) < 16) {
      gesture.span = now.span;
      gesture.angle = now.angle;
      gesture.pinching = gesture.twisting = false;
    } else {
      const delta = now.angle - gesture.angle,
        twist = Math.atan2(Math.sin(delta), Math.cos(delta));
      gesture.pinching ||= Math.abs(now.span - gesture.span) >= 4;
      gesture.twisting ||= Math.abs(twist) >= 0.06;
      if (gesture.pinching || gesture.twisting) {
        scaleAndTwist(gesture.pinching ? now.span / gesture.span : 1, gesture.twisting ? twist : 0, now.anchor);
        if (gesture.pinching) gesture.span = now.span;
        if (gesture.twisting) gesture.angle = now.angle;
      }
    }
    lastAnchor = now.anchor;
    if (gesture.dragging || gesture.pinching || gesture.twisting) draw();
  }
  function finishPointer(e, canceled = false) {
    if (!pointers.has(e.pointerId)) return false;
    if (gestureFrame != null) {
      cancelAnimationFrame(gestureFrame);
      if (!canceled) updatePair();
      gestureFrame = null;
    }
    pointers.delete(e.pointerId);
    gesture = null;
    if (pointers.size === 2) beginPair();
    panning = pointers.size === 1;
    canvas.classList.toggle('pan', panning);
    return pointers.size === 0;
  }
  function pan(dx, dy) {
    cancelAnimationFrame(frame);
    goal = center.slice();
    panX += dx / W;
    panY += dy / stageH;
    draw();
  }
  function point(e) {
    let r = canvas.getBoundingClientRect();
    return [e.clientX - r.left, e.clientY - r.top];
  }
  function hit([x, y]) {
    let best = null,
      d = Infinity;
    for (const n of nodes) {
      const dist = Math.hypot(n.u - x, n.v - y);
      if (dist > Math.max(7, n.screenR + 2)) continue;
      const gap = Math.max(0, dist - n.screenR);
      if (gap < d || (gap === d && n.zp > best.zp)) {
        d = gap;
        best = n;
      }
    }
    return best;
  }
  canvas.oncontextmenu = (e) => {
    e.preventDefault();
  };
  canvas.onpointerdown = (e) => {
    goal = center.slice();
    if (e.button !== 0 && e.button !== 2) return;
    cancelAnimationFrame(frame);
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    origin = point(e);
    pointers.set(e.pointerId, origin);
    moved = pointers.size > 1;
    panning = !moved && !e.ctrlKey && (e.button === 0 || e.shiftKey);
    canvas.classList.toggle('pan', panning);
    clearHover();
    if (pointers.size === 2) beginPair();
    if (pointers.size > 2) {
      cancelAnimationFrame(gestureFrame);
      gestureFrame = gesture = null;
    }
  };
  canvas.onpointermove = (e) => {
    let p = point(e),
      old = pointers.get(e.pointerId);
    if (pointers.size < 2 && p[1] < H - detail.offsetHeight - 54) lastAnchor = p;
    if (old) {
      pointers.set(e.pointerId, p);
      if (pointers.size > 1) {
        if (gesture && gestureFrame == null) gestureFrame = requestAnimationFrame(updatePair);
        return;
      }
      const ref = moved ? old : origin,
        dx = p[0] - ref[0],
        dy = p[1] - ref[1];
      if (!moved && Math.hypot(dx, dy) < 4) return;
      moved = true;
      if (panning) {
        pan(dx, dy);
        return;
      }
      rotate(dx, dy);
      draw();
      return;
    }

    const n = hit(p);
    if (n === hover) return;
    hover = n;
    onHover(n);
    draw();
  };
  canvas.onpointerleave = () => {
    clearHover();
    draw();
  };
  canvas.onpointerup = (e) => {
    if (!finishPointer(e)) return;
    const [x, y] = point(e),
      primary = e.button === 0;
    if (!moved && primary) {
      lastAnchor = [x, y];
      const clicked = markers.find((m) => Math.abs(m.x - x) < m.half && Math.abs(m.y - y) < 11);
      if (clicked) {
        const g = groups[clicked.g];
        goal = g.slice(1, 4);
        lastAnchor = null;
        clearHover();
        fly(Math.min(4, 357 / g[4]));
        return;
      }
      const tag = idLabels.find((m) => Math.abs(m.x - x) < m.half && Math.abs(m.y - y) < 10);

      const node = tag?.n ?? hit([x, y]);
      if (
        node &&
        lastClick?.id === node.id &&
        e.timeStamp - lastClick.time < 450 &&
        Math.hypot(x - lastClick.x, y - lastClick.y) < 6
      ) {
        if (node.readable || node.reportUrl.startsWith('https://'))
          window.open(node.reportUrl, '_blank', 'noopener,noreferrer');
        lastClick = null;
        return;
      }
      lastClick = node ? { id: node.id, time: e.timeStamp, x, y } : null;
      choose(node, false);
      return;
    }
    lastClick = null;
    draw();
  };
  canvas.onpointercancel = canvas.onlostpointercapture = (e) => {
    if (!pointers.has(e.pointerId)) return;
    finishPointer(e, true);
    moved = true;
    lastClick = null;
  };
  let lastClick;
  canvas.onwheel = (e) => {
    e.preventDefault();
    lastAnchor = point(e);
    magnify(Math.exp(clamp(-e.deltaY * (e.deltaMode === 1 ? 0.036 : 0.0014), -0.24, 0.24)), lastAnchor);
  };

  const observer = new ResizeObserver(() => {
    placeControls();
    resize();
  });
  observer.observe(root);
  observer.observe(detail);
  observer.observe($('header'));
  resize();
  return {
    choose,
    replace,
    magnify,
    fit,
    destroy() {
      observer.disconnect();
      events.abort();
      cancelAnimationFrame(frame);
      cancelAnimationFrame(gestureFrame);
      clearTimeout(idle);
      canvas.onwheel =
        canvas.oncontextmenu =
        canvas.onpointerdown =
        canvas.onpointerup =
        canvas.onpointermove =
        canvas.onpointerleave =
        canvas.onlostpointercapture =
        canvas.onpointercancel =
          null;
    },
  };
}
