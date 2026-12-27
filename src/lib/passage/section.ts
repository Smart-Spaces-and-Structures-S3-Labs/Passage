/** The plan drawing of a level: what a cut at 1.2 m goes through, and the outline of what stands below it. */
import { ROLE, type Building } from './building.ts';
import { footprint } from './building.ts';
import { corners } from './plan.ts';

export interface Section {
  level: number;
  /** Cut through: closed outlines, xy pairs, one array per outline. */
  cut: { element: number; loops: Float32Array[] }[];
  /** Below the cut, such as a bed or a plinth: a rectangle in plan. */
  below: { element: number; points: number[]; furniture: boolean }[];
  /** For a scan: xy of the points between knee and head height, thinned. */
  points: Float32Array | null;
}

const CUT = 1.2;

export function section(b: Building, level: number): Section {
  const z = b.levels[level].z + CUT;
  const out: Section = { level, cut: [], below: [], points: null };
  const s = b.source;
  if (s.kind === 'scan') {
    const seen = new Set<number>();
    const list: number[] = [];
    const cell = 0.04;
    const cols = Math.ceil((s.bounds.max[0] - s.bounds.min[0]) / cell) + 1;
    for (let i = 0; i < s.positions.length; i += 3) {
      const h = s.positions[i + 2] - z;
      if (h < -0.6 || h > 0.5) continue;
      const k =
        Math.floor((s.positions[i] - s.bounds.min[0]) / cell) +
        cols * Math.floor((s.positions[i + 1] - s.bounds.min[1]) / cell);
      if (seen.has(k)) continue;
      seen.add(k);
      list.push(s.positions[i], s.positions[i + 1]);
    }
    out.points = Float32Array.from(list);
    return out;
  }
  const { positions: p, indices } = s;
  const floor = b.levels[level].z;
  s.elements.forEach((e, element) => {
    const role = b.roles[element];
    if (role === ROLE.ignored || !e.triangleCount) return;
    const lines: number[] = [];
    let low = Infinity;
    let high = -Infinity;
    for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
      const v = [0, 1, 2].map((c) => indices[t * 3 + c] * 3);
      const h = v.map((i) => p[i + 2] - z);
      low = Math.min(low, ...h);
      high = Math.max(high, ...h);
      if (b.skip[t]) continue;
      const hit: number[] = [];
      for (let c = 0; c < 3; c++) {
        const i = c;
        const j = (c + 1) % 3;
        if (h[i] >= 0 === h[j] >= 0) continue;
        // The same way round for both triangles on an edge, so that the ends meet exactly.
        const [f, g] = v[i] < v[j] ? [i, j] : [j, i];
        const k = h[f] / (h[f] - h[g]);
        hit.push(p[v[f]] + (p[v[g]] - p[v[f]]) * k, p[v[f] + 1] + (p[v[g] + 1] - p[v[f] + 1]) * k);
      }
      if (hit.length === 4) lines.push(...hit);
    }
    if (lines.length) out.cut.push({ element, loops: join(lines) });
    else if (high < 0 && high + CUT > 0.15 && low + CUT > -0.3 && low + z > floor - 0.3)
      out.below.push({
        element,
        points: corners(footprint(s, element).rect),
        furniture: role === ROLE.furniture,
      });
  });
  return out;
}

/** Strings loose lines together into outlines. */
function join(lines: readonly number[]): Float32Array[] {
  const key = (i: number) => `${Math.round(lines[i] * 2000)},${Math.round(lines[i + 1] * 2000)}`;
  const at = new Map<string, number[]>();
  const n = lines.length / 4;
  for (let i = 0; i < n; i++)
    for (const end of [0, 2]) {
      const k = key(i * 4 + end);
      const list = at.get(k);
      if (list) list.push(i * 2 + end / 2);
      else at.set(k, [i * 2 + end / 2]);
    }
  const used = new Uint8Array(n);
  const loops: Float32Array[] = [];
  for (let i = 0; i < n; i++) {
    if (used[i]) continue;
    used[i] = 1;
    const loop = [lines[i * 4], lines[i * 4 + 1], lines[i * 4 + 2], lines[i * 4 + 3]];
    let end = key(i * 4 + 2);
    for (;;) {
      const next = at.get(end)?.find((q) => !used[q >> 1]);
      if (next === undefined) break;
      const l = next >> 1;
      used[l] = 1;
      const far = l * 4 + (next & 1 ? 0 : 2);
      loop.push(lines[far], lines[far + 1]);
      end = key(far);
    }
    loops.push(Float32Array.from(loop));
  }
  return loops;
}
