/**
 * What stands in the way on one floor, in plan, and how much room a box has there.
 *
 * Obstacles are exact edges, cut from the model's triangles between the floor and the top of the load. The margin of a
 * pose is how much the box could grow on every side before it touches one: 0.03 means 30 mm to spare all round, and
 * -0.05 means that it is 50 mm too large on each side. A coarse distance grid answers the easy cases quickly; every
 * number that ends up in a result comes from the edges themselves.
 */

/** Owners below zero are not elements of the model. */
export const NO_FLOOR = -1;
export const SCANNED = -2;
export const STEP = -3;

/** Grows as edges are added, then becomes a Field. */
export class EdgeList {
  xy: number[] = [];
  owner: number[] = [];
  /** Lowest height of the piece of surface that made the edge. */
  low: number[] = [];
  /** Corners of flat surfaces: x y …, with the number of corners in `ring`. */
  rings: number[] = [];
  ring: number[] = [];

  add(ax: number, ay: number, bx: number, by: number, owner: number, low: number) {
    this.xy.push(ax, ay, bx, by);
    this.owner.push(owner);
    this.low.push(low);
  }

  /** A flat or sloping piece of surface: its outline, and its inside. */
  polygon(points: readonly number[], owner: number, low: number) {
    const n = points.length;
    for (let i = 0; i < n; i += 2)
      this.add(points[i], points[i + 1], points[(i + 2) % n], points[(i + 3) % n], owner, low);
    this.rings.push(...points);
    this.ring.push(n / 2);
  }

  /** A closed rectangle, for tests and for the visitor's own marks. */
  box(x0: number, y0: number, x1: number, y1: number, owner: number, low = 0) {
    this.polygon([x0, y0, x1, y0, x1, y1, x0, y1], owner, low);
  }
}

/** A grid with more cells than this takes more memory than a browser gives. */
const MOST = 20_000_000;
/** The coarsest grid that still tells a corridor from a wall. */
const COARSE = 0.25;

/** The cell size for an area: `best`, or larger when the area is so large that the grid would not fit in memory. */
export function cellFor(f: Frame, best: number): number {
  const size = Math.sqrt(((f.x1 - f.x0) * (f.y1 - f.y0)) / MOST);
  if (size > COARSE) throw new RangeError('too large');
  return Math.max(best, size);
}

const BUCKET = 0.4;

export interface Frame {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

export class Field {
  readonly count: number;
  readonly xy: Float64Array;
  readonly owner: Int32Array;
  readonly low: Float32Array;
  readonly frame: Frame;
  /** Distance grid: cell size, columns, rows, and metres to the nearest obstacle cell. */
  readonly cell: number;
  readonly cols: number;
  readonly rows: number;
  readonly distance: Float32Array;
  /** Largest error of `distance` at any point. */
  readonly slack: number;
  /** Edge that decided the last call to `margin`, or -1. */
  hit = -1;

  private readonly bCols: number;
  private readonly bRows: number;
  private readonly bStart: Int32Array;
  private readonly bItems: Int32Array;
  private readonly stamp: Int32Array;
  private tick = 0;

  constructor(list: EdgeList, frame: Frame, cell = cellFor(frame, 0.05)) {
    this.frame = frame;
    this.count = list.owner.length;
    this.xy = Float64Array.from(list.xy);
    this.owner = Int32Array.from(list.owner);
    this.low = Float32Array.from(list.low);
    this.stamp = new Int32Array(this.count);

    // Buckets, so that a pose only looks at the edges around it.
    this.bCols = Math.max(1, Math.ceil((frame.x1 - frame.x0) / BUCKET));
    this.bRows = Math.max(1, Math.ceil((frame.y1 - frame.y0) / BUCKET));
    const size = new Int32Array(this.bCols * this.bRows + 1);
    const visit = (put: (bucket: number, edge: number) => void) => {
      for (let e = 0; e < this.count; e++)
        this.cross(e, BUCKET, this.bCols, this.bRows, (b) => put(b, e));
    };
    visit((b) => size[b + 1]++);
    for (let i = 1; i < size.length; i++) size[i] += size[i - 1];
    this.bStart = size;
    this.bItems = new Int32Array(size[size.length - 1]);
    const next = size.slice();
    visit((b, e) => (this.bItems[next[b]++] = e));

    // Distance grid.
    this.cell = cell;
    this.cols = Math.max(1, Math.ceil((frame.x1 - frame.x0) / cell));
    this.rows = Math.max(1, Math.ceil((frame.y1 - frame.y0) / cell));
    this.slack = cell * Math.SQRT2;
    const solid = new Uint8Array(this.cols * this.rows);
    for (let e = 0; e < this.count; e++)
      this.cross(e, cell, this.cols, this.rows, (b) => (solid[b] = 1));
    let at = 0;
    for (const n of list.ring) {
      fillPolygon(list.rings, at, n, frame, cell, this.cols, this.rows, solid);
      at += n * 2;
    }
    this.distance = distanceTo(solid, this.cols, this.rows, cell);
  }

  /** Every grid cell that an edge touches. */
  private cross(e: number, s: number, cols: number, rows: number, put: (i: number) => void) {
    const { x0, y0 } = this.frame;
    const ax = (this.xy[e * 4] - x0) / s;
    const ay = (this.xy[e * 4 + 1] - y0) / s;
    const bx = (this.xy[e * 4 + 2] - x0) / s;
    const by = (this.xy[e * 4 + 3] - y0) / s;
    const cy0 = Math.max(0, Math.floor(Math.min(ay, by) - 1e-9));
    const cy1 = Math.min(rows - 1, Math.floor(Math.max(ay, by) + 1e-9));
    for (let cy = cy0; cy <= cy1; cy++) {
      // The part of the edge inside this row of cells.
      let lo = Math.min(ax, bx);
      let hi = Math.max(ax, bx);
      if (Math.abs(by - ay) > 1e-12) {
        const t0 = (cy - ay) / (by - ay);
        const t1 = (cy + 1 - ay) / (by - ay);
        const u0 = Math.max(0, Math.min(t0, t1));
        const u1 = Math.min(1, Math.max(t0, t1));
        const p = ax + (bx - ax) * u0;
        const q = ax + (bx - ax) * u1;
        lo = Math.min(p, q);
        hi = Math.max(p, q);
      }
      const cx0 = Math.max(0, Math.floor(lo - 1e-9));
      const cx1 = Math.min(cols - 1, Math.floor(hi + 1e-9));
      for (let cx = cx0; cx <= cx1; cx++) put(cx + cy * cols);
    }
  }

  /** Metres to the nearest obstacle, to within `slack`. Outside the frame counts as blocked. */
  near(x: number, y: number): number {
    const cx = Math.floor((x - this.frame.x0) / this.cell);
    const cy = Math.floor((y - this.frame.y0) / this.cell);
    if (cx < 0 || cy < 0 || cx >= this.cols || cy >= this.rows) return 0;
    return this.distance[cx + cy * this.cols];
  }

  /**
   * The margin of a box with half length `a`, half width `b`, centre x, y and direction (c, s), never more than `cap`.
   * `floor` is the lowest margin that matters: below it, any value under `floor` may come back.
   */
  margin(
    x: number,
    y: number,
    c: number,
    s: number,
    a: number,
    b: number,
    cap: number,
    floor = -Infinity,
  ): number {
    this.hit = -1;
    // The distance grid along the box's spine gives a bound from each side.
    const spine = a - b;
    const n = spine < 1e-6 ? 0 : Math.max(1, Math.ceil(spine / b));
    let least = Infinity;
    for (let i = -n; i <= n; i++) {
      const u = n ? (spine * i) / n : 0;
      const d = this.near(x + c * u, y + s * u);
      if (d < least) least = d;
    }
    if ((least - this.slack) / Math.SQRT2 - b >= cap) return cap;
    const most = least + this.slack - b;
    if (most < floor) return most;
    const m = this.exact(x, y, c, s, a, b, cap, floor);
    // The middle of the box may stand on something so wide, such as a low ceiling, that no edge of it is near.
    if (m > -b + this.slack && this.near(x, y) <= 0) return -b;
    return m;
  }

  /** The same margin from the edges alone. */
  exact(
    x: number,
    y: number,
    c: number,
    s: number,
    a: number,
    b: number,
    cap: number,
    floor = -Infinity,
  ): number {
    const { frame, bCols, bRows, bStart, bItems, stamp, xy } = this;
    const tick = ++this.tick;
    const ex = Math.abs(c) * (a + cap) + Math.abs(s) * (b + cap);
    const ey = Math.abs(s) * (a + cap) + Math.abs(c) * (b + cap);
    const cx0 = Math.max(0, Math.floor((x - ex - frame.x0) / BUCKET));
    const cx1 = Math.min(bCols - 1, Math.floor((x + ex - frame.x0) / BUCKET));
    const cy0 = Math.max(0, Math.floor((y - ey - frame.y0) / BUCKET));
    const cy1 = Math.min(bRows - 1, Math.floor((y + ey - frame.y0) / BUCKET));
    let best = cap;
    let hit = -1;
    const half = BUCKET / 2;
    const reach = half * (Math.abs(c) + Math.abs(s));
    for (let cy = cy0; cy <= cy1; cy++) {
      const wy = frame.y0 + cy * BUCKET + half - y;
      for (let cx = cx0; cx <= cx1; cx++) {
        const k = cx + cy * bCols;
        const from = bStart[k];
        const to = bStart[k + 1];
        if (from === to) continue;
        // Skip a bucket that lies wholly outside the box as grown so far.
        const wx = frame.x0 + cx * BUCKET + half - x;
        if (
          Math.abs(c * wx + s * wy) - reach - a >= best ||
          Math.abs(c * wy - s * wx) - reach - b >= best
        )
          continue;
        for (let i = from; i < to; i++) {
          const e = bItems[i];
          if (stamp[e] === tick) continue;
          stamp[e] = tick;
          const o = e * 4;
          const px = xy[o] - x;
          const py = xy[o + 1] - y;
          const qx = xy[o + 2] - x;
          const qy = xy[o + 3] - y;
          const m = reachOf(
            c * px + s * py,
            c * py - s * px,
            c * qx + s * qy,
            c * qy - s * qx,
            a,
            b,
            best,
          );
          if (m < best) {
            best = m;
            hit = e;
            if (best < floor) {
              this.hit = hit;
              return best;
            }
          }
        }
      }
    }
    this.hit = hit;
    return best;
  }

  /** Every edge closer than `limit`, with its margin. */
  around(
    x: number,
    y: number,
    c: number,
    s: number,
    a: number,
    b: number,
    limit: number,
    give: (edge: number, margin: number) => void,
  ) {
    const { frame, bCols, bRows, bStart, bItems, stamp, xy } = this;
    const tick = ++this.tick;
    const g = Math.max(limit, 0);
    const ex = Math.abs(c) * (a + g) + Math.abs(s) * (b + g);
    const ey = Math.abs(s) * (a + g) + Math.abs(c) * (b + g);
    const cx0 = Math.max(0, Math.floor((x - ex - frame.x0) / BUCKET));
    const cx1 = Math.min(bCols - 1, Math.floor((x + ex - frame.x0) / BUCKET));
    const cy0 = Math.max(0, Math.floor((y - ey - frame.y0) / BUCKET));
    const cy1 = Math.min(bRows - 1, Math.floor((y + ey - frame.y0) / BUCKET));
    for (let cy = cy0; cy <= cy1; cy++)
      for (let cx = cx0; cx <= cx1; cx++) {
        const k = cx + cy * bCols;
        for (let i = bStart[k]; i < bStart[k + 1]; i++) {
          const e = bItems[i];
          if (stamp[e] === tick) continue;
          stamp[e] = tick;
          const px = xy[e * 4] - x;
          const py = xy[e * 4 + 1] - y;
          const qx = xy[e * 4 + 2] - x;
          const qy = xy[e * 4 + 3] - y;
          const m = reachOf(
            c * px + s * py,
            c * py - s * px,
            c * qx + s * qy,
            c * qy - s * qx,
            a,
            b,
            limit,
          );
          if (m < limit) give(e, m);
        }
      }
  }
}

/**
 * How much the box |u| ≤ a, |v| ≤ b must grow to touch the edge from (u0, v0) to (u1, v1): the least value along the edge
 * of max(|u| - a, |v| - b). That function is convex, so the least value is at an end or where two of its four planes meet.
 * Anything at or above `best` comes back as `best`.
 */
export function reachOf(
  u0: number,
  v0: number,
  u1: number,
  v1: number,
  a: number,
  b: number,
  best: number,
): number {
  if (
    (u0 < u1 ? u0 : u1) - a >= best ||
    -(u0 > u1 ? u0 : u1) - a >= best ||
    (v0 < v1 ? v0 : v1) - b >= best ||
    -(v0 > v1 ? v0 : v1) - b >= best
  )
    return best;
  const du = u1 - u0;
  const dv = v1 - v0;
  const at = (t: number) => {
    if (!(t > 0)) t = 0;
    else if (t > 1) t = 1;
    const p = Math.abs(u0 + du * t) - a;
    const q = Math.abs(v0 + dv * t) - b;
    return p > q ? p : q;
  };
  let m = at(0);
  let k = at(1);
  if (k < m) m = k;
  if (du !== 0 && (k = at(-u0 / du)) < m) m = k;
  if (dv !== 0 && (k = at(-v0 / dv)) < m) m = k;
  const w = a - b;
  // u - a = v - b, u - a = -v - b, and their mirror images.
  if (du !== dv) {
    if ((k = at((w - u0 + v0) / (du - dv))) < m) m = k;
    if ((k = at((-w - u0 + v0) / (du - dv))) < m) m = k;
  }
  if (du !== -dv) {
    if ((k = at((w - u0 - v0) / (du + dv))) < m) m = k;
    if ((k = at((-w - u0 - v0) / (du + dv))) < m) m = k;
  }
  return m < best ? m : best;
}

/** Marks the cells whose centre lies in a convex polygon. Its outline is marked separately, as edges. */
function fillPolygon(
  points: readonly number[],
  at: number,
  n: number,
  frame: Frame,
  cell: number,
  cols: number,
  rows: number,
  solid: Uint8Array,
) {
  let lowY = Infinity;
  let highY = -Infinity;
  for (let i = 0; i < n; i++) {
    lowY = Math.min(lowY, points[at + i * 2 + 1]);
    highY = Math.max(highY, points[at + i * 2 + 1]);
  }
  const r0 = Math.max(0, Math.ceil((lowY - frame.y0) / cell - 0.5));
  const r1 = Math.min(rows - 1, Math.floor((highY - frame.y0) / cell - 0.5));
  for (let r = r0; r <= r1; r++) {
    const y = frame.y0 + (r + 0.5) * cell;
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      const ay = points[at + i * 2 + 1];
      const by = points[at + j * 2 + 1];
      if (ay > y === by > y) continue;
      const ax = points[at + i * 2];
      const x = ax + ((points[at + j * 2] - ax) * (y - ay)) / (by - ay);
      lo = Math.min(lo, x);
      hi = Math.max(hi, x);
    }
    const c0 = Math.max(0, Math.ceil((lo - frame.x0) / cell - 0.5));
    const c1 = Math.min(cols - 1, Math.floor((hi - frame.x0) / cell - 0.5));
    for (let c = c0; c <= c1; c++) solid[c + r * cols] = 1;
  }
}

/** Metres from each cell centre to the nearest marked cell centre (Felzenszwalb and Huttenlocher, 2012). */
export function distanceTo(
  solid: Uint8Array,
  cols: number,
  rows: number,
  cell: number,
): Float32Array {
  const out = new Float32Array(cols * rows);
  const n = Math.max(cols, rows);
  const FAR = 1e12;
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n);
  const z = new Float64Array(n + 1);
  const pass = (length: number) => {
    let k = 0;
    v[0] = 0;
    z[0] = -Infinity;
    z[1] = Infinity;
    for (let q = 1; q < length; q++) {
      let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      while (s <= z[k]) {
        k--;
        s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
      }
      k++;
      v[k] = q;
      z[k] = s;
      z[k + 1] = Infinity;
    }
    k = 0;
    for (let q = 0; q < length; q++) {
      while (z[k + 1] < q) k++;
      d[q] = (q - v[k]) * (q - v[k]) + f[v[k]];
    }
  };
  const tmp = new Float64Array(cols * rows);
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) f[y] = solid[x + y * cols] ? 0 : FAR;
    pass(rows);
    for (let y = 0; y < rows; y++) tmp[x + y * cols] = d[y];
  }
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) f[x] = tmp[x + y * cols];
    pass(cols);
    for (let x = 0; x < cols; x++) out[x + y * cols] = Math.min(1e5, Math.sqrt(d[x]) * cell);
  }
  return out;
}
