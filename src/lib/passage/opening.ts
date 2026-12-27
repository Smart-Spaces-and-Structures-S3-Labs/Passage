/**
 * When there is no way through: the least to open up.
 *
 * A search over a coarse grid of poses finds the route that runs into the cheapest set of elements. Each set is then
 * proven with the exact search, and every element that turns out not to be needed is dropped. The result is the least that
 * was found, not a proof that nothing smaller exists.
 */
import { footprint, ROLE, type Cut } from './building.ts';
import type { SpatialElement } from '../spatial/types.ts';
import type { Field } from './field.ts';
import { walk, Solver, type Ask, type Result } from './solve.ts';
import type { Pose } from './search.ts';

export interface Opening {
  element: number;
  level: number;
  /** Size of the hole the load needs in it, in metres. */
  width: number;
  height: number;
  /** Middle of the hole in plan, and the direction its width runs in. */
  x: number;
  y: number;
  r: number;
  /** The whole element comes out, such as a door with its frame. */
  whole: boolean;
}

export interface OpenUp {
  openings: Opening[];
  /** The route once they are open. */
  result: Result;
}

/** How hard it is to open something, or Infinity for what must stay. */
export function effort(e: SpatialElement): number {
  const c = e.ifcClass;
  if (/^Ifc(Column|Beam|Pile|Footing)/i.test(c)) return Infinity;
  if (/^IfcDoor/i.test(c)) return 1;
  if (/^IfcCovering/i.test(c)) return 1;
  if (/^Ifc(Furnish|Furniture|SystemFurniture)/i.test(c)) return 1;
  if (/^Ifc(Window|Railing|Flow|Pipe|Duct|Cable|Distribution)/i.test(c)) return 2;
  if (/^Ifc(CurtainWall|Plate|Member)/i.test(c)) return e.facts.loadBearing ? 15 : 3;
  if (/^IfcWall/i.test(c)) {
    if (e.facts.loadBearing) return 15;
    // A file that doesn't say whether an outside wall carries load leaves the question open, so it costs more.
    return e.facts.isExternal ? 8 : e.facts.loadBearing === false ? 4 : 6;
  }
  if (/^Ifc(Stair|Ramp)/i.test(c)) return 30;
  if (/^Ifc(Slab|Roof)/i.test(c)) return 40;
  return 5;
}

export function leastToOpen(solver: Solver, ask: Ask, blocked: Result): OpenUp | null {
  const b = solver.building;
  if (b.source.kind !== 'model') return null;
  if (blocked.failed === 'start' || blocked.failed === 'end') return null;
  const legs = blocked.legs;
  const elements = b.source.elements;
  const start = legs[0].route[0];
  const from = solver.begin(ask);
  const already = [...from.freed, ...(ask.removed ?? [])];
  const cost = (i: number) =>
    i < 0 ? Infinity : b.roles[i] === ROLE.ignored ? 0 : effort(elements[i]);

  const level = from.place.level;
  const open = new Set<number>();
  let result = blocked;
  // Way out on this level, where there is one.
  if (b.levels[level].ground || (ask.to !== 'outside' && ask.to.level === level)) {
    const f = solver.field(level, solver.load(ask, already, ask.rules.accuracy));
    const goal =
      ask.to === 'outside'
        ? (x: number, y: number) => {
            const far = Math.hypot(ask.item.length, ask.item.width) / 2 + 0.3;
            const e = b.extent;
            return (
              x < e.x0 - far * 0.6 ||
              x > e.x1 + far * 0.6 ||
              y < e.y0 - far * 0.6 ||
              y > e.y1 + far * 0.6
            );
          }
        : (x: number, y: number) =>
            Math.hypot(x - (ask.to as Pose).x, y - (ask.to as Pose).y) < 0.5;
    const set = cheapest(f, ask, start, goal, cost, solver.tick);
    if (!set) return null;
    set.forEach((i) => open.add(i));
  }

  const prove = (set: Iterable<number>, quick: boolean) =>
    solver.solve({ ...ask, removed: [...(ask.removed ?? []), ...set], quick, plain: true });
  for (let round = 0; round < 6; round++) {
    result = prove(open, true);
    if (result.verdict !== 'fits') result = prove(open, false);
    if (result.verdict === 'fits') break;
    // Still too tight: open whatever it touches first.
    const more = result.tight.filter(
      (t) =>
        t.margin < ask.rules.accuracy + 0.001 && !open.has(t.owner) && cost(t.owner) < Infinity,
    );
    if (!more.length) return null;
    more.sort((p, q) => cost(p.owner) - cost(q.owner));
    open.add(more[0].owner);
  }
  if (result.verdict !== 'fits' || !open.size) return null;
  // Drop what isn't needed, the hardest first.
  if (open.size > 1)
    for (const i of [...open].sort((p, q) => cost(q) - cost(p))) {
      const less = [...open].filter((j) => j !== i);
      if (prove(less, true).verdict === 'fits') open.delete(i);
    }
  result = prove(open, false);
  if (result.verdict !== 'fits') return null;
  const openings = [...open].flatMap((i) => hole(solver, ask, result, i, already));
  return narrow(solver, ask, openings, result);
}

/** Turns "take this wall away" into the narrowest opening that still works. */
function narrow(solver: Solver, ask: Ask, openings: Opening[], result: Result): OpenUp {
  const least =
    Math.min(ask.item.length, ask.item.width) + 2 * (ask.rules.clearance + ask.rules.accuracy);
  const list = [...openings];
  let best = result;
  const cutOf = ({ element, x, y, r, width }: Opening, wider = 0): Cut => ({
    element,
    x,
    y,
    r,
    width: width + wider,
  });
  const run = (now: readonly Opening[], quick: boolean) =>
    solver.solve({
      ...ask,
      removed: [...(ask.removed ?? []), ...now.filter((o) => o.whole).map((o) => o.element)],
      cuts: now.filter((o) => !o.whole).map((o) => cutOf(o, 0.001)),
      quick,
      plain: true,
    });
  list.forEach((o, i) => {
    if (o.whole) return;
    const works = (width: number) => {
      for (const share of [0, -0.5, 0.5]) {
        const by = share * (o.width - width);
        const next = { ...o, width, x: o.x + Math.cos(o.r) * by, y: o.y + Math.sin(o.r) * by };
        const trial = list.map((q, j) => (j === i ? next : q));
        if (run(trial, true).verdict === 'fits') return next;
      }
      return null;
    };
    let low = Math.min(least, o.width);
    let high = o.width + 2 * ask.rules.accuracy;
    let found = works(high);
    if (!found) {
      // The rest of the element is in the way as well, so all of it has to go.
      list[i] = { ...o, whole: true };
      return;
    }
    while (high - low > 0.1) {
      const mid = (low + high) / 2;
      const next = works(mid);
      if (next) {
        found = next;
        high = mid;
      } else low = mid;
    }
    list[i] = found;
  });
  const last = run(list, false);
  if (last.verdict === 'fits') best = last;
  return { openings: best === last ? list : openings, result: best };
}

/** The hole that the load needs in an element on its way. */
function hole(
  solver: Solver,
  ask: Ask,
  result: Result,
  element: number,
  already: readonly number[],
): Opening[] {
  // A door comes out with its frame.
  const d = solver.building.doors.find((q) => q.element === element);
  if (d)
    return [
      {
        element,
        level: d.level,
        width: d.rect.a * 2,
        height: d.height,
        x: d.rect.x,
        y: d.rect.y,
        r: d.rect.r,
        whole: true,
      },
    ];
  const { clearance } = ask.rules;
  const a = Math.max(ask.item.length, ask.item.width) / 2 + clearance;
  const b = Math.min(ask.item.length, ask.item.width) / 2 + clearance;
  const load = solver.load(ask, already);
  for (const l of result.legs) {
    const f = solver.field(l.level, load);
    const hit: number[] = [];
    for (const p of walk(l.route, 0.03)) {
      const c = Math.cos(p.r);
      const s = Math.sin(p.r);
      f.around(p.x, p.y, c, s, a, b, 0, (e, m) => {
        if (m >= 0 || f.owner[e] !== element) return;
        const o = e * 4;
        const q = clip(
          c * (f.xy[o] - p.x) + s * (f.xy[o + 1] - p.y),
          c * (f.xy[o + 1] - p.y) - s * (f.xy[o] - p.x),
          c * (f.xy[o + 2] - p.x) + s * (f.xy[o + 3] - p.y),
          c * (f.xy[o + 3] - p.y) - s * (f.xy[o + 2] - p.x),
          a,
          b,
        );
        if (q)
          hit.push(
            p.x + c * q[0] - s * q[1],
            p.y + s * q[0] + c * q[1],
            p.x + c * q[2] - s * q[3],
            p.y + s * q[2] + c * q[3],
          );
      });
    }
    if (!hit.length) continue;
    // Its width runs along the element: the direction in which the touched points spread most.
    const n = hit.length / 2;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < n; i++) {
      mx += hit[i * 2] / n;
      my += hit[i * 2 + 1] / n;
    }
    let width = 0;
    let at = [mx, my, 0];
    for (let k = 0; k < 36; k++) {
      const c = Math.cos((k * Math.PI) / 36);
      const s = Math.sin((k * Math.PI) / 36);
      let lo = Infinity;
      let hi = -Infinity;
      for (let i = 0; i < n; i++) {
        const u = c * (hit[i * 2] - mx) + s * (hit[i * 2 + 1] - my);
        lo = Math.min(lo, u);
        hi = Math.max(hi, u);
      }
      if (hi - lo > width) {
        width = hi - lo;
        at = [mx + (c * (lo + hi)) / 2, my + (s * (lo + hi)) / 2, (k * Math.PI) / 36];
      }
    }
    return [
      {
        element,
        level: l.level,
        width,
        height: load.top,
        x: at[0],
        y: at[1],
        r: at[2],
        whole: false,
      },
    ];
  }
  // It has to go although the final route no longer touches it: show it as a whole.
  if (solver.building.source.kind !== 'model') return [];
  const { rect, high, low } = footprint(solver.building.source, element);
  return [
    {
      element,
      level: result.legs[0].level,
      width: rect.a * 2,
      height: high - low,
      x: rect.x,
      y: rect.y,
      r: rect.r,
      whole: true,
    },
  ];
}

/** The part of a segment inside the box, or null. */
function clip(u0: number, v0: number, u1: number, v1: number, a: number, b: number) {
  let s = 0;
  let e = 1;
  for (const [p, d, m] of [
    [u0, u1 - u0, a],
    [v0, v1 - v0, b],
  ]) {
    if (Math.abs(d) < 1e-12) {
      if (Math.abs(p) > m) return null;
      continue;
    }
    const t0 = (-m - p) / d;
    const t1 = (m - p) / d;
    s = Math.max(s, Math.min(t0, t1));
    e = Math.min(e, Math.max(t0, t1));
  }
  if (s > e) return null;
  return [u0 + (u1 - u0) * s, v0 + (v1 - v0) * s, u0 + (u1 - u0) * e, v0 + (v1 - v0) * e];
}

/** The cheapest set of elements that a load would have to push through to get to a goal. */
function cheapest(
  f: Field,
  ask: Ask,
  start: Pose,
  goal: (x: number, y: number) => boolean,
  effortOf: (owner: number) => number,
  tick?: () => void,
): number[] | null {
  const { x0, y0, x1, y1 } = f.frame;
  const h = Math.max(0.2, Math.sqrt(((x1 - x0) * (y1 - y0)) / 30000));
  const turns = 12;
  const cols = Math.ceil((x1 - x0) / h);
  const rows = Math.ceil((y1 - y0) / h);
  const { clearance } = ask.rules;
  // A little smaller than it is, since the grid can't line it up exactly.
  const less = Math.min(0.06, ask.item.width / 4);
  const a = Math.max(ask.item.length, ask.item.width) / 2 + clearance - less;
  const b = Math.min(ask.item.length, ask.item.width) / 2 + clearance - less;
  const total = cols * rows * turns;
  const best = new Float32Array(total).fill(Infinity);
  const sets: (number[] | undefined)[] = new Array(total);
  const here: (number[] | null | undefined)[] = new Array(total);
  const touched = (k: number): number[] | null => {
    let list = here[k];
    if (list !== undefined) return list;
    const x = x0 + ((k % cols) + 0.5) * h;
    const y = y0 + ((Math.floor(k / cols) % rows) + 0.5) * h;
    const r = (Math.floor(k / (cols * rows)) * Math.PI) / turns;
    const seen = new Set<number>();
    f.around(x, y, Math.cos(r), Math.sin(r), a, b, 0, (e) => seen.add(f.owner[e]));
    list = [...seen].sort((p, q) => p - q);
    if (list.some((o) => effortOf(o) === Infinity)) list = null;
    here[k] = list;
    return list;
  };
  const buckets: number[][] = [];
  const push = (k: number, cost: number) => {
    const i = Math.floor(cost * 20);
    (buckets[i] ??= []).push(k);
  };
  const cx = Math.floor((start.x - x0) / h);
  const cy = Math.floor((start.y - y0) / h);
  for (let t = 0; t < turns; t++) {
    const k = cx + cols * (cy + rows * t);
    best[k] = 0;
    sets[k] = [];
    push(k, 0);
  }
  const done = new Uint8Array(total);
  let steps = 0;
  for (let i = 0; i < buckets.length; i++) {
    const list = buckets[i];
    if (!list) continue;
    while (list.length) {
      const k = list.pop()!;
      if (done[k]) continue;
      done[k] = 1;
      if (++steps % 20000 === 0) tick?.();
      const x = k % cols;
      const y = Math.floor(k / cols) % rows;
      const t = Math.floor(k / (cols * rows));
      if (goal(x0 + (x + 0.5) * h, y0 + (y + 0.5) * h)) return sets[k]!;
      const from = sets[k]!;
      for (let d = 0; d < 6; d++) {
        const nx = x + (d === 0 ? 1 : d === 1 ? -1 : 0);
        const ny = y + (d === 2 ? 1 : d === 3 ? -1 : 0);
        const nt = (t + (d === 4 ? 1 : d === 5 ? -1 : 0) + turns) % turns;
        if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
        const q = nx + cols * (ny + rows * nt);
        if (done[q]) continue;
        const hit = touched(q);
        if (!hit) continue;
        const more = hit.filter((o) => !from.includes(o));
        const c =
          best[k] + 0.004 * (d < 4 ? 1 : 0.5) + more.reduce((sum, o) => sum + effortOf(o), 0);
        if (c >= best[q]) continue;
        best[q] = c;
        sets[q] = more.length ? [...from, ...more] : from;
        push(q, c);
      }
    }
  }
  return null;
}
