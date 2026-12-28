/**
 * Turns a model or a scan into floors to move across: levels, doors without their leaves, lifts, and what is in the way
 * between the floor and the top of the load.
 */
import type { Spatial, SpatialElement, SpatialModel, SpatialScan, Vec3 } from '../spatial/types.ts';
import {
  cellFor,
  distanceTo,
  EdgeList,
  Field,
  NO_FLOOR,
  SCANNED,
  STEP,
  type Frame,
} from './field.ts';
import { between, corners, rectangle, type Rect } from './plan.ts';

export interface Level {
  name: string;
  /** Height of the finished floor. */
  z: number;
  /** Index into the model's storeys, or -1. */
  storey: number;
  /** The ground outside is at this level, so a route may end here. */
  ground: boolean;
}

export interface Door {
  element: number;
  level: number;
  /** The opening in plan; the long side runs along the wall. */
  rect: Rect;
  /** Overall height in metres. */
  height: number;
}

/** A lift, or an opening in the floors that equipment can be lowered through. */
export interface Shaft {
  name: string;
  kind: 'lift' | 'hatch';
  /** The space inside the car, or the opening. */
  rect: Rect;
  /** Clear height inside the car; Infinity for an opening. */
  height: number;
  /** Indices into `levels`. */
  levels: number[];
  /** Whether the size was read from the file or has to be checked by the visitor. */
  assumed: boolean;
}

export interface Building {
  source: Spatial;
  levels: Level[];
  doors: Door[];
  shafts: Shaft[];
  /** What each element counts as. */
  roles: Uint8Array;
  /** Triangles that are left out: door leaves and handles. */
  skip: Uint8Array;
  /** Frames that stand in for a door whose leaf can't be told from its frame. */
  jambs: { element: number; points: number[]; low: number; high: number }[];
  /** Levels drawn without floor slabs, where the floor is taken to be in every room. */
  bare: ReadonlySet<number>;
  /** Plan area worth searching. */
  extent: Frame;
  warnings: string[];
}

export const ROLE = { solid: 0, ignored: 1, door: 2, furniture: 3, lift: 4 } as const;

const IGNORED =
  /^Ifc(Space|OpeningElement|OpeningStandardCase|Annotation|Grid|Virtual|Site$|GeographicElement|SpatialZone|Alignment|Referent|StructuralAnalysis)/i;
const FURNITURE = /^Ifc(Furnish|Furniture|SystemFurniture)/i;
const LIFT = /\b(lift|elevator|aufzug|fahrstuhl|ascenseur|ascensor|ascensore|hiss|heis|hissi)\b/i;
const NOT_LIFT = /lobby|vorraum|machine|motor|hall|pit\b/i;

const role = (e: SpatialElement): number => {
  if (e.terrain || IGNORED.test(e.ifcClass)) return ROLE.ignored;
  if (/^IfcDoor/i.test(e.ifcClass)) return ROLE.door;
  if (FURNITURE.test(e.ifcClass)) return ROLE.furniture;
  if (
    /^IfcTransportElement|^IfcElevator/i.test(e.ifcClass) &&
    !/ESCALATOR|MOVINGWALKWAY/i.test(e.predefinedType)
  )
    return ROLE.lift;
  return ROLE.solid;
};

const triangle = (m: SpatialModel, t: number): number[] => {
  const out: number[] = [];
  for (let c = 0; c < 3; c++) {
    const v = m.indices[t * 3 + c] * 3;
    out.push(m.positions[v], m.positions[v + 1], m.positions[v + 2]);
  }
  return out;
};

/** Upward area in plan, and the height of the middle; 0 when the triangle doesn't face up. */
const upward = (p: readonly number[]) => {
  const ux = p[3] - p[0];
  const uy = p[4] - p[1];
  const uz = p[5] - p[2];
  const vx = p[6] - p[0];
  const vy = p[7] - p[1];
  const vz = p[8] - p[2];
  const nz = ux * vy - uy * vx;
  const l = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, nz);
  // Winding can't be trusted in every file, so both faces of a flat triangle count; the higher one wins later.
  return l > 0 && Math.abs(nz) / l > 0.97 ? Math.abs(nz) / 2 : 0;
};

/** Plan area of the part of a triangle that lies in a frame. */
function areaWithin(p: readonly number[], f: Frame): number {
  let q = [
    [p[0], p[1]],
    [p[3], p[4]],
    [p[6], p[7]],
  ];
  for (const [axis, side, at] of [
    [0, 1, f.x0],
    [0, -1, f.x1],
    [1, 1, f.y0],
    [1, -1, f.y1],
  ]) {
    const inside = (v: number[]) => (v[axis] - at) * side;
    q = q.flatMap((v, i) => {
      const w = q[(i + 1) % q.length];
      const [a, b] = [inside(v), inside(w)];
      const kept = a >= 0 ? [v] : [];
      if (a >= 0 !== b >= 0) {
        const u = a / (a - b);
        kept.push([v[0] + (w[0] - v[0]) * u, v[1] + (w[1] - v[1]) * u]);
      }
      return kept;
    });
  }
  let sum = 0;
  q.forEach(([x, y], i) => {
    const [nx, ny] = q[(i + 1) % q.length];
    sum += x * ny - nx * y;
  });
  return Math.abs(sum) / 2;
}

export function prepare(source: Spatial): Building {
  return source.kind === 'model' ? fromModel(source) : fromScan(source);
}

/* ---- Models ---- */

function fromModel(m: SpatialModel): Building {
  const warnings: string[] = [];
  const roles = Uint8Array.from(m.elements, role);
  const skip = new Uint8Array(m.triElement.length);

  // Flat areas by height, in 10 mm steps, without furniture and equipment on top of floors.
  const flat = new Map<number, number>();
  // The area to search is what the walls, doors and windows cover, so that a car park round the building doesn't slow
  // the search down. Without walls it is everything.
  const walls = m.elements.some((e) => /^IfcWall/i.test(e.ifcClass) && e.triangleCount);
  const extent = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
  const FLOORS = /Slab|Covering|Roof|Mesh|Proxy|Footing|Plate/i;
  m.elements.forEach((e, i) => {
    if (roles[i] === ROLE.ignored) return;
    const counts = !walls || /^Ifc(Wall|CurtainWall|Door|Window)/i.test(e.ifcClass);
    for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
      const p = triangle(m, t);
      for (let c = 0; c < 9 && counts; c += 3) {
        extent.x0 = Math.min(extent.x0, p[c]);
        extent.x1 = Math.max(extent.x1, p[c]);
        extent.y0 = Math.min(extent.y0, p[c + 1]);
        extent.y1 = Math.max(extent.y1, p[c + 1]);
      }
    }
  });
  if (extent.x0 > extent.x1) Object.assign(extent, { x0: 0, y0: 0, x1: 1, y1: 1 });
  // Paving round the building is often larger than its floors, so only what lies between the walls counts.
  m.elements.forEach((e, i) => {
    if (roles[i] === ROLE.ignored || !FLOORS.test(e.ifcClass)) return;
    for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
      const p = triangle(m, t);
      const area = upward(p) && areaWithin(p, extent);
      if (area) {
        const k = Math.round(((p[2] + p[5] + p[8]) / 3) * 100);
        flat.set(k, (flat.get(k) ?? 0) + area);
      }
    }
  });

  const levels = levelsOf(m, flat, roles);
  if (!m.storeys.length)
    warnings.push('The file has no storeys, so the floors were found from its flat surfaces.');

  if (m.schema && !m.elements.some((e) => /^Ifc(Wall|Column|CurtainWall)/i.test(e.ifcClass)))
    warnings.push(
      'The file has no walls or columns, so nothing much can stand in the way. Use the architectural model, or one that combines all disciplines.',
    );

  const bare = withoutSlabs(m, levels, flat);
  if (bare.size)
    warnings.push(
      'The file has rooms but hardly any floor slabs, as when they are in the structural model. Every room is taken to have a floor.',
    );

  const b: Building = {
    source: m,
    levels,
    bare,
    doors: [],
    shafts: [],
    roles,
    skip,
    jambs: [],
    extent,
    warnings,
  };
  openDoors(b, m);
  b.shafts = findLifts(b, m);
  findGround(b, m);
  return b;
}

/** Square metres of rooms on a storey. */
function roomArea(m: SpatialModel, storey: number): number {
  let sum = 0;
  for (const r of m.spaces)
    if (r.storey === storey)
      for (let k = 0; k < r.footprint.length; k += 6) {
        const [ax, ay, bx, by, cx, cy] = r.footprint.subarray(k, k + 6);
        sum += Math.abs((bx - ax) * (cy - ay) - (cx - ax) * (by - ay)) / 2;
      }
  return sum;
}

/** Levels with rooms whose slabs cover less than a quarter of them. */
function withoutSlabs(m: SpatialModel, levels: readonly Level[], flat: Map<number, number>) {
  const out = new Set<number>();
  levels.forEach((l, i) => {
    const rooms = roomArea(m, l.storey);
    let slabs = 0;
    for (const [k, a] of flat) if (k > (l.z - 0.3) * 100 && k < (l.z + 0.3) * 100) slabs += a;
    if (rooms > 0 && slabs < rooms / 4) out.add(i);
  });
  return out;
}

function levelsOf(m: SpatialModel, flat: Map<number, number>, roles: Uint8Array): Level[] {
  const peak = (low: number, high: number) => {
    let most = 0;
    const bins: [number, number][] = [];
    for (const [k, a] of flat)
      if (k >= low * 100 && k <= high * 100) {
        bins.push([k, a]);
        most = Math.max(most, a);
      }
    // The highest large surface is the finished floor; the slab under it is as large.
    let top = -Infinity;
    for (const [k, a] of bins) if (a >= most * 0.3 && a >= 1) top = Math.max(top, k / 100);
    return { z: top, area: most };
  };
  if (m.storeys.length) {
    const used = new Set<number>();
    m.elements.forEach((e, i) => {
      if (roles[i] === ROLE.door) used.add(e.storey);
    });
    m.spaces.forEach((s) => used.add(s.storey));
    const all = m.storeys
      .map((s, i) => {
        // Rooms stand on the finished floor, so they say where to look. Without them it is somewhere near the storey.
        const feet = m.spaces
          .filter((r) => r.storey === i)
          .map((r) => r.zMin)
          .sort((p, q) => p - q);
        const foot = feet[feet.length >> 1] ?? NaN;
        const near = Math.abs(foot - s.z) < 0.5 ? peak(foot - 0.05, foot + 0.2) : null;
        // Something small and flat, such as a plinth, is not the floor.
        const p = !near
          ? peak(s.z - 0.3, s.z + 0.25)
          : near.area >= roomArea(m, i) / 4
            ? near
            : { z: foot, area: 0 };
        return {
          name: s.name || `Level ${i + 1}`,
          z: Number.isFinite(p.z) ? p.z : s.z,
          storey: i,
          ground: false,
          area: p.area,
          used: used.has(i),
        };
      })
      .sort((p, q) => p.z - q.z);
    const kept = all.some((l) => l.used)
      ? all.filter((l) => l.used)
      : all.filter((l) => l.area >= 4);
    const list = (kept.length ? kept : all).filter(
      (l, i, a) => !i || l.z - a[i - 1].z > 0.4 || l.used,
    );
    return list.map(({ name, z, storey, ground }) => ({ name, z, storey, ground }));
  }
  // No storeys: take large flat surfaces with standing height above them.
  const bins = [...flat].map(([k, a]) => ({ z: k / 100, a })).sort((p, q) => q.a - p.a);
  const most = bins[0]?.a ?? 0;
  const picked: number[] = [];
  for (const { z, a } of bins) {
    if (a < Math.max(2, most * 0.25)) break;
    const near = picked.findIndex((q) => Math.abs(q - z) < 2);
    if (near < 0) picked.push(z);
    else if (z > picked[near] && z - picked[near] < 0.6) picked[near] = z;
  }
  picked.sort((p, q) => p - q);
  // The topmost surface is the roof when anything stands under it.
  if (picked.length > 1 && m.bounds.max[2] - picked[picked.length - 1] < 1.5) picked.pop();
  if (!picked.length) picked.push(m.bounds.min[2]);
  return picked.map((z, i) => ({ name: `Level ${i + 1}`, z, storey: -1, ground: false }));
}

/** Takes the leaf out of every door and keeps the frame. */
function openDoors(b: Building, m: SpatialModel) {
  let merged = 0;
  m.elements.forEach((e, i) => {
    if (b.roles[i] !== ROLE.door || !e.triangleCount) return;
    const first = e.firstTriangle;
    const parts = components(m, first, e.triangleCount);
    const points: number[] = [];
    let zMin = Infinity;
    let zMax = -Infinity;
    for (let t = first; t < first + e.triangleCount; t++) {
      const p = triangle(m, t);
      for (let c = 0; c < 9; c += 3) {
        points.push(p[c], p[c + 1]);
        zMin = Math.min(zMin, p[c + 2]);
        zMax = Math.max(zMax, p[c + 2]);
      }
    }
    const box = rectangle(points);
    // A leaf drawn open makes the outline square, so take the direction of the wall from the longest edge of a slice
    // near the head, where only the frame is.
    const head: number[] = [];
    for (let t = first; t < first + e.triangleCount; t++)
      for (let q = between(triangle(m, t), zMax - 0.03, zMax + 1), c = 0; c < q.length; c += 3)
        head.push(q[c], q[c + 1]);
    const top = head.length >= 6 ? rectangle(head) : box;
    const rect = top.a > box.a * 0.5 && top.b <= box.b + 0.01 ? top : box;
    const c = Math.cos(rect.r);
    const s = Math.sin(rect.r);
    const along = (x: number, y: number) => c * (x - rect.x) + s * (y - rect.y);
    const across = (x: number, y: number) => c * (y - rect.y) - s * (x - rect.x);
    const height = zMax - zMin;
    const mid = zMin + Math.min(1, height * 0.5);
    const fixed = fixedParts(m, parts, { along, across, low: zMin, high: zMax, half: rect.a });
    let leaves = 0;
    for (const part of parts) {
      if (fixed.has(part)) continue;
      let u0 = Infinity;
      let u1 = -Infinity;
      let low = Infinity;
      let high = -Infinity;
      let out = 0;
      let middle = false;
      for (const t of part) {
        const p = triangle(m, t);
        for (let k = 0; k < 9; k += 3) {
          const u = along(p[k], p[k + 1]);
          u0 = Math.min(u0, u);
          u1 = Math.max(u1, u);
          low = Math.min(low, p[k + 2]);
          high = Math.max(high, p[k + 2]);
          out = Math.max(out, Math.abs(across(p[k], p[k + 1])));
        }
        const cutAt = between(p, mid - 0.02, mid + 0.02);
        for (let k = 0; k < cutAt.length; k += 3) {
          const j = (k + 3) % cutAt.length;
          const f = along(cutAt[k], cutAt[k + 1]);
          const g = along(cutAt[j], cutAt[j + 1]);
          if (Math.min(f, g) < rect.a * 0.6 && Math.max(f, g) > -rect.a * 0.6) middle = true;
        }
      }
      const handle = high - low < 0.6 && low > zMin + 0.4 && high < zMax - 0.3;
      const swung = out > rect.b + 0.3;
      if (middle || handle || swung) {
        leaves++;
        for (const t of part) b.skip[t] = 1;
      }
    }
    if (leaves === 1 && parts.length === 1) {
      merged++;
      // One solid: assume a 50 mm frame at each side and overhead.
      const f = Math.min(0.05, rect.a / 4);
      const at = (u: number, half: number) =>
        corners({
          x: rect.x + c * u,
          y: rect.y + s * u,
          r: rect.r,
          a: half,
          b: Math.max(0.02, Math.min(rect.b, 0.1)),
        });
      b.jambs.push(
        { element: i, points: at(rect.a - f / 2, f / 2), low: zMin, high: zMax },
        { element: i, points: at(f / 2 - rect.a, f / 2), low: zMin, high: zMax },
        { element: i, points: at(0, rect.a), low: zMax - f, high: zMax },
      );
    }
    const level = levelAt(b.levels, zMin + 0.1);
    if (level >= 0) b.doors.push({ element: i, level, rect, height });
  });
  if (merged)
    b.warnings.push(
      `${merged === 1 ? 'One door is' : `${merged} doors are`} drawn as one solid, so a 50 mm frame was assumed at each side and overhead.`,
    );
}

/** A door seen along its wall: distances along and across from its middle, its lowest and highest point, half its width. */
interface Seen {
  along(x: number, y: number): number;
  across(x: number, y: number): number;
  low: number;
  high: number;
  half: number;
}

/**
 * The parts of a door that stay when it opens: posts between its frame's sides, and the panels beside the leaf. A panel
 * counts as fixed only behind a post, when it is much thinner than the leaf or has no handle while the other one does.
 * Without a post, two panels are the leaves of a double door.
 */
function fixedParts(m: SpatialModel, parts: readonly number[][], d: Seen): Set<number[]> {
  const tall = d.high - d.low;
  // Low down, where no handle or panic bar makes a leaf look deeper than it is.
  const cut = d.low + Math.min(0.5, tall / 4);
  const seen = parts.map((part) => {
    let low = Infinity;
    let high = -Infinity;
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    const runs: [number, number][] = [];
    for (const t of part) {
      const p = triangle(m, t);
      low = Math.min(low, p[2], p[5], p[8]);
      high = Math.max(high, p[2], p[5], p[8]);
      const q = between(p, cut - 0.02, cut + 0.02);
      const us: number[] = [];
      for (let k = 0; k < q.length; k += 3) {
        us.push(d.along(q[k], q[k + 1]));
        const v = d.across(q[k], q[k + 1]);
        v0 = Math.min(v0, v);
        v1 = Math.max(v1, v);
      }
      if (us.length) runs.push([Math.min(...us), Math.max(...us)]);
    }
    // Where the part is at this height, joined: one run for a post or a leaf, two or more for a frame.
    const joined: [number, number][] = [];
    for (const [f, g] of runs.sort((p, q) => p[0] - q[0])) {
      const end = joined[joined.length - 1];
      if (end && f < end[1] + 0.005) end[1] = Math.max(end[1], g);
      else joined.push([f, g]);
    }
    if (joined.length) [u0, u1] = [joined[0][0], joined[joined.length - 1][1]];
    const [c0, c1] = part.reduce(
      ([f, g], t) => {
        const p = triangle(m, t);
        const us = [0, 3, 6].map((k) => d.along(p[k], p[k + 1]));
        return [Math.min(f, ...us), Math.max(g, ...us)];
      },
      [Infinity, -Infinity],
    );
    return {
      part,
      runs: joined,
      u0,
      u1,
      middle: (c0 + c1) / 2,
      depth: Math.max(0, v1 - v0),
      full: low < d.low + 0.1 && high > d.high - Math.max(0.15, tall * 0.1),
      handle: high - low < 0.6 && low > d.low + 0.4 && high < d.high - 0.3,
    };
  });
  const out = new Set<number[]>();
  const slim = ([f, g]: [number, number]) => g - f < 0.2;
  const post = ([f, g]: [number, number]) => f > -d.half + 0.15 && g < d.half - 0.15;
  const posts: [number, number][] = [];
  const panels = seen.filter((p) => p.runs.length && p.u1 - p.u0 >= 0.2 && !p.runs.every(slim));
  const leaf = Math.max(0, ...panels.map((p) => p.depth));
  const sides = seen.filter(
    (p) => p.full && p.runs.some(slim) && (p.u0 < -d.half + 0.1 || p.u1 > d.half - 0.1),
  );
  const found: ((typeof seen)[number] & { between: [number, number][] })[] = [];
  const frame = Math.max(0, ...sides.map((p) => p.depth));
  for (const p of seen) {
    if (!p.full || !p.runs.length || !p.runs.every(slim)) continue;
    // A frame drawn in one piece, with its posts. Leaves can't be two slim strips at both ends.
    const whole = p.u0 < -d.half + 0.1 && p.u1 > d.half - 0.1;
    // A bar along the bottom, all the way across, belongs to leaves such as those of a gate.
    if (whole && barred(m, p.part, d)) continue;
    // A stile of a leaf is as deep as the leaf; a post is as deep as the frame.
    if (!whole && !(p.depth > leaf * 1.3 && p.depth > frame * 0.8)) continue;
    const between = p.runs.filter(post);
    if (between.length) found.push({ ...p, between });
  }
  for (const p of found) {
    // Two strips side by side, equally deep, are where two leaves with frames of their own meet.
    const beside = found.filter(
      (q) =>
        q !== p &&
        q.between.some(([f, g]) => p.between.some(([h, i]) => f < i + 0.03 && g > h - 0.03)),
    );
    if (beside.length === 1 && beside[0].depth > p.depth * 0.75) continue;
    posts.push(...p.between);
    out.add(p.part);
  }
  if (!posts.length || !panels.length) return out;
  const bay = (u: number) => posts.filter(([f, g]) => (f + g) / 2 < u).length;
  const handled = new Set(seen.filter((p) => p.handle).map((p) => bay(p.middle)));
  const bays = new Map<number, number>();
  for (const p of panels) {
    const k = bay((p.u0 + p.u1) / 2);
    bays.set(k, Math.max(bays.get(k) ?? 0, p.depth));
  }
  for (const p of panels) {
    const k = bay((p.u0 + p.u1) / 2);
    if (out.has(p.part) || p.u1 - p.u0 > d.half * 1.9) continue;
    if (handled.size ? !handled.has(k) : bays.get(k)! < leaf * 0.7) out.add(p.part);
  }
  return out;
}

/** Whether a part of a door runs along its bottom from side to side. */
function barred(m: SpatialModel, part: readonly number[], d: Seen): boolean {
  const n = 40;
  const on = new Uint8Array(n);
  const cell = (u: number) => ((u + d.half) / (2 * d.half)) * n;
  for (const t of part) {
    const q = between(triangle(m, t), d.low, d.low + 0.03);
    let u0 = Infinity;
    let u1 = -Infinity;
    for (let k = 0; k < q.length; k += 3) {
      const u = cell(d.along(q[k], q[k + 1]));
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
    }
    if (u0 <= u1) on.fill(1, Math.max(0, Math.round(u0)), Math.min(n, Math.round(u1)));
  }
  return on.reduce((sum, v) => sum + v, 0) > n * 0.85;
}

/** The level whose floor is at or just under a height. */
export function levelAt(levels: readonly Level[], z: number): number {
  let at = -1;
  levels.forEach((l, i) => {
    if (l.z <= z + 0.25 && (at < 0 || l.z > levels[at].z)) at = i;
  });
  return at;
}

/** Groups an element's triangles into the solids they belong to. */
function components(m: SpatialModel, first: number, count: number): number[][] {
  const ids = new Map<string, number>();
  const parent: number[] = [];
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const corner = new Int32Array(count * 3);
  for (let t = 0; t < count; t++)
    for (let c = 0; c < 3; c++) {
      const v = m.indices[(first + t) * 3 + c] * 3;
      const key = `${Math.round(m.positions[v] * 5000)},${Math.round(m.positions[v + 1] * 5000)},${Math.round(m.positions[v + 2] * 5000)}`;
      let id = ids.get(key);
      if (id === undefined) {
        ids.set(key, (id = parent.length));
        parent.push(id);
      }
      corner[t * 3 + c] = id;
    }
  for (let t = 0; t < count; t++) {
    const p = find(corner[t * 3]);
    parent[find(corner[t * 3 + 1])] = p;
    parent[find(corner[t * 3 + 2])] = p;
  }
  const groups = new Map<number, number[]>();
  for (let t = 0; t < count; t++) {
    const k = find(corner[t * 3]);
    const g = groups.get(k);
    if (g) g.push(first + t);
    else groups.set(k, [first + t]);
  }
  return [...groups.values()];
}

/** Outline of an element in plan. */
export function footprint(
  m: SpatialModel,
  element: number,
): { rect: Rect; low: number; high: number } {
  const e = m.elements[element];
  const points: number[] = [];
  let low = Infinity;
  let high = -Infinity;
  for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
    const p = triangle(m, t);
    for (let c = 0; c < 9; c += 3) {
      points.push(p[c], p[c + 1]);
      low = Math.min(low, p[c + 2]);
      high = Math.max(high, p[c + 2]);
    }
  }
  return { rect: rectangle(points), low, high };
}

function findLifts(b: Building, m: SpatialModel): Shaft[] {
  const found: {
    rect: Rect;
    name: string;
    height: number;
    low: number;
    high: number;
    car: boolean;
  }[] = [];
  m.elements.forEach((e, i) => {
    if (b.roles[i] !== ROLE.lift || !e.triangleCount) return;
    const { rect, low, high } = footprint(m, i);
    if (rect.b < 0.4) return;
    found.push({
      rect,
      low,
      high,
      name: e.name || 'Lift',
      height: high - low,
      car: high - low < 3.5,
    });
  });
  m.spaces.forEach((s) => {
    const name = `${s.longName} ${s.name}`;
    if (!LIFT.test(name) || NOT_LIFT.test(name)) return;
    const rect = rectangle(s.footprint);
    if (rect.b < 0.4 || rect.a > 4) return;
    found.push({
      rect,
      low: s.zMin,
      high: s.zMax,
      name: s.longName || s.name || 'Lift',
      height: 2.2,
      car: false,
    });
  });
  const groups: (typeof found)[] = [];
  for (const f of found) {
    const g = groups.find((q) =>
      q.some(
        (o) => Math.hypot(o.rect.x - f.rect.x, o.rect.y - f.rect.y) < Math.max(o.rect.b, f.rect.b),
      ),
    );
    if (g) g.push(f);
    else groups.push([f]);
  }
  return groups.flatMap((g): Shaft[] => {
    const car = g.find((f) => f.car);
    const from = car ?? g[0];
    // Without a car in the model, a car is taken to be a little smaller than its shaft.
    const less = car ? 0.03 : 0.15;
    const rect = { ...from.rect, a: from.rect.a - less, b: from.rect.b - less };
    if (rect.b < 0.3) return [];
    const reach = Math.max(from.rect.a, from.rect.b) + 0.8;
    const levels = b.levels.flatMap((l, i) => {
      const door = b.doors.some(
        (d) => d.level === i && Math.hypot(d.rect.x - from.rect.x, d.rect.y - from.rect.y) < reach,
      );
      const spans = g.some((f) => !f.car && f.low < l.z + 1 && f.high > l.z + 1);
      return door || spans ? [i] : [];
    });
    if (levels.length < 2) return [];
    return [
      {
        name: from.name,
        kind: 'lift',
        rect,
        height: Math.min(from.height, car ? from.height - 0.1 : 2.2),
        levels,
        assumed: !car,
      },
    ];
  });
}

/** Finds the levels where doors lead outside to the ground. The visitor can change it. */
function findGround(b: Building, m: SpatialModel) {
  // The gate of a yard leads outside too, so a level with rooms comes before one without.
  const rooms = new Set(m.spaces.map((r) => r.storey));
  const lived = b.levels.some((l) => rooms.has(l.storey));
  const out = b.levels.map((l, i) => {
    const doors = b.doors.filter((d) => d.level === i);
    if (!doors.length || (lived && !rooms.has(l.storey))) return [];
    const open = exterior(b, i);
    return doors.flatMap((d) =>
      [1, -1].flatMap((k) => {
        const x = d.rect.x - Math.sin(d.rect.r) * k;
        const y = d.rect.y + Math.cos(d.rect.r) * k;
        return open.has(x, y) ? [{ x, y, z: l.z }] : [];
      }),
    );
  });
  const ground = m.elements.filter((e) => e.terrain && e.triangleCount);
  if (ground.length)
    b.levels.forEach((l, i) => {
      l.ground = out[i].some((p) =>
        ground.some((e) => {
          const z = heightAt(m, e, p.x, p.y);
          return z !== null && Math.abs(z - p.z) < 0.5;
        }),
      );
    });
  if (b.levels.some((l) => l.ground)) return;
  const first = out.findIndex((d) => d.length);
  b.levels[Math.max(0, first)].ground = true;
}

/** Height of an element's top surface at a point in plan. */
function heightAt(m: SpatialModel, e: SpatialElement, x: number, y: number): number | null {
  let top: number | null = null;
  for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
    const p = triangle(m, t);
    const d = (p[4] - p[7]) * (p[0] - p[6]) + (p[6] - p[3]) * (p[1] - p[7]);
    if (Math.abs(d) < 1e-9) continue;
    const u = ((p[4] - p[7]) * (x - p[6]) + (p[6] - p[3]) * (y - p[7])) / d;
    const v = ((p[7] - p[1]) * (x - p[6]) + (p[0] - p[6]) * (y - p[7])) / d;
    if (u < -1e-6 || v < -1e-6 || u + v > 1 + 1e-6) continue;
    const z = u * p[2] + v * p[5] + (1 - u - v) * p[8];
    if (top === null || z > top) top = z;
  }
  return top;
}

/* ---- Scans ---- */

/** Points closer than this to the bulk of a scan are never taken for strays, in metres. */
const STRAY = 10;

/** Without the few points far away from all others, such as reflections, which would make the area to search huge. */
function withoutStrays(s: SpatialScan): { scan: SpatialScan; left: number } {
  const p = s.positions;
  const n = p.length / 3;
  const min = [...s.bounds.min] as Vec3;
  const max = [...s.bounds.max] as Vec3;
  let far = false;
  const skip = Math.max(1, Math.floor(n / 200000));
  for (let k = 0; k < 3; k++) {
    const some = new Float32Array(Math.ceil(n / skip));
    for (let i = 0; i < some.length; i++) some[i] = p[i * skip * 3 + k];
    some.sort();
    const low = some[Math.floor(some.length * 0.001)] - STRAY;
    const high = some[Math.ceil(some.length * 0.999) - 1] + STRAY;
    if (min[k] >= low && max[k] <= high) continue;
    far = true;
    min[k] = Math.max(min[k], low);
    max[k] = Math.min(max[k], high);
  }
  if (!far) return { scan: s, left: 0 };
  const keep: number[] = [];
  const bounds = {
    min: [Infinity, Infinity, Infinity] as Vec3,
    max: [-Infinity, -Infinity, -Infinity] as Vec3,
  };
  for (let i = 0; i < n; i++) {
    const at = [p[i * 3], p[i * 3 + 1], p[i * 3 + 2]];
    if (!at.every((v, k) => v >= min[k] && v <= max[k])) continue;
    keep.push(i);
    at.forEach((v, k) => {
      bounds.min[k] = Math.min(bounds.min[k], v);
      bounds.max[k] = Math.max(bounds.max[k], v);
    });
  }
  const positions = new Float32Array(keep.length * 3);
  keep.forEach((i, j) => positions.set(p.subarray(i * 3, i * 3 + 3), j * 3));
  return {
    scan: { ...s, positions, bounds, colors: null, classes: null },
    left: n - keep.length,
  };
}

function fromScan(whole: SpatialScan): Building {
  const { scan: s, left } = withoutStrays(whole);
  const n = s.positions.length / 3;
  const p = s.positions;
  const cell = 0.1;
  const { min, max } = s.bounds;
  const cols = Math.ceil((max[0] - min[0]) / cell) + 1;
  const rows = Math.ceil((max[1] - min[1]) / cell) + 1;
  const bins = Math.ceil((max[2] - min[2]) / 0.02) + 1;
  const count = new Float64Array(bins);
  const last = new Int32Array(cols * rows).fill(-1);
  // Cells covered per 20 mm of height, counted once per run of points in a cell.
  for (let i = 0; i < n; i++) {
    const z = Math.floor((p[i * 3 + 2] - min[2]) / 0.02);
    const c =
      Math.floor((p[i * 3] - min[0]) / cell) + cols * Math.floor((p[i * 3 + 1] - min[1]) / cell);
    if (last[c] !== z) {
      count[z]++;
      last[c] = z;
    }
  }
  const sum = (z: number) => (count[z - 1] ?? 0) / 2 + count[z] + (count[z + 1] ?? 0) / 2;
  const order = Array.from({ length: bins }, (_, z) => z).sort((u, v) => sum(v) - sum(u));
  const most = sum(order[0]);
  const picked: number[] = [];
  for (const z of order) {
    if (sum(z) < most * 0.2) break;
    const h = min[2] + (z + 0.5) * 0.02;
    if (picked.some((q) => Math.abs(q - h) < 0.6)) continue;
    picked.push(h);
  }
  // A floor has mostly empty air above it; a ceiling has mostly empty air below it.
  const floors = picked.filter((h) => {
    const at = new Uint8Array(cols * rows);
    const over = new Uint8Array(cols * rows);
    for (let i = 0; i < n; i++) {
      const z = p[i * 3 + 2] - h;
      if (z < -0.05 || z > 1.6) continue;
      const c =
        Math.floor((p[i * 3] - min[0]) / cell) + cols * Math.floor((p[i * 3 + 1] - min[1]) / cell);
      if (z < 0.05) at[c] = 1;
      else if (z > 0.3) over[c] = 1;
    }
    let all = 0;
    let free = 0;
    for (let c = 0; c < at.length; c++)
      if (at[c]) {
        all++;
        if (!over[c]) free++;
      }
    // Above a ceiling there is often nothing at all, so a floor also needs walls around it.
    let walls = 0;
    for (let c = 0; c < over.length; c++) walls += over[c];
    return free > all * 0.4 && walls > all * 0.01 && max[2] - h > 1.2;
  });
  floors.sort((u, v) => u - v);
  const list = floors.filter((h, i) => !i || h - floors[i - 1] > 1.8);
  if (!list.length) list.push(min[2]);
  // The bins only find the floor; the mean of its points places it.
  list.forEach((h, k) => {
    let total = 0;
    let near = 0;
    for (let i = 2; i < p.length; i += 3)
      if (Math.abs(p[i] - h) < 0.03) {
        total += p[i];
        near++;
      }
    if (near) list[k] = total / near;
  });
  return {
    source: s,
    levels: list.map((z, i) => ({ name: `Level ${i + 1}`, z, storey: -1, ground: false })),
    bare: new Set(),
    doors: [],
    shafts: [],
    roles: new Uint8Array(0),
    skip: new Uint8Array(0),
    jambs: [],
    extent: { x0: min[0], y0: min[1], x1: max[0], y1: max[1] },
    warnings: [
      'A scan shows only what the scanner saw. Places without a scanned floor count as closed.',
      ...(left
        ? [
            `${left.toLocaleString('en-GB')} points lie more than ${STRAY} m outside the rest of the scan and were left out.`,
          ]
        : []),
    ],
  };
}

/* ---- What is in the way ---- */

/** A gap in an element: a strip of this width, across the direction `r`. */
export interface Cut {
  element: number;
  x: number;
  y: number;
  r: number;
  width: number;
}

export interface Load {
  /** Height of the top of the load above the floor, clearance included. */
  top: number;
  /** Differences in floor height that the load can roll over. */
  step: number;
  /** Furniture is moved out of the way first, unless this is true. */
  furniture: boolean;
  /** Elements taken out: the equipment itself, and anything opened up. */
  removed: ReadonlySet<number>;
  /** Openings cut into elements that otherwise stay. */
  cuts?: readonly Cut[];
  /** Space around the building that the search may use. */
  around: number;
  /** Pass over steps and drops in the floor, to find out whether they are all that stands in the way. */
  flat?: boolean;
}

/** The floor of a level as obstacles. `shafts` are the lifts and openings that can be stood on. */
export function fieldOf(
  b: Building,
  level: number,
  load: Load,
  shafts: readonly Shaft[] = b.shafts,
): Field {
  const { extent } = b;
  const frame = {
    x0: extent.x0 - load.around,
    y0: extent.y0 - load.around,
    x1: extent.x1 + load.around,
    y1: extent.y1 + load.around,
  };
  const edges =
    b.source.kind === 'model'
      ? modelEdges(b, b.source, level, load, frame)
      : scanEdges(b.source, b.levels[level].z, load);
  const { holes, drops, steps } = floorOf(b, level, frame, shafts, load.step);
  for (const hole of holes) edges.polygon(hole, NO_FLOOR, b.levels[level].z);
  if (!load.flat) for (const drop of drops) edges.polygon(drop, STEP, b.levels[level].z);
  if (!load.flat) for (const [x0, y0, x1, y1, z] of steps) edges.add(x0, y0, x1, y1, STEP, z);
  return new Field(edges, frame);
}

function modelEdges(b: Building, m: SpatialModel, level: number, load: Load, f: Frame): EdgeList {
  const edges = new EdgeList();
  const z = b.levels[level].z;
  const low = z + load.step;
  const high = z + load.top;
  const { positions: p, indices, elements } = m;
  for (let i = 0; i < elements.length; i++) {
    const part = b.roles[i];
    if (part === ROLE.ignored || part === ROLE.lift || load.removed.has(i)) continue;
    if (part === ROLE.furniture && !load.furniture) continue;
    const e = elements[i];
    const end = e.firstTriangle + e.triangleCount;
    for (let t = e.firstTriangle; t < end; t++) {
      if (b.skip[t]) continue;
      const u = indices[t * 3] * 3;
      const v = indices[t * 3 + 1] * 3;
      const w = indices[t * 3 + 2] * 3;
      const z0 = p[u + 2];
      const z1 = p[v + 2];
      const z2 = p[w + 2];
      const bottom = Math.min(z0, z1, z2);
      const top = Math.max(z0, z1, z2);
      if (top <= low || bottom >= high) continue;
      if (Math.max(p[u], p[v], p[w]) < f.x0 || Math.min(p[u], p[v], p[w]) > f.x1) continue;
      if (Math.max(p[u + 1], p[v + 1], p[w + 1]) < f.y0) continue;
      if (Math.min(p[u + 1], p[v + 1], p[w + 1]) > f.y1) continue;
      let shape = [p[u], p[u + 1], z0, p[v], p[v + 1], z1, p[w], p[w + 1], z2];
      if (bottom < low || top > high) shape = between(shape, low, high);
      if (shape.length < 6) continue;
      const cut = load.cuts?.find((c) => c.element === i);
      if (!cut) addShape(edges, shape, i);
      else
        for (const side of [1, -1] as const) {
          const rest = beside(shape, cut, side);
          if (rest.length >= 6) addShape(edges, rest, i);
        }
    }
  }
  for (const j of b.jambs)
    if (!load.removed.has(j.element) && j.high > low && j.low < high)
      edges.polygon(j.points, j.element, Math.max(low, j.low));
  return edges;
}

/** What is left of a flat shape on one side of a cut. */
function beside(q: readonly number[], cut: Cut, side: 1 | -1): number[] {
  const c = Math.cos(cut.r) * side;
  const s = Math.sin(cut.r) * side;
  const far = (i: number) => c * (q[i * 3] - cut.x) + s * (q[i * 3 + 1] - cut.y) - cut.width / 2;
  const out: number[] = [];
  const n = q.length / 3;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const d = far(i);
    const e = far(j);
    if (d >= 0) out.push(q[i * 3], q[i * 3 + 1], q[i * 3 + 2]);
    if (d >= 0 !== e >= 0) {
      const t = d / (d - e);
      for (let k = 0; k < 3; k++) out.push(q[i * 3 + k] + (q[j * 3 + k] - q[i * 3 + k]) * t);
    }
  }
  return out;
}

/** Adds a flat piece of surface: as an outline, or as one line when it is upright. */
function addShape(edges: EdgeList, q: readonly number[], owner: number) {
  const n = q.length / 3;
  let area = 0;
  let low = Infinity;
  let far = 0;
  let s = 0;
  let e = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area += (q[i * 3] - q[0]) * (q[j * 3 + 1] - q[1]) - (q[j * 3] - q[0]) * (q[i * 3 + 1] - q[1]);
    low = Math.min(low, q[i * 3 + 2]);
    for (let k = i + 1; k < n; k++) {
      const d = Math.hypot(q[i * 3] - q[k * 3], q[i * 3 + 1] - q[k * 3 + 1]);
      if (d > far) {
        far = d;
        s = i;
        e = k;
      }
    }
  }
  if (far < 1e-7) edges.add(q[0], q[1], q[0], q[1], owner, low);
  else if (Math.abs(area) < far * 1e-4)
    edges.add(q[s * 3], q[s * 3 + 1], q[e * 3], q[e * 3 + 1], owner, low);
  else {
    const flat: number[] = [];
    for (let i = 0; i < n; i++) flat.push(q[i * 3], q[i * 3 + 1]);
    edges.polygon(flat, owner, low);
  }
}

/** Scanned points between the floor and the top of the load, as small boxes around what was measured. */
function scanEdges(s: SpatialScan, z: number, load: Load): EdgeList {
  const edges = new EdgeList();
  const cell = 0.05;
  const cols = Math.ceil((s.bounds.max[0] - s.bounds.min[0]) / cell) + 1;
  const box = new Map<number, [number, number, number, number, number, number]>();
  const p = s.positions;
  for (let i = 0; i < p.length; i += 3) {
    const h = p[i + 2] - z;
    if (h < load.step || h > load.top) continue;
    const k =
      Math.floor((p[i] - s.bounds.min[0]) / cell) +
      cols * Math.floor((p[i + 1] - s.bounds.min[1]) / cell);
    const o = box.get(k);
    if (!o) box.set(k, [p[i], p[i + 1], p[i], p[i + 1], h, 1]);
    else {
      o[0] = Math.min(o[0], p[i]);
      o[1] = Math.min(o[1], p[i + 1]);
      o[2] = Math.max(o[2], p[i]);
      o[3] = Math.max(o[3], p[i + 1]);
      o[4] = Math.min(o[4], h);
      o[5]++;
    }
  }
  for (const o of box.values()) {
    // A single point in a cell is most often noise or somebody walking by.
    if (o[5] < 2) continue;
    edges.box(o[0], o[1], o[2], o[3], SCANNED, z + o[4]);
  }
  return edges;
}

const FLOOR_CELL = 0.1;
/** Gaps in the floor up to twice this wide are bridged: thresholds, joints, and the shadows in a scan. */
const BRIDGE = 0.35;
/** A floor this much lower is no longer part of a level. */
const LOWER = 0.2;
/** The deepest drop that is told from a hole. */
const STEEP = 1.5;
/** How far down the ground outside is looked for. */
const DEEP = 3;

/** What lies in the ground, so its top is no floor to roll over. */
const BURIED = /^Ifc(Footing|Pile|DeepFoundation|CaissonFoundation|Reinforc|Tendon|Earthworks)/i;
/** What hangs from a slab or stands in a wall. */
const NOT_FLOOR = /^Ifc(Window|Door|Beam|Flow|Pipe|Duct|Cable|Distribution|Light)/i;

/** The height of the floor in every cell, as far as the file says: NaN where it doesn't. */
function heights(
  b: Building,
  level: number,
  frame: Frame,
  cols: number,
  rows: number,
  step: number,
): Float32Array {
  const { source, levels } = b;
  const { z, storey } = levels[level];
  const s = cellFor(frame, FLOOR_CELL);
  const top = new Float32Array(cols * rows).fill(NaN);
  const put = (k: number, h: number) => {
    if (!(top[k] >= h)) top[k] = h;
  };
  if (source.kind === 'scan') {
    const p = source.positions;
    for (let i = 0; i < p.length; i += 3) {
      const h = p[i + 2] - z;
      if (h < -0.1 || h > 0.08) continue;
      // The level is the mean of a rough surface, so what lies this close to it is flat.
      put(
        Math.floor((p[i] - frame.x0) / s) + cols * Math.floor((p[i + 1] - frame.y0) / s),
        h < -Math.max(step, 0.03) ? h : 0,
      );
    }
    return top;
  }
  const cells: number[] = [];
  source.elements.forEach((e, i) => {
    const part = b.roles[i];
    if (part === ROLE.furniture || part === ROLE.lift || (part === ROLE.ignored && !e.terrain))
      return;
    if (BURIED.test(e.ifcClass)) return;
    const thin = NOT_FLOOR.test(e.ifcClass) || e.predefinedType === 'CEILING';
    for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
      const p = triangle(source, t);
      const low = Math.min(p[2], p[5], p[8]) - z;
      const high = Math.max(p[2], p[5], p[8]) - z;
      if (high < (thin ? -0.02 : -DEEP) || low > 0.3 || !upward(p)) continue;
      cells.length = 0;
      fill([p[0], p[1], p[3], p[4], p[6], p[7]], frame, s, cols, rows, (k) => cells.push(k));
      // The plane of the triangle, for sloping floors.
      const d = (p[4] - p[7]) * (p[0] - p[6]) + (p[6] - p[3]) * (p[1] - p[7]);
      for (const k of cells) {
        let h = high;
        if (high - low > 0.001) {
          const x = frame.x0 + ((k % cols) + 0.5) * s;
          const y = frame.y0 + (Math.floor(k / cols) + 0.5) * s;
          const u = ((p[4] - p[7]) * (x - p[6]) + (p[6] - p[3]) * (y - p[7])) / d;
          const v = ((p[7] - p[1]) * (x - p[6]) + (p[0] - p[6]) * (y - p[7])) / d;
          h = u * p[2] + v * p[5] + (1 - u - v) * p[8] - z;
        }
        // Something higher is an obstacle of its own. What it stands on is the floor.
        if (h <= 0.3) put(k, h > step ? 0 : h);
      }
    }
  });
  if (b.bare.has(level))
    for (const r of source.spaces)
      if (r.storey === storey)
        for (let i = 0; i < r.footprint.length; i += 6)
          fill([...r.footprint.subarray(i, i + 6)], frame, s, cols, rows, (k) => put(k, 0));
  return top;
}

/** Gives every cell marked in `open` the height of the nearest cell that has one, or 0 when there is none. */
function spread(top: Float32Array, open: (k: number) => boolean, cols: number, rows: number) {
  let front: number[] = [];
  for (let k = 0; k < top.length; k++) if (top[k] === top[k]) front.push(k);
  const wait = new Uint8Array(top.length);
  for (let k = 0; k < top.length; k++) if (top[k] !== top[k] && open(k)) wait[k] = 1;
  while (front.length) {
    const next: number[] = [];
    for (const k of front) {
      const x = k % cols;
      for (const n of [
        x ? k - 1 : -1,
        x < cols - 1 ? k + 1 : -1,
        k - cols,
        k < cols * (rows - 1) ? k + cols : -1,
      ])
        if (n >= 0 && wait[n]) {
          wait[n] = 0;
          top[n] = top[k];
          next.push(n);
        }
    }
    front = next;
  }
  for (let k = 0; k < top.length; k++) if (wait[k]) top[k] = 0;
}

/** The highest value within `r` of every cell, or with `sign` -1 the lowest. */
function most(top: Float32Array, cols: number, rows: number, s: number, r: number, sign: 1 | -1) {
  const n = Math.floor(r / s + 1e-9);
  const reach = Array.from({ length: 2 * n + 1 }, (_, i) =>
    Math.floor(Math.sqrt((r / s) ** 2 - (i - n) ** 2) + 1e-9),
  );
  const out = new Float32Array(top.length);
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      let best = -Infinity;
      for (let j = Math.max(-n, -y); j <= Math.min(n, rows - 1 - y); j++) {
        const w = reach[j + n];
        const to = Math.min(cols - 1, x + w) + (y + j) * cols;
        for (let k = Math.max(0, x - w) + (y + j) * cols; k <= to; k++)
          if (sign * top[k] > best) best = sign * top[k];
      }
      out[x + y * cols] = sign * best;
    }
  return out;
}

/**
 * Where a load can't roll, as rectangles: `holes` without any floor, and `drops` to a floor that lies too low to be part
 * of this level. And `steps` down of more than `step` between two parts of the floor, as lines x0, y0, x1, y1 with the
 * height of the lower side.
 */
function floorOf(
  b: Building,
  level: number,
  frame: Frame,
  shafts: readonly Shaft[],
  step: number,
): { holes: number[][]; drops: number[][]; steps: number[][] } {
  const { source, levels } = b;
  const s = cellFor(frame, FLOOR_CELL);
  const cols = Math.ceil((frame.x1 - frame.x0) / s);
  const rows = Math.ceil((frame.y1 - frame.y0) / s);
  const top = heights(b, level, frame, cols, rows, step);
  for (const f of shafts)
    if (f.levels.includes(level))
      fill(corners(grown(f.rect, 0.35)), frame, s, cols, rows, (k) => (top[k] = 0));
  // Where the file shows no floor, one is taken to be there on the lowest level and on the ground outside. It is as
  // high as the nearest part that is shown, so a drop outside a door counts.
  if (source.kind === 'model' && level === 0) spread(top, () => true, cols, rows);
  else if (levels[level].ground) {
    const out = exterior(b, level, frame);
    spread(
      top,
      (i) =>
        out.has(frame.x0 + ((i % cols) + 0.5) * s, frame.y0 + (Math.floor(i / cols) + 0.5) * s),
      cols,
      rows,
    );
  }
  const dropped = top.map((h) => (h < -LOWER && h > -STEEP ? 1 : 0));
  for (let k = 0; k < top.length; k++) if (!(top[k] >= -LOWER)) top[k] = -Infinity;
  // Bridge small gaps, then let the load stand up to 100 mm over an edge.
  const wide = most(top, cols, rows, s, BRIDGE, 1);
  const flat = most(wide, cols, rows, s, BRIDGE - 0.1, -1);
  const hole = new Uint8Array(cols * rows);
  for (let k = 0; k < hole.length; k++) {
    flat[k] = Math.max(flat[k], top[k]);
    if (flat[k] === -Infinity) hole[k] = 1;
  }
  const outlines = (on: (_: number, k: number) => number) =>
    rectangles(hole.map(on), cols, rows).map(([x, y, w, h]) => [
      frame.x0 + x * s,
      frame.y0 + y * s,
      frame.x0 + (x + w) * s,
      frame.y0 + y * s,
      frame.x0 + (x + w) * s,
      frame.y0 + (y + h) * s,
      frame.x0 + x * s,
      frame.y0 + (y + h) * s,
    ]);
  const holes = outlines((h, k) => (h && !dropped[k] ? 1 : 0));
  const drops = outlines((h, k) => (h && dropped[k] ? 1 : 0));
  const steps: number[][] = [];
  const drop = (k: number, n: number) => {
    if (hole[k] || hole[n]) return 0;
    return Math.abs(flat[k] - flat[n]) > step + 0.002 ? Math.min(flat[k], flat[n]) : 0;
  };
  // Lines run along x between rows and along y between columns, joined while the lower side stays level.
  const trace = (
    lines: number,
    along: number,
    pair: (l: number, a: number) => [number, number],
  ) => {
    const out: [number, number, number, number][] = [];
    for (let l = 1; l < lines; l++) {
      let from = -1;
      let at = 0;
      for (let a = 0; a <= along; a++) {
        const h = a < along ? drop(...pair(l, a)) : 0;
        if (from >= 0 && Math.abs(h - at) > 1e-4) {
          out.push([l, from, a, at]);
          from = -1;
        }
        if (h && from < 0) {
          from = a;
          at = h;
        }
      }
    }
    return out;
  };
  const { z } = levels[level];
  for (const [y, a, e, h] of trace(rows, cols, (l, x) => [x + (l - 1) * cols, x + l * cols]))
    steps.push([frame.x0 + a * s, frame.y0 + y * s, frame.x0 + e * s, frame.y0 + y * s, z + h]);
  for (const [x, a, e, h] of trace(cols, rows, (l, y) => [l - 1 + y * cols, l + y * cols]))
    steps.push([frame.x0 + x * s, frame.y0 + a * s, frame.x0 + x * s, frame.y0 + e * s, z + h]);
  return { holes, drops, steps };
}

const grown = (r: Rect, by: number): Rect => ({ ...r, a: r.a + by, b: r.b + by });

/** Covers marked cells with few rectangles: x, y, width, height. */
function rectangles(on: Uint8Array, cols: number, rows: number): number[][] {
  const left = on.slice();
  const out: number[][] = [];
  for (let y = 0; y < rows; y++)
    for (let x = 0; x < cols; x++) {
      if (!left[x + y * cols]) continue;
      let w = 1;
      while (x + w < cols && left[x + w + y * cols]) w++;
      let h = 1;
      grow: while (y + h < rows) {
        for (let i = 0; i < w; i++) if (!left[x + i + (y + h) * cols]) break grow;
        h++;
      }
      for (let j = 0; j < h; j++) left.fill(0, x + (y + j) * cols, x + w + (y + j) * cols);
      out.push([x, y, w, h]);
    }
  return out;
}

/** Calls `mark` for cells whose centre lies in a convex polygon. */
function fill(
  q: readonly number[],
  f: Frame,
  s: number,
  cols: number,
  rows: number,
  mark: (cell: number) => void,
) {
  const n = q.length / 2;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < n; i++) {
    y0 = Math.min(y0, q[i * 2 + 1]);
    y1 = Math.max(y1, q[i * 2 + 1]);
  }
  for (
    let r = Math.max(0, Math.ceil((y0 - f.y0) / s - 0.5));
    r <= Math.min(rows - 1, Math.floor((y1 - f.y0) / s - 0.5));
    r++
  ) {
    const y = f.y0 + (r + 0.5) * s;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ay = q[i * 2 + 1];
      const by = q[j * 2 + 1];
      if (ay > y === by > y) continue;
      const x = q[i * 2] + ((q[j * 2] - q[i * 2]) * (y - ay)) / (by - ay);
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    const c1 = Math.min(cols - 1, Math.floor((hi - f.x0) / s - 0.5));
    for (let c = Math.max(0, Math.ceil((lo - f.x0) / s - 0.5)); c <= c1; c++) mark(c + r * cols);
  }
}

export interface Area {
  has(x: number, y: number): boolean;
}

/** The open ground around a building, with its doors shut. */
function exterior(b: Building, level: number, within?: Frame): Area {
  const m = b.source as SpatialModel;
  const pad = 2;
  const f = within ?? {
    x0: b.extent.x0 - pad,
    y0: b.extent.y0 - pad,
    x1: b.extent.x1 + pad,
    y1: b.extent.y1 + pad,
  };
  const s = cellFor(f, FLOOR_CELL);
  const z = b.levels[level].z;
  const shut = new EdgeList();
  m.elements.forEach((e, i) => {
    if (b.roles[i] === ROLE.ignored || b.roles[i] === ROLE.furniture) return;
    for (let t = e.firstTriangle; t < e.firstTriangle + e.triangleCount; t++) {
      const q = between(triangle(m, t), z + 0.9, z + 1.3);
      if (q.length >= 6) addShape(shut, q, i);
    }
  });
  const field = new Field(shut, f, s);
  const inner = new Uint8Array(field.cols * field.rows);
  const storey = b.levels[level].storey;
  for (const r of m.spaces)
    if (r.storey === storey)
      for (let i = 0; i < r.footprint.length; i += 6)
        fill(
          r.footprint.subarray(i, i + 6) as unknown as number[],
          f,
          s,
          field.cols,
          field.rows,
          (k) => (inner[k] = 1),
        );
  const reached = flood(field, 0.6, (k) => !inner[k]);
  const near = distanceTo(reached, field.cols, field.rows, s);
  return {
    has: (x, y) => {
      const cx = Math.floor((x - f.x0) / s);
      const cy = Math.floor((y - f.y0) / s);
      if (cx < 0 || cy < 0 || cx >= field.cols || cy >= field.rows) return true;
      const k = cx + cy * field.cols;
      return near[k] <= 0.65 && !inner[k];
    },
  };
}

/** Cells that a disc of radius `r` can reach from the edge of the frame. */
export function flood(
  field: Field,
  r: number,
  may: (k: number) => boolean = () => true,
): Uint8Array {
  const { cols, rows, distance } = field;
  const out = new Uint8Array(cols * rows);
  const stack: number[] = [];
  const see = (k: number) => {
    if (out[k] || distance[k] < r || !may(k)) return;
    out[k] = 1;
    stack.push(k);
  };
  for (let x = 0; x < cols; x++) {
    see(x);
    see(x + (rows - 1) * cols);
  }
  for (let y = 0; y < rows; y++) {
    see(y * cols);
    see(cols - 1 + y * cols);
  }
  while (stack.length) {
    const k = stack.pop()!;
    const x = k % cols;
    if (x) see(k - 1);
    if (x < cols - 1) see(k + 1);
    if (k >= cols) see(k - cols);
    if (k < cols * (rows - 1)) see(k + cols);
  }
  return out;
}
