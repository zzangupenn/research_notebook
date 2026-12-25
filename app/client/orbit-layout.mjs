// Role colors are reserved for the selected experiment and its direct references.
export const roleColors = { focus: '#ffe2aa', out: '#69dbff', inc: '#bc9cff' };
export const clusterColors = [
  '#779ff0',
  '#929dea',
  '#73c2b4',
  '#89aee4',
  '#87b3cf',
  '#c690ae',
  '#d49c8d',
  '#74b3ab',
  '#a9bcd6',
  '#8594dc',
];
const tau = 2 * Math.PI;
function random(seed) {
  return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
}

// Local modularity optimization followed by coarsening. Reciprocal links carry one vote.
function communities(adjacency) {
  let parts = adjacency.map((_, i) => [i]);
  const total = adjacency.reduce((sum, a) => sum + a.size, 0);
  if (!total) return parts;
  const rand = random(17);
  for (let level = 0; level < 8; level++) {
    const owner = new Int32Array(adjacency.length);
    parts.forEach((ids, i) => ids.forEach((id) => (owner[id] = i)));
    const neighbors = parts.map(() => new Map());
    const degree = parts.map((ids, i) => {
      let k = 0;
      for (const id of ids)
        for (const target of adjacency[id]) {
          const j = owner[target];
          k++;
          if (i !== j) neighbors[i].set(j, (neighbors[i].get(j) || 0) + 1);
        }
      return k;
    });
    const slots = parts.map((_, i) => i),
      order = slots.slice(),
      weights = degree.slice();
    for (let pass = 0; pass < 18; pass++) {
      let moved = false;
      for (let j = order.length - 1; j > 0; j--) {
        const i = Math.floor(rand() * (j + 1));
        [order[i], order[j]] = [order[j], order[i]];
      }
      for (const i of order) {
        const counts = new Map(),
          old = slots[i];
        for (const [j, k] of neighbors[i]) counts.set(slots[j], (counts.get(slots[j]) || 0) + k);
        weights[old] -= degree[i];
        const gain = (j) => (counts.get(j) || 0) - (0.7 * degree[i] * weights[j]) / total;
        let best = old;
        for (const j of counts.keys()) if (gain(j) > gain(best) + 1e-8) best = j;
        if (old !== best) moved = true;
        weights[best] += degree[i];
        slots[i] = best;
      }
      if (!moved) break;
    }
    const bins = parts.map(() => []);
    parts.forEach((ids, i) => {
      for (const id of ids) bins[slots[i]].push(id);
    });
    const next = bins.filter((b) => b.length);
    if (next.length === parts.length) break;
    parts = next;
  }
  return parts;
}

function clusterNames(bins, rows) {
  const stop = new Set(
    'with from without and for the using after into over under against only both all not are per new three two five first second same each seeds seed continued training updates attempts attempt run runs'.split(
      ' ',
    ),
  );
  const freq = new Map(),
    words = rows.map(({ title = '' }) => {
      const tokens = title.replace(/\b[\w]+_J\d+\b/gi, '').match(/[a-z][a-z0-9-]+/gi) || [],
        set = new Map();
      let last = '';
      for (const token of tokens) {
        if (token.length < 3 || stop.has(token.toLowerCase()) || /^j\d+$/i.test(token)) {
          last = '';
          continue;
        }
        set.set(token.toLowerCase(), token);
        if (last) set.set((last + ' ' + token).toLowerCase(), last + ' ' + token);
        last = token;
      }
      for (const word of set.keys()) freq.set(word, (freq.get(word) || 0) + 1);
      return set;
    });
  const used = new Set();
  return bins.map((ids, i) => {
    const count = new Map(),
      spell = new Map();
    for (const id of ids)
      for (const [word, text] of words[id]) {
        count.set(word, (count.get(word) || 0) + 1);
        if (!spell.has(word)) spell.set(word, text);
      }
    const score = (w) =>
      count.get(w) * Math.log(1.2 + rows.length / freq.get(w)) * (w.includes(' ') ? 1.42 : 1);
    const key = [...count.keys()]
      .filter((w) => w.length < 24 && !used.has(w))
      .sort((a, b) => score(b) - score(a))[0];
    if (!key) return 'Group ' + (i + 1);
    used.add(key);
    const label = spell.get(key);
    return label[0].toUpperCase() + label.slice(1);
  });
}
function partition(rows) {
  const lookup = new Map(rows.map((r, i) => [r.id, i])),
    adj = rows.map(() => new Set());
  rows.forEach((r, i) => {
    for (const id of r.links) {
      const j = lookup.get(id);
      if (j != null && j !== i) {
        adj[i].add(j);
        adj[j].add(i);
      }
    }
  });
  const parts = communities(adj).sort((a, b) => b.length - a.length);
  const bins = [],
    loose = [];
  for (const part of parts) {
    if (part.length >= Math.min(10, Math.max(3, rows.length * 0.014)) && bins.length < 10) bins.push(part);
    else loose.push(part);
  }
  if (loose.length && bins.length < 10) bins.push(loose.flat());
  else if (loose.length) {
    const label = new Map();
    bins.forEach((bin, i) => bin.forEach((n) => label.set(n, i)));
    for (const part of loose) {
      const counts = bins.map(() => 0);
      for (const id of part)
        for (const neighbor of adj[id]) if (label.has(neighbor)) counts[label.get(neighbor)]++;
      const best = counts.indexOf(Math.max(...counts));
      const bin = counts[best] ? bins[best] : bins.reduce((a, b) => (a.length <= b.length ? a : b));
      bin.push(...part);
    }
  }
  return { bins, adj };
}

export function constellations(input) {
  const rows = input
    .map((row, i) => ({ ...row, index: i }))
    .sort((a, b) => a.id.toString().localeCompare(b.id.toString()));
  const { bins, adj } = partition(rows),
    names = clusterNames(bins, rows),
    positions = [];
  const groups = bins.map((ids, i) => {
    const n = ids.length,
      inside = new Set(ids);
    let internal = 0;
    for (const id of ids) for (const neighbor of adj[id]) if (inside.has(neighbor)) internal++;
    const rand = random(146 + i),
      noise = () => rand() * 2 - 1;
    const shape =
      n <= 16
        ? 'open'
        : n >= 80 && internal / n >= 4.5
          ? 'spiral'
          : ['halo', 'association', 'elongated', 'knots'][(i + Math.floor(rand() * 4)) % 4];
    ids.sort((a, b) => adj[b].size - adj[a].size || a - b);
    // Alternate the front and back planes. Unproject x and y so the initial
    // silhouettes stay separated and orbiting reveals their relative depths.
    const count = bins.length,
      cols = Math.round(Math.sqrt(count * 1.65)),
      lines = Math.ceil(count / cols);
    const line = Math.floor((i * lines) / count);
    const first = Math.ceil((line * count) / lines),
      across = Math.ceil(((line + 1) * count) / lines) - first;
    const w = 900 / across,
      h = 436 / lines;
    let cx = count === 1 ? 0 : (i - first - (across - 1) / 2) * w + noise() * w * 0.035,
      cy = count === 1 ? 0 : (line - (lines - 1) / 2) * h + noise() * h * 0.04;
    let depth = count === 1 ? 0 : [-250, 130, -315, 290, 305, -90, 35, -45, 220, -290][i];
    const scale = Math.min(1, 0.54 + Math.sqrt(n / Math.max(30, bins[0].length)) * 0.52);
    let rx = Math.min(w * 0.433, h * 0.85) * scale,
      ry = Math.min(h * 0.36, rx * 0.63),
      tilt = noise() * 0.27;
    // Stagger the largest groups across all three rows in a full field.
    if (count === 10) {
      const slots = [
        [312, 88, -290, 125, 75, -0.25],
        [-325, -156, 125, 107, 57, 0.17],
        [90, 4, 35, 100, 55, 0.09],
        [-28, 155, 230, 118, 59, -0.08],
        [-364, 1, -255, 100, 67, -0.23],
        [108, -152, -75, 105, 52, -0.18],
        [-138, 9, 305, 85, 50, -0.46],
        [-292, 155, -50, 108, 57, -0.21],
        [-102, -160, -315, 79, 43, 0.06],
        [345, -145, 330, 65, 44, 0.25],
      ];
      [cx, cy, depth, rx, ry, tilt] = slots[i];
    }
    const arms = n < 90 ? (rand() < 0.6 ? 2 : 3) : n < 100 ? (rand() < 0.5 ? 3 : 4) : rand() < 0.21 ? 3 : 4;
    const coords = ids.map((_, k) => {
      if (n === 1) return [0, 0, 0];
      const t = (k + 0.6) / n;
      let a = k * 2.399963 + noise() * 0.38,
        r = Math.sqrt(t),
        x,
        y,
        z;
      if (shape === 'spiral') {
        r = 0.05 + t ** 0.78 * 0.98;
        a = (tau * (k % arms)) / arms + r * (4.75 - 0.42 * (arms - 2)) - 0.55 + i * 0.79 + 0.063 * noise();
        x = r * Math.cos(a);
        y = r * Math.sin(a);
        z = 8 * noise() + 6 * Math.sin(2 * a);
      } else if (shape === 'association') {
        do {
          x = noise();
          y = noise();
        } while (x * x + y * y > 1.03);
        z = noise() * 30;
      } else if (shape === 'elongated') {
        x = r * Math.cos(a);
        y = 0.55 * r * Math.sin(a) + 0.1 * noise();
        z = 15 * noise();
      } else if (shape === 'knots') {
        const b = k % 3;
        x = [-0.58, 0.04, 0.63][b] + 0.36 * r * Math.cos(a);
        y = [-0.32, 0.54, -0.31][b] + 0.45 * r * Math.sin(a);
        z = [-29, 26, 0][b] + noise() * 18;
      } else if (shape === 'halo') {
        r = (t < 0.43 ? 0.39 * (t / 0.43) ** 0.6 : 0.53 + (0.48 * (t - 0.43)) / 0.57) + 0.06 * noise();
        x = r * Math.cos(a);
        y = r * Math.sin(a);
        z = noise() * Math.sqrt(Math.max(0, 1 - r * r)) * 46;
      } else {
        x = t ** 0.6 * Math.cos(a) + 0.1 * noise();
        y = t ** 0.6 * Math.sin(a) + 0.1 * noise();
        z = noise() * 27;
      }
      return [x * rx, y * ry, z];
    });
    // Resolve projected collisions locally without flattening the spiral arms.
    const sep = Math.min(22, Math.sqrt((rx * ry) / n) * 1.28);
    for (let step = 0; step < 25; step++) {
      const grid = new Map();
      for (const p of coords) {
        const ix = Math.floor(p[0] / sep),
          iy = Math.floor(p[1] / sep);
        for (let x = ix - 1; x <= ix + 1; x++)
          for (let y = iy - 1; y <= iy + 1; y++) {
            const near = grid.get(x * 65536 + y);
            if (!near) continue;
            for (const q of near) {
              const dx = p[0] - q[0],
                dy = p[1] - q[1],
                d = Math.hypot(dx, dy);
              if (!d || d >= sep) continue;
              const k = (0.43 * (sep - d)) / d;
              p[0] += k * dx;
              p[1] += k * dy;
              q[0] -= k * dx;
              q[1] -= k * dy;
            }
          }
        const cell = ix * 65536 + iy;
        if (!grid.has(cell)) grid.set(cell, []);
        grid.get(cell).push(p);
      }
    }
    ids.forEach((id, k) => {
      const [x, y, z] = coords[k],
        d = depth + 1.32 * (y * 0.48 + z),
        s = 1 - d / 1600;
      positions[rows[id].index] = [
        (cx + x * Math.cos(tilt) - y * Math.sin(tilt)) * s,
        (cy + x * Math.sin(tilt) + y * Math.cos(tilt)) * s,
        d,
        i,
      ];
    });
    const s = 1 - depth / 1600;
    return [names[i], cx * s, cy * s, depth, rx * s, ry * s, tilt, clusterColors[i], n, shape];
  });
  return { groups, positions };
}
export function layoutOrbit(rows) {
  return constellations(rows).positions.map((p) => p.slice(0, 3));
}

export function makeGraph(rows, { positions, groups }) {
  const nodes = rows.map((row, i) => {
    const [x, y, z, group] = positions[i];
    return {
      ...row,
      x,
      y,
      z,
      group,
      cluster: groups[group][0],
      clusterColor: groups[group][7],
      label: row.journalId?.split('_').at(-1) || row.id.slice(0, 8),
      out: new Set(row.links),
      incoming: new Set(),
    };
  });
  const byId = new Map(nodes.map((n) => [n.id, n])),
    edges = [];
  for (const a of nodes)
    for (const id of a.out) {
      const b = byId.get(id);
      if (!b || a === b) {
        a.out.delete(id);
        continue;
      }
      if (!b.out.has(a.id)) b.incoming.add(a.id);
      if (!b.out.has(a.id) || a.id < b.id) edges.push([a, b]);
    }
  let maxDegree = 1;
  for (const n of nodes) {
    n.adj = [...n.out, ...n.incoming].map((id) => byId.get(id));
    maxDegree = Math.max(maxDegree, n.adj.length);
  }
  for (const n of nodes) {
    n.power = Math.log1p(n.adj.length) / Math.log1p(maxDegree);
    n.r = 1.08 + 4.16 * n.power;
    n.light = 0.64 + 0.36 * n.power;
  }
  return { nodes, edges, groups, byId, missing: nodes.filter((n) => !n.readable).length };
}
