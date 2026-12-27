/**
 * Finds the route of a box across one floor, and proves it.
 *
 * A pose is a position and a direction. The space of poses is cut into cells; a cell's margin can differ from the margin
 * at its centre by no more than a known amount, so a cell can be ruled out for certain. Cells are split only along the
 * best route still possible. `decide(t)` answers one question, "is there a route with a margin of at least t?":
 *
 * - yes: a route was found, and its margin was checked along its whole length, not only at sample points;
 * - no: every route has been ruled out;
 * - open: the cells got too small, or the work limit was reached, before either could be shown.
 */
import type { Field } from './field.ts';

export interface Pose {
  x: number;
  y: number;
  /** Direction of the long side, in radians. */
  r: number;
}

export interface Size {
  /** Half length and half width in metres, clearance included. */
  a: number;
  b: number;
}

/** Which places count as the destination. */
export type Goal =
  { kind: 'pose'; pose: Pose } | { kind: 'area'; has: (x: number, y: number) => boolean };

export type Answer =
  | { answer: 'yes'; route: Pose[]; margin: number }
  | { answer: 'no' }
  /** `route` is where a route may still exist. */
  | { answer: 'open'; route: Pose[] };

/** A margin beyond this is simply "plenty". */
export const PLENTY = 0.15;
const MAX_LEVEL = 7;
/** How many evaluations one question may take. */
const WORK = 400000;
/** The finest precision at which a route's margin is certified, in metres. */
const EXACT = 0.001;

const mod = (r: number) => r - Math.PI * Math.floor(r / Math.PI);
/** The smaller turn from one direction to another, for a box that looks the same after half a turn. */
export const turn = (from: number, to: number) => {
  const d = mod(to - from);
  return d > Math.PI / 2 ? d - Math.PI : d;
};

export class Search {
  readonly field: Field;
  readonly size: Size;
  /** Where it was asked to start; `start` is the same with the direction between 0 and half a turn. */
  readonly asked: Pose;
  readonly start: Pose;
  private goal: Goal;
  /** Evaluations of the margin so far, as a measure of the work done. */
  work = 0;
  private readonly reach: number;
  private readonly h: number;
  private readonly slices: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly x0: number;
  private readonly y0: number;
  private readonly base: number;
  private readonly radius: number[] = [];
  private readonly least: number;
  /** Metres to the destination over the floor, per base column of cells; Infinity where the box can't stand at all. */
  private ahead: Float32Array;

  // One entry per cell; the first `base` are the coarse grid, the rest are parts in groups of eight.
  private n: number;
  private g: Float32Array;
  private child: Int32Array;
  private level: Uint8Array;
  private ix: Int32Array;
  private iy: Int32Array;
  private ir: Int32Array;
  // Scratch for the shortest-path runs.
  private cost: Float32Array;
  private from: Int32Array;
  private mark: Int32Array;
  private shut: Int32Array;
  private run = 0;
  private readonly heap = new Heap();

  /** `least` is the lowest margin anyone will ask about. */
  constructor(
    field: Field,
    size: Size,
    start: Pose,
    goal: Goal,
    least = -Math.min(size.b / 2, 0.25),
  ) {
    this.field = field;
    this.size = size;
    this.asked = start;
    this.start = { ...start, r: mod(start.r) };
    this.goal = goal;
    this.least = least;
    const { x0, y0, x1, y1 } = field.frame;
    this.h = Math.max(0.25, Math.sqrt(((x1 - x0) * (y1 - y0)) / 50000));
    this.x0 = x0;
    this.y0 = y0;
    this.cols = Math.max(1, Math.ceil((x1 - x0) / this.h));
    this.rows = Math.max(1, Math.ceil((y1 - y0) / this.h));
    this.reach = Math.hypot(size.a + PLENTY, size.b + PLENTY);
    // As much error from turning as from moving.
    this.slices = Math.max(
      4,
      Math.ceil(Math.PI / (4 * Math.asin(Math.min(0.5, (this.h * 0.35) / this.reach)))),
    );
    for (let l = 0; l <= MAX_LEVEL + 1; l++)
      this.radius.push(
        (this.h * Math.SQRT1_2) / 2 ** l +
          2 * this.reach * Math.sin(Math.PI / this.slices / 4 / 2 ** l),
      );
    this.base = this.cols * this.rows * this.slices;
    this.n = this.base;
    const room = this.base + 80000;
    this.g = new Float32Array(room).fill(NaN);
    this.child = new Int32Array(room).fill(-1);
    this.level = new Uint8Array(room);
    this.ix = new Int32Array(room);
    this.iy = new Int32Array(room);
    this.ir = new Int32Array(room);
    this.cost = new Float32Array(room);
    this.from = new Int32Array(room);
    this.mark = new Int32Array(room);
    this.shut = new Int32Array(room);
    this.ahead = this.lookAhead();
  }

  /** Looks for another destination from the same start, and keeps everything learned about the floor. */
  towards(goal: Goal): this {
    if (goal !== this.goal) {
      this.goal = goal;
      this.ahead = this.lookAhead();
    }
    return this;
  }

  private grow() {
    const room = Math.ceil(this.g.length * 1.5);
    const copy = <T extends Float32Array | Int32Array | Uint8Array>(old: T, next: T) => {
      next.set(old);
      return next;
    };
    const old = this.g.length;
    this.g = copy(this.g, new Float32Array(room)).fill(NaN, old);
    this.child = copy(this.child, new Int32Array(room)).fill(-1, old);
    this.level = copy(this.level, new Uint8Array(room));
    this.ix = copy(this.ix, new Int32Array(room));
    this.iy = copy(this.iy, new Int32Array(room));
    this.ir = copy(this.ir, new Int32Array(room));
    this.cost = copy(this.cost, new Float32Array(room));
    this.from = copy(this.from, new Int32Array(room));
    this.mark = copy(this.mark, new Int32Array(room));
    this.shut = copy(this.shut, new Int32Array(room));
  }

  /* ---- Cells ---- */

  private ixOf(k: number) {
    return k < this.base ? k % this.cols : this.ix[k];
  }
  private iyOf(k: number) {
    return k < this.base ? Math.floor(k / this.cols) % this.rows : this.iy[k];
  }
  private irOf(k: number) {
    return k < this.base ? Math.floor(k / (this.cols * this.rows)) : this.ir[k];
  }
  private pose(k: number): Pose {
    const s = this.h / 2 ** this.level[k];
    return {
      x: this.x0 + (this.ixOf(k) + 0.5) * s,
      y: this.y0 + (this.iyOf(k) + 0.5) * s,
      r: ((this.irOf(k) + 0.5) * Math.PI) / this.slices / 2 ** this.level[k],
    };
  }

  /** Margin at a pose, up to `cap`. */
  at(p: Pose, cap = PLENTY + 0.05, floor = -Infinity) {
    this.work++;
    return this.field.margin(
      p.x,
      p.y,
      Math.cos(p.r),
      Math.sin(p.r),
      this.size.a,
      this.size.b,
      cap,
      floor,
    );
  }

  private value(k: number): number {
    let v = this.g[k];
    if (v !== v) {
      const rho = this.radius[this.level[k]];
      this.g[k] = v = this.at(this.pose(k), PLENTY + rho, this.least - rho);
    }
    return v;
  }

  private open(k: number, t: number) {
    return this.value(k) + this.radius[this.level[k]] >= t;
  }

  private split(k: number) {
    if (this.child[k] >= 0 || this.level[k] >= MAX_LEVEL) return false;
    if (this.n + 8 > this.g.length) this.grow();
    const x = this.ixOf(k) * 2;
    const y = this.iyOf(k) * 2;
    const r = this.irOf(k) * 2;
    const first = this.n;
    this.child[k] = first;
    for (let i = 0; i < 8; i++) {
      this.level[first + i] = this.level[k] + 1;
      this.ix[first + i] = x + (i & 1);
      this.iy[first + i] = y + ((i >> 1) & 1);
      this.ir[first + i] = r + (i >> 2);
    }
    this.n += 8;
    return true;
  }

  /** The smallest cell that holds a pose. */
  private leafAt(x: number, y: number, r: number): number {
    let fx = (x - this.x0) / this.h;
    let fy = (y - this.y0) / this.h;
    let fr = (mod(r) / Math.PI) * this.slices;
    const cx = Math.floor(fx);
    const cy = Math.floor(fy);
    const cr = Math.min(this.slices - 1, Math.floor(fr));
    if (cx < 0 || cy < 0 || cx >= this.cols || cy >= this.rows) return -1;
    fx -= cx;
    fy -= cy;
    fr -= cr;
    let k = cx + this.cols * (cy + this.rows * cr);
    while (this.child[k] >= 0) {
      const i = (fx >= 0.5 ? 1 : 0) + (fy >= 0.5 ? 2 : 0) + (fr >= 0.5 ? 4 : 0);
      fx = fx * 2 - (i & 1);
      fy = fy * 2 - ((i >> 1) & 1);
      fr = fr * 2 - (i >> 2);
      k = this.child[k] + i;
    }
    return k;
  }

  /** Every leaf that shares a face with a leaf. */
  private beside(k: number, give: (n: number) => void) {
    const l = this.level[k];
    const m = 2 ** l;
    const x = this.ixOf(k);
    const y = this.iyOf(k);
    const r = this.irOf(k);
    for (let d = 0; d < 6; d++) {
      const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0);
      const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
      const nr = (r + (d === 4 ? 1 : d === 5 ? -1 : 0) + this.slices * m) % (this.slices * m);
      if (nx < 0 || ny < 0 || nx >= this.cols * m || ny >= this.rows * m) continue;
      let q = (nx >> l) + this.cols * ((ny >> l) + this.rows * (nr >> l));
      let depth = 0;
      while (depth < l && this.child[q] >= 0) {
        const s = l - ++depth;
        q = this.child[q] + ((nx >> s) & 1) + ((ny >> s) & 1) * 2 + ((nr >> s) & 1) * 4;
      }
      if (this.child[q] < 0) give(q);
      else this.face(q, d, give);
    }
  }

  /** The leaves of `q` that touch the cell we came from, which lies against direction `d`. */
  private face(q: number, d: number, give: (n: number) => void) {
    const c = this.child[q];
    if (c < 0) {
      give(q);
      return;
    }
    const axis = d >> 1;
    const side = d & 1; // moving in + direction enters at the low side
    for (let i = 0; i < 8; i++) if (((i >> axis) & 1) === side) this.face(c + i, d, give);
  }

  /* ---- Distance over the floor, as a guide ---- */

  private lookAhead(): Float32Array {
    const { cols, rows, h } = this;
    const out = new Float32Array(cols * rows).fill(Infinity);
    const need = this.size.b + this.least - h * Math.SQRT1_2 - this.field.slack;
    const heap = new Heap();
    const seed = (k: number, d: number) => {
      out[k] = d;
      heap.push(k, d);
    };
    if (this.goal.kind === 'pose') {
      const cx = Math.floor((this.goal.pose.x - this.x0) / h);
      const cy = Math.floor((this.goal.pose.y - this.y0) / h);
      if (cx >= 0 && cy >= 0 && cx < cols && cy < rows) seed(cx + cy * cols, 0);
    } else {
      for (let y = 0; y < rows; y++)
        for (let x = 0; x < cols; x++)
          if (this.goal.has(this.x0 + (x + 0.5) * h, this.y0 + (y + 0.5) * h))
            seed(x + y * cols, 0);
    }
    while (heap.size) {
      const d = heap.key();
      const k = heap.pop();
      if (d > out[k] + 1e-6) continue;
      const x = k % cols;
      const y = (k - x) / cols;
      for (let dy = -1; dy <= 1; dy++)
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          const ny = y + dy;
          if ((!dx && !dy) || nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const q = nx + ny * cols;
          const e = d + h * Math.hypot(dx, dy);
          // The array rounds, so an equal distance must not count as a shorter one.
          if (e >= out[q] - 1e-4) continue;
          if (this.field.near(this.x0 + (nx + 0.5) * h, this.y0 + (ny + 0.5) * h) < need) continue;
          seed(q, e);
        }
    }
    return out;
  }

  private aheadOf(k: number) {
    const l = this.level[k];
    return this.ahead[(this.ixOf(k) >> l) + (this.iyOf(k) >> l) * this.cols];
  }

  private atGoal(k: number, goalLeaf: number) {
    if (this.goal.kind === 'pose') return k === goalLeaf;
    if (this.level[k]) return false;
    const p = this.pose(k);
    return this.goal.has(p.x, p.y);
  }

  /* ---- The search ---- */

  /** The cells of the most promising route with margin `t`, or null when there is none. */
  private channel(t: number): number[] | null {
    const run = ++this.run;
    const { heap, cost, from, mark, shut } = this;
    heap.clear();
    const first = this.leafAt(this.start.x, this.start.y, this.start.r);
    const goalLeaf =
      this.goal.kind === 'pose'
        ? this.leafAt(this.goal.pose.x, this.goal.pose.y, this.goal.pose.r)
        : -1;
    if (first < 0 || (this.goal.kind === 'pose' && goalLeaf < 0)) return null;
    if (!this.open(first, t) || this.aheadOf(first) === Infinity) return null;
    cost[first] = 0;
    from[first] = -1;
    mark[first] = run;
    heap.push(first, this.aheadOf(first));
    while (heap.size) {
      const k = heap.pop();
      // Each cell once: a slightly longer route does no harm, coming back to cells does.
      if (shut[k] === run) continue;
      shut[k] = run;
      const base = cost[k];
      this.work++;
      if (this.atGoal(k, goalLeaf)) {
        const list: number[] = [];
        for (let q = k; q >= 0; q = from[q]) list.push(q);
        return list.reverse();
      }
      const p = this.pose(k);
      this.beside(k, (q) => {
        const ahead = this.aheadOf(q);
        if (ahead === Infinity) return;
        if (shut[q] === run) return;
        const seen = mark[q] === run;
        if (!this.open(q, t)) return;
        const o = this.pose(q);
        const g = this.g[q];
        let step = Math.hypot(o.x - p.x, o.y - p.y) + 0.4 * this.reach * Math.abs(turn(p.r, o.r));
        if (g < PLENTY) step *= 1 + (PLENTY - g) * 12;
        if (g < t) step *= 4 + (t - g) * 30;
        const c = base + step;
        if (seen && cost[q] <= c) return;
        mark[q] = run;
        cost[q] = c;
        from[q] = k;
        heap.push(q, c + ahead);
      });
    }
    return null;
  }

  /** Moves a pose uphill until its margin reaches `want`, without going further than `far`. */
  climb(p: Pose, want: number, far: number): { pose: Pose; margin: number } {
    let best = { ...p };
    let m = this.at(best);
    let step = Math.min(0.08, far / 2);
    const R = this.reach;
    while (m < want && step > 0.0006) {
      let next: Pose | null = null;
      // Steps that gain next to nothing would go on for ever.
      let top = m + 1e-5;
      const dirs = Math.PI / 4;
      const c0 = best.r;
      for (let i = 0; i < 8; i++) {
        const q = {
          x: best.x + step * Math.cos(c0 + i * dirs),
          y: best.y + step * Math.sin(c0 + i * dirs),
          r: best.r,
        };
        const v = this.at(q, PLENTY + 0.05, top);
        if (v > top) {
          top = v;
          next = q;
        }
      }
      for (const s of [step / R, -step / R]) {
        // Turning about the middle, and turning while sliding sideways.
        for (const u of [0, R * 0.7, -R * 0.7]) {
          const q = {
            x: best.x - u * Math.sin(c0) * s,
            y: best.y + u * Math.cos(c0) * s,
            r: best.r + s,
          };
          const v = this.at(q, PLENTY + 0.05, top);
          if (v > top) {
            top = v;
            next = q;
          }
        }
      }
      if (next && Math.hypot(next.x - p.x, next.y - p.y) + R * Math.abs(next.r - p.r) <= far) {
        best = next;
        m = top;
      } else step /= 2;
    }
    return { pose: best, margin: m };
  }

  /** Is the margin at least `t` along the whole straight move? Turns at an even rate. */
  clear(p: Pose, q: Pose, t: number): boolean {
    const dr = turn(p.r, q.r);
    const check = (s0: number, s1: number): boolean => {
      const s = (s0 + s1) / 2;
      const far = this.travel(p, q, dr, (s1 - s0) / 2);
      const m = this.at(along(p, q, dr, s), t + far + EXACT);
      if (m < t) return false;
      if (m - far >= t) return true;
      // Sliding along something at just this margin can't be told from touching it.
      if (far < EXACT / 2) return false;
      return check(s0, s) && check(s, s1);
    };
    return check(0, 1);
  }

  /** Largest distance that any point of the box covers in a share `s` of the move. */
  private travel(p: Pose, q: Pose, dr: number, s: number) {
    return (
      Math.hypot(q.x - p.x, q.y - p.y) * s +
      2 * this.reach * Math.sin(Math.min(Math.PI / 2, (Math.abs(dr) * s) / 2))
    );
  }

  /** The least margin along a route, to within a millimetre and never too high, and where it is. */
  tightest(route: readonly Pose[], cap = PLENTY + 0.05): { margin: number; pose: Pose } {
    let high = Infinity;
    let where = route[0];
    const see = (p: Pose) => {
      const m = this.at(p, cap);
      if (m < high) {
        high = m;
        where = p;
      }
      return m;
    };
    route.forEach(see);
    let low = high;
    for (let i = 1; i < route.length; i++) {
      const p = route[i - 1];
      const q = route[i];
      const dr = turn(p.r, q.r);
      const walk = (s0: number, s1: number, depth: number) => {
        const s = (s0 + s1) / 2;
        const far = this.travel(p, q, dr, (s1 - s0) / 2);
        const m = see(along(p, q, dr, s));
        if (m >= cap && far < 0.02) return;
        if (m - far >= high - EXACT || depth > 24) {
          low = Math.min(low, m - far);
          return;
        }
        walk(s0, s, depth + 1);
        walk(s, s1, depth + 1);
      };
      walk(0, 1, 0);
    }
    return { margin: Math.max(Math.min(low, high), high - EXACT), pose: where };
  }

  /** Joins two poses, pushing the middle of the move away from what it touches. */
  private join(p: Pose, q: Pose, t: number, depth: number, out: Pose[]): boolean {
    if (this.clear(p, q, t)) {
      out.push(q);
      return true;
    }
    const dr = turn(p.r, q.r);
    const size = Math.hypot(q.x - p.x, q.y - p.y) + this.reach * Math.abs(dr);
    if (depth <= 0 || size < 0.002) return false;
    const mid = this.climb(along(p, q, dr, 0.5), t + EXACT, Math.max(0.02, size));
    if (mid.margin < t) return false;
    return this.join(p, mid.pose, t, depth - 1, out) && this.join(mid.pose, q, t, depth - 1, out);
  }

  /** Is there a route with a margin of at least `t`? */
  decide(t: number, limit = WORK, tick?: () => void): Answer {
    if (this.at(this.start) < t) return { answer: 'no' };
    if (this.goal.kind === 'pose' && this.at(this.goal.pose) < t) return { answer: 'no' };
    const end = this.work + limit;
    let last: Pose[] = [];
    for (let round = 0; ; round++) {
      tick?.();
      const cells = this.channel(t);
      if (!cells) return { answer: 'no' };
      const poses: Pose[] = [this.start];
      const owner: number[] = [cells[0]];
      // The tightest places first: when they can't be passed, the rest needn't be tried.
      const weak: number[] = [];
      const moved = new Map<number, Pose>();
      const order = cells.slice(1).filter((k) => this.g[k] < t);
      order.sort((p, q) => this.g[p] - this.g[q]);
      for (const k of order) {
        const up = this.climb(this.pose(k), t + EXACT, this.radius[this.level[k]] * 1.5);
        if (up.margin >= t) moved.set(k, up.pose);
        else if (weak.push(k) >= 4) break;
      }
      for (let i = 1; i < cells.length; i++) {
        const k = cells[i];
        if (this.g[k] < t && !moved.has(k)) continue;
        poses.push(moved.get(k) ?? this.pose(k));
        owner.push(k);
      }
      if (this.goal.kind === 'pose') {
        poses.push(this.goal.pose);
        owner.push(cells[cells.length - 1]);
      }
      last = poses;
      if (!weak.length) {
        const route: Pose[] = [poses[0]];
        for (let i = 1; i < poses.length; i++)
          if (!this.join(route[route.length - 1], poses[i], t, 7, route)) {
            weak.push(owner[i - 1], owner[i]);
            break;
          }
        if (!weak.length) {
          const best = this.shorten(route, t);
          return { answer: 'yes', route: best, margin: this.tightest(best).margin };
        }
      }
      if (this.work > end) return { answer: 'open', route: last };
      // Look closer, but only here.
      const wide = 1 + Math.min(4, round >> 1);
      let cut = 0;
      for (const k of weak) cut += this.refine(k, t, wide);
      if (!cut) return { answer: 'open', route: last };
    }
  }

  /** Splits a cell and the undecided cells around it. */
  private refine(k: number, t: number, wide: number): number {
    if (this.child[k] >= 0) return 1;
    const l = this.level[k];
    const p = this.pose(k);
    const s = this.h / 2 ** l;
    const w = Math.PI / this.slices / 2 ** l;
    let cut = 0;
    for (let i = -wide; i <= wide; i++)
      for (let j = -wide; j <= wide; j++)
        for (let r = -wide; r <= wide; r++) {
          const q = this.leafAt(p.x + i * s, p.y + j * s, p.r + r * w);
          if (q < 0 || this.level[q] > l) continue;
          const rho = this.radius[this.level[q]];
          const g = this.value(q);
          if (g + rho < t || g - rho >= t) continue;
          if (this.split(q)) cut++;
        }
    // Two sound cells whose middles can't be joined: their parts lie closer together.
    if (!cut && this.split(k)) cut++;
    return cut;
  }

  /** Straightens a route without making it tighter than it has to be. */
  private shorten(route: Pose[], t: number): Pose[] {
    let now = route;
    const margins = (list: Pose[]) => list.map((p) => this.at(p));
    for (let pass = 0; pass < 2; pass++) {
      const g = margins(now);
      const out = [now[0]];
      let i = 0;
      while (i < now.length - 1) {
        let step = 1;
        let next = i + 1;
        let room = Infinity;
        const seen: number[] = [];
        for (let j = i + 1; j < now.length; j++) {
          room = Math.min(room, g[j]);
          seen[j] = room;
        }
        // Try far first by doubling, then settle.
        while (i + step * 2 < now.length) step *= 2;
        for (; step > 1; step >>= 1) {
          const j = Math.min(now.length - 1, i + step);
          const turned = Math.abs(turn(now[i].r, now[j].r));
          let sum = 0;
          for (let q = i + 1; q <= j; q++) sum += Math.abs(turn(now[q - 1].r, now[q].r));
          if (sum - turned > 1.2) continue;
          if (this.clear(now[i], now[j], Math.max(t, Math.min(seen[j], PLENTY) - 0.01))) {
            next = j;
            break;
          }
        }
        out.push(now[next]);
        i = next;
      }
      now = out;
    }
    return now;
  }

  /**
   * The best margin of any route, up to PLENTY: `low` is proven by the route, `high` by ruling out all others.
   * `asks` are margins to settle first, in order.
   */
  best(asks: readonly number[], precision = 0.005, tick?: () => void) {
    let low = -Infinity;
    let high = Infinity;
    // Margins that could not be settled.
    let openLow = Infinity;
    let openHigh = -Infinity;
    let route: Pose[] = [];
    let maybe: Pose[] = [];
    const ask = (t: number, limit?: number) => {
      if (t <= low || t >= high || (t >= openLow && t <= openHigh)) return;
      const a = this.decide(t, limit, tick);
      if (a.answer === 'yes') {
        low = Math.max(a.margin, t);
        route = a.route;
      } else if (a.answer === 'no') high = t;
      else {
        maybe = a.route;
        openLow = Math.min(openLow, t);
        openHigh = Math.max(openHigh, t);
      }
    };
    for (const t of asks) ask(t, WORK * 4);
    ask(this.least);
    for (let i = 0; i < 24 && low > -Infinity && low < PLENTY; i++) {
      const top = Math.min(high, openLow, PLENTY);
      const bottom = Math.max(low, openHigh);
      if (top - low > precision) ask((low + top) / 2);
      else if (openHigh > -Infinity && Math.min(high, PLENTY) - bottom > precision)
        ask((bottom + Math.min(high, PLENTY)) / 2);
      else break;
    }
    return { low, high, route, maybe };
  }
}

const along = (p: Pose, q: Pose, dr: number, s: number): Pose => ({
  x: p.x + (q.x - p.x) * s,
  y: p.y + (q.y - p.y) * s,
  r: p.r + dr * s,
});

/** Lowest key first. */
class Heap {
  private items: number[] = [];
  private keys: number[] = [];
  get size() {
    return this.items.length;
  }
  clear() {
    this.items.length = 0;
    this.keys.length = 0;
  }
  key() {
    return this.keys[0];
  }
  push(item: number, key: number) {
    const { items, keys } = this;
    let i = items.length;
    items.push(item);
    keys.push(key);
    while (i) {
      const p = (i - 1) >> 1;
      if (keys[p] <= key) break;
      items[i] = items[p];
      keys[i] = keys[p];
      i = p;
    }
    items[i] = item;
    keys[i] = key;
  }
  pop(): number {
    const { items, keys } = this;
    const top = items[0];
    const item = items.pop()!;
    const key = keys.pop()!;
    const n = items.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && keys[c + 1] < keys[c]) c++;
        if (keys[c] >= key) break;
        items[i] = items[c];
        keys[i] = keys[c];
        i = c;
      }
      items[i] = item;
      keys[i] = key;
    }
    return top;
  }
}
