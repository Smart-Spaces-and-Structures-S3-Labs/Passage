/** Puts the pieces together: from where the equipment stands, across floors and through lifts, to the outside. */
import {
  fieldOf,
  flood,
  footprint,
  levelAt,
  ROLE,
  type Building,
  type Cut,
  type Load,
  type Shaft,
} from './building.ts';
import { NO_FLOOR, STEP, type Field } from './field.ts';
import { inside, inTriangle, type Rect } from './plan.ts';
import { PLENTY, Search, turn, type Goal, type Pose, type Size } from './search.ts';

export interface Item {
  name: string;
  /** Metres. */
  length: number;
  width: number;
  height: number;
}

export interface Rules {
  /** Space kept free on every side and overhead, in metres. */
  clearance: number;
  /** Height of the trolley or skates under the load. */
  trolley: number;
  /** Differences in floor height that the load can roll over. */
  step: number;
  /** How far the model or scan may be off, in metres. */
  accuracy: number;
  /** Count furniture as fixed. */
  furniture: boolean;
}

/** A place on a level. Without a direction, the load may stand either way. */
export interface Place {
  level: number;
  x: number;
  y: number;
  r?: number;
  /** Anywhere in this room, as an index into the model's spaces. */
  space?: number;
}

export type From = { element: number } | Place;
export type To = 'outside' | Place;

export type Verdict = 'fits' | 'close' | 'blocked';

/** What stands beside the load at a tight place. */
export interface Side {
  /** Metres from the load itself, without the clearance. */
  gap: number;
  /** Index into the model's elements, or below zero. */
  owner: number;
}

export interface Tight {
  leg: number;
  level: number;
  pose: Pose;
  /** Room left on every side beyond the clearance; negative when the load is too large. */
  margin: number;
  /** What it touches first. */
  owner: number;
  /** Height above the floor of what it touches first. */
  height: number;
  left: Side | null;
  right: Side | null;
}

export interface Leg {
  level: number;
  route: Pose[];
  verdict: Verdict;
  /** The best margin is at least `low` and less than `high`. */
  low: number;
  high: number;
  /** The lift or opening this leg ends in, as an index into the shafts, or -1. */
  shaft: number;
  /** The route only exists if the head height is as drawn or a little more, so height decides here. */
  headroom: boolean;
}

export interface Result {
  verdict: Verdict;
  item: Item;
  rules: Rules;
  low: number;
  high: number;
  legs: Leg[];
  tight: Tight[];
  /** Metres travelled over the floor. */
  length: number;
  /** Least room between the load, clearance included, and anything above the route; null when over half a metre. */
  overhead: { room: number; owner: number; level: number; pose: Pose } | null;
  /** Where it goes wrong before any route is tried. */
  failed: 'start' | 'end' | 'no-way' | 'no-exit' | null;
  /** Narrow side of the widest load of this height that could get out from here, when nothing better can be said. */
  widest: number | null;
  /** How much less high the load would have to be to fit, when less height alone would do; otherwise null. */
  lower: number | null;
  /** Whether only steps and drops in the floor stop it. */
  uneven: boolean;
  /** Elements assumed to be disconnected or lifted off first. */
  freed: number[];
  notes: string[];
}

export interface Ask {
  item: Item;
  rules: Rules;
  from: From;
  to: To;
  /** Elements to leave out. */
  removed?: readonly number[];
  /** Openings to cut. */
  cuts?: readonly Cut[];
  /** Skip the question of how much less high it would have to be. */
  plain?: boolean;
  /** Only find out whether it fits, not by how much. */
  quick?: boolean;
  /** Pass over steps and drops in the floor. */
  flat?: boolean;
  /** Try only the roomiest way to stand in each lift. */
  once?: boolean;
}

const RANK: Record<Verdict, number> = { blocked: 0, close: 1, fits: 2 };
const worse = (p: Verdict, q: Verdict): Verdict => (RANK[p] < RANK[q] ? p : q);

const half = (item: Item, rules: Rules) => {
  const l = Math.max(item.length, item.width) / 2 + rules.clearance;
  const w = Math.min(item.length, item.width) / 2 + rules.clearance;
  return { a: l, b: w };
};

const SERVICES =
  /^Ifc(Flow|Pipe|Duct|Cable|Distribution|Valve|Damper|Pump|Energy|JunctionBox|Fastener|MechanicalFastener|Discrete)/i;

/** The size of an element as something to move. */
export function itemOf(b: Building, element: number): Item | null {
  if (b.source.kind !== 'model') return null;
  const e = b.source.elements[element];
  if (!e?.triangleCount) return null;
  const { rect, low, high } = footprint(b.source, element);
  return {
    name: e.name || e.typeName || e.ifcClass,
    length: rect.a * 2,
    width: rect.b * 2,
    height: high - low,
  };
}

export class Solver {
  readonly building: Building;
  readonly tick?: () => void;
  private fields = new Map<string, Field>();
  /** Searches from the same spot learn from each other: most of the work is finding out where the load can't go. */
  private searches: Search[] = [];

  constructor(building: Building, tick?: () => void) {
    this.building = building;
    this.tick = tick;
  }

  load(ask: Ask, removed: readonly number[], more = 0): Load {
    const { a, b } = half(ask.item, ask.rules);
    return {
      top: ask.rules.trolley + ask.item.height + ask.rules.clearance + more,
      step: ask.rules.step,
      furniture: ask.rules.furniture,
      removed: new Set(removed),
      cuts: ask.cuts ?? [],
      around: 2 * Math.hypot(a, b) + 1.5,
      flat: ask.flat,
    };
  }

  field(level: number, load: Load): Field {
    const cuts = (load.cuts ?? []).map((c) => Object.values(c).join('/'));
    const key = [
      level,
      load.top,
      load.step,
      load.furniture,
      load.around,
      load.flat,
      ...load.removed,
      'cuts',
      ...cuts,
    ].join();
    let f = this.fields.get(key);
    if (!f) {
      // A handful is enough: two heights on the levels of one question.
      if (this.fields.size > 8) this.fields.delete(this.fields.keys().next().value!);
      this.fields.set(key, (f = fieldOf(this.building, level, load)));
    }
    return f;
  }

  /** Where the load starts, and what has to come off first. */
  begin(ask: Ask): { place: Place; freed: number[]; notes: string[] } {
    const b = this.building;
    if (!('element' in ask.from) || b.source.kind !== 'model')
      return { place: ask.from as Place, freed: [], notes: [] };
    const m = b.source;
    const me = ask.from.element;
    const { rect, low, high } = footprint(m, me);
    const level = Math.max(0, levelAt(b.levels, low));
    const freed = [me];
    m.elements.forEach((e, i) => {
      if (i === me || !e.triangleCount || b.roles[i] === ROLE.ignored) return;
      const service = SERVICES.test(e.ifcClass);
      const under = /Slab|Footing|Proxy|Plate|Member|Assembly/i.test(e.ifcClass);
      if (!service && !under) return;
      const f = footprint(m, i);
      if (f.high < low - 0.05 || f.low > high + 0.05) return;
      if (Math.hypot(f.rect.x - rect.x, f.rect.y - rect.y) > f.rect.a + f.rect.b + rect.a + rect.b)
        return;
      const apart = overlap(f.rect, rect) - 0.05;
      if (apart > 0) return;
      const plinth =
        f.high < low + 0.05 &&
        f.high > b.levels[level].z + 0.02 &&
        f.rect.a * f.rect.b < rect.a * rect.b * 4;
      if (service || plinth) freed.push(i);
    });
    const notes: string[] = [];
    const up = low - b.levels[level].z;
    if (up > 0.6)
      notes.push(`It stands ${up.toFixed(1)} m above the floor and is taken to be lowered first.`);
    return { place: { level, x: rect.x, y: rect.y, r: rect.r }, freed, notes };
  }

  /** The roomiest pose close to a place, without passing through anything on the way there. */
  private settle(
    s: Field,
    size: { a: number; b: number },
    p: Place,
  ): { pose: Pose; margin: number } {
    const probe = new Search(s, size, { x: p.x, y: p.y, r: 0 }, { kind: 'area', has: () => false });
    if (p.space !== undefined) return this.settleIn(p.space, p, probe);
    const turns = p.r === undefined ? 12 : 1;
    let best: Pose = { x: p.x, y: p.y, r: p.r ?? 0 };
    let top = -Infinity;
    const far = 1.5;
    for (let i = -6; i <= 6; i++)
      for (let j = -6; j <= 6; j++) {
        const dx = i * 0.25;
        const dy = j * 0.25;
        const d = Math.hypot(dx, dy);
        if (d > far) continue;
        const free = Array.from({ length: Math.ceil(d / 0.04) }, (_, k) => (k * 0.04) / d).every(
          (t) => s.near(p.x + dx * t, p.y + dy * t) > 0,
        );
        if (!free) continue;
        for (let k = 0; k < turns; k++) {
          const pose = { x: p.x + dx, y: p.y + dy, r: (p.r ?? 0) + (k * Math.PI) / turns };
          const m = probe.at(pose, PLENTY + 0.05);
          const score = m - d * 0.02;
          if (score > top) {
            top = score;
            best = pose;
          }
        }
      }
    const up = probe.climb(best, PLENTY, 0.5);
    return up;
  }

  /** The roomiest pose in a room, near its middle if there is a choice. */
  private settleIn(space: number, p: Place, probe: Search): { pose: Pose; margin: number } {
    const { source } = this.building;
    const f = source.kind === 'model' ? source.spaces[space].footprint : new Float32Array();
    let area = 0;
    for (let i = 0; i < f.length; i += 6)
      area += Math.abs(
        (f[i + 2] - f[i]) * (f[i + 5] - f[i + 1]) - (f[i + 4] - f[i]) * (f[i + 3] - f[i + 1]),
      );
    const h = Math.max(0.25, Math.sqrt(area / 2 / 2000));
    let best: Pose = { x: p.x, y: p.y, r: 0 };
    let top = -Infinity;
    for (let i = 0; i < f.length; i += 6) {
      const t = f.subarray(i, i + 6);
      for (
        let x = Math.ceil(Math.min(t[0], t[2], t[4]) / h) * h;
        x <= Math.max(t[0], t[2], t[4]);
        x += h
      )
        for (
          let y = Math.ceil(Math.min(t[1], t[3], t[5]) / h) * h;
          y <= Math.max(t[1], t[3], t[5]);
          y += h
        ) {
          if (!inTriangle(t, x, y)) continue;
          for (let k = 0; k < 12; k++) {
            const pose = { x, y, r: (k * Math.PI) / 12 };
            const score = probe.at(pose) - Math.hypot(x - p.x, y - p.y) * 0.01;
            if (score > top) {
              top = score;
              best = pose;
            }
          }
        }
    }
    return probe.climb(best, PLENTY, 0.3);
  }

  /**
   * One floor: is there a route, and how much room does it leave? With `brief`, a way that is proven shut is left at
   * that, without working out by how much: one such number is enough for an answer.
   */
  leg(
    ask: Ask,
    level: number,
    start: Pose,
    goal: Pose | null,
    removed: readonly number[],
    brief = false,
  ): Leg {
    const size = half(ask.item, ask.rules);
    const { accuracy: tol } = ask.rules;
    const run = (more: number) => {
      const f = this.field(level, this.load(ask, removed, more));
      return this.search(
        f,
        size,
        start,
        goal ? { kind: 'pose', pose: goal } : this.outside(f, size),
      );
    };
    if (ask.quick) {
      const a = run(tol).decide(tol, undefined, this.tick);
      const fits = a.answer === 'yes';
      return {
        level,
        route: fits ? a.route : [start],
        verdict: fits ? 'fits' : 'blocked',
        low: fits ? a.margin : -Infinity,
        high: fits ? Infinity : tol,
        shaft: -1,
        headroom: false,
      };
    }
    const shut = brief && run(-tol).decide(-tol, 6e6, this.tick).answer === 'no';
    if (shut)
      return {
        level,
        route: [start],
        verdict: 'blocked',
        low: -Infinity,
        high: -tol,
        shaft: -1,
        headroom: false,
      };
    let sure = run(tol).best([PLENTY, tol, -tol], undefined, this.tick);
    let verdict: Verdict = 'close';
    let headroom = false;
    if (sure.low >= tol) verdict = 'fits';
    else {
      const hope = run(-tol);
      if (!brief && hope.decide(-tol, 6e6, this.tick).answer === 'no') verdict = 'blocked';
      else if (sure.high <= -tol) {
        headroom = true;
        sure = hope.best([PLENTY, tol, -tol], undefined, this.tick);
      }
    }
    return {
      level,
      route: sure.route.length ? sure.route : [start],
      verdict,
      low: sure.low,
      high: sure.high,
      shaft: -1,
      headroom,
    };
  }

  private search(f: Field, size: Size, start: Pose, goal: Goal): Search {
    const known = this.searches.find(
      (s) =>
        s.field === f &&
        s.size.a === size.a &&
        s.size.b === size.b &&
        s.asked.x === start.x &&
        s.asked.y === start.y &&
        s.asked.r === start.r,
    );
    if (known) return known.towards(goal);
    const s = new Search(f, size, start, goal);
    this.searches = [s, ...this.searches.slice(0, 3)];
    return s;
  }

  private outside(f: Field, size: { a: number; b: number }): Goal {
    const reach = flood(f, Math.hypot(size.a, size.b) + 0.1);
    return {
      kind: 'area',
      has: (x, y) => {
        const cx = Math.floor((x - f.frame.x0) / f.cell);
        const cy = Math.floor((y - f.frame.y0) / f.cell);
        return cx >= 0 && cy >= 0 && cx < f.cols && cy < f.rows && reach[cx + cy * f.cols] === 1;
      },
    };
  }

  /** The ways a load can stand in a lift, with the room left around it, best first. */
  private parked(ask: Ask, s: Shaft): { pose: Pose; margin: number }[] {
    const { a, b } = half(ask.item, ask.rules);
    const { x, y, r } = s.rect;
    const at = (d: number) => ({
      pose: { x, y, r: r + d },
      margin: inside(s.rect, x, y, r + d, a, b),
    });
    const list = [at(0), at(Math.PI / 2)];
    let slant = at(0);
    for (let d = 1; d < 90; d++) {
      const q = at((d * Math.PI) / 180);
      if (q.margin > slant.margin) slant = q;
    }
    if (slant.margin > Math.max(list[0].margin, list[1].margin) + 0.005) list.push(slant);
    return list
      .filter((q) => q.margin >= -ask.rules.accuracy)
      .sort((p, q) => q.margin - p.margin)
      .slice(0, 2);
  }

  solve(ask: Ask): Result {
    const { place, freed, notes } = this.begin(ask);
    const removed = [...new Set([...freed, ...(ask.removed ?? [])])];
    const size = half(ask.item, ask.rules);
    const tol = ask.rules.accuracy;
    const result: Result = {
      verdict: 'blocked',
      item: ask.item,
      rules: ask.rules,
      low: -Infinity,
      high: Infinity,
      legs: [],
      tight: [],
      length: 0,
      overhead: null,
      failed: null,
      lower: null,
      widest: null,
      uneven: false,
      freed: freed.filter((i) => !('element' in ask.from) || i !== ask.from.element),
      notes,
    };
    // Where the headroom is within the error of the building, a place that may be too low is still worth a search.
    const stand = (p: Place) => {
      const [sure, hope] = [tol, -tol].map(
        (more) => () => this.settle(this.field(p.level, this.load(ask, removed, more)), size, p),
      );
      const at = sure();
      return at.margin < -tol ? hope() : at;
    };
    const first = stand(place);
    const start = first.pose;
    if (first.margin < -tol) {
      result.failed = 'start';
      result.low = result.high = first.margin;
      result.legs = [
        {
          level: place.level,
          route: [start],
          verdict: 'blocked',
          low: first.margin,
          high: first.margin,
          shaft: -1,
          headroom: false,
        },
      ];
      result.tight = this.tight(ask, result.legs, removed);
      return result;
    }
    let end: Pose | null = null;
    if (ask.to !== 'outside') {
      const last = stand(ask.to);
      if (last.margin < -tol) {
        result.failed = 'end';
        result.low = result.high = last.margin;
        result.legs = [
          {
            level: ask.to.level,
            route: [last.pose],
            verdict: 'blocked',
            low: last.margin,
            high: last.margin,
            shaft: -1,
            headroom: false,
          },
        ];
        result.tight = this.tight(ask, result.legs, removed);
        return result;
      }
      end = last.pose;
    }
    const best = this.ways(ask, place.level, start, end, removed);
    if (!best) {
      result.failed = 'no-exit';
      result.legs = [
        {
          level: place.level,
          route: [start],
          verdict: 'blocked',
          low: -Infinity,
          high: Infinity,
          shaft: -1,
          headroom: false,
        },
      ];
      return result;
    }
    result.legs = best.legs;
    result.verdict = best.verdict;
    result.low = best.low;
    result.high = best.high;
    if (best.low === -Infinity) result.failed = 'no-way';
    result.tight = this.tight(ask, best.legs, removed);
    result.length = best.legs.reduce((sum, l) => sum + travelled(l.route), 0);
    result.overhead = this.overhead(ask, best.legs, removed);
    const steps = [...this.fields.values()].some((f) => f.owner.includes(STEP));
    if (steps && best.verdict === 'blocked' && !ask.quick && !ask.plain) {
      const flat = { ...ask, flat: true, quick: true, once: true };
      result.uneven = this.ways(flat, place.level, start, end, removed)?.verdict === 'fits';
    }
    if (best.verdict !== 'fits' && !result.uneven && !ask.quick && !ask.plain)
      result.lower = this.lower(ask, place.level, start, end, removed);
    return result;
  }

  /** The least height to take off so that the load fits, to within 10 mm, up to a metre. */
  private lower(
    ask: Ask,
    level: number,
    start: Pose,
    end: Pose | null,
    removed: readonly number[],
  ) {
    const fits = (less: number) => {
      const item = { ...ask.item, height: ask.item.height - less };
      return (
        this.ways({ ...ask, item, quick: true, once: true }, level, start, end, removed)
          ?.verdict === 'fits'
      );
    };
    let high = Math.min(1, ask.item.height * 0.6);
    if (!fits(high)) return null;
    let low = 0;
    while (high - low > 0.01) {
      const mid = (low + high) / 2;
      if (fits(mid)) high = mid;
      else low = mid;
    }
    return Math.ceil(high * 100) / 100;
  }

  /** Tries the way out on this level, then through lifts, best first. */
  ways(
    ask: Ask,
    level: number,
    start: Pose,
    end: Pose | null,
    removed: readonly number[],
  ): Way | null {
    const b = this.building;
    const endLevel = ask.to === 'outside' ? -1 : ask.to.level;
    const height = this.load(ask, removed).top;
    const tol = ask.rules.accuracy;
    let best: Way | null = null;
    let tried = 0;
    const better = (p: Way, q: Way | null) =>
      !q || RANK[p.verdict] > RANK[q.verdict] || (p.verdict === q.verdict && p.low > q.low);
    const open: (Way & { level: number; pose: Pose; used: number[] })[] = [
      { level, pose: start, used: [], legs: [], verdict: 'fits', low: Infinity, high: Infinity },
    ];
    const add = (w: Way, leg: Leg): Way => ({
      legs: [...w.legs, leg],
      verdict: worse(w.verdict, leg.verdict),
      low: Math.min(w.low, leg.low),
      high: Math.min(w.high, leg.high),
    });
    while (open.length) {
      open.sort((p, q) => (better(p, q) ? -1 : 1));
      const now = open.shift()!;
      if (best && !better(now, best)) break;
      const done = endLevel < 0 ? b.levels[now.level].ground : now.level === endLevel;
      if (done) {
        const way = add(now, this.leg(ask, now.level, now.pose, end, removed, tried++ > 0));
        if (better(way, best)) best = way;
        if (best!.verdict === 'fits') break;
      }
      b.shafts.forEach((s, i) => {
        if (now.used.includes(i) || !s.levels.includes(now.level)) return;
        if (height - tol > s.height) return;
        for (const { pose, margin } of this.parked(ask, s).slice(0, ask.once ? 1 : 2)) {
          const leg = this.leg(ask, now.level, now.pose, pose, removed, tried++ > 0);
          leg.shaft = i;
          leg.low = Math.min(leg.low, margin);
          leg.high = Math.min(leg.high, margin + 0.001);
          if (margin < tol || height + tol > s.height) leg.verdict = worse(leg.verdict, 'close');
          const way = add(now, leg);
          for (const to of s.levels)
            if (to !== now.level) open.push({ ...way, level: to, pose, used: [...now.used, i] });
          if (leg.verdict === 'fits') break;
        }
      });
    }
    return best;
  }

  /** The narrowest places along a route, one per spot, tightest first. */
  private tight(ask: Ask, legs: readonly Leg[], removed: readonly number[]): Tight[] {
    const size = half(ask.item, ask.rules);
    const list: Tight[] = [];
    legs.forEach((l, i) => {
      const more = l.headroom ? -ask.rules.accuracy : ask.rules.accuracy;
      const f = this.field(l.level, this.load(ask, removed, more));
      const c = new Search(f, size, l.route[0], { kind: 'area', has: () => false });
      const places: { pose: Pose; margin: number }[] = [];
      for (const pose of walk(l.route, 0.04)) {
        const margin = c.at(pose);
        if (margin < PLENTY) places.push({ pose, margin });
      }
      if (l.route.length > 1) places.push(c.tightest(l.route));
      places.sort((p, q) => p.margin - q.margin);
      const kept: typeof places = [];
      for (const p of places) {
        if (kept.length >= 6) break;
        if (kept.some((q) => Math.hypot(p.pose.x - q.pose.x, p.pose.y - q.pose.y) < 1.2)) continue;
        kept.push(p);
      }
      for (const { pose, margin } of kept) {
        c.at(pose);
        const hit = f.hit;
        // Nothing near enough to name: no tight place at all.
        if (hit < 0) continue;
        list.push({
          leg: i,
          level: l.level,
          pose,
          margin: Math.min(margin, PLENTY),
          owner: f.owner[hit],
          height: f.low[hit] - this.building.levels[l.level].z,
          ...sides(f, pose, size, ask.rules.clearance),
        });
      }
    });
    return list.sort((p, q) => p.margin - q.margin).slice(0, 8);
  }

  private overhead(ask: Ask, legs: readonly Leg[], removed: readonly number[]): Result['overhead'] {
    const size = half(ask.item, ask.rules);
    let best: Result['overhead'] = null;
    for (const l of legs) {
      const load = this.load(ask, removed);
      const base = this.building.levels[l.level].z + load.top;
      const f = this.field(l.level, { ...load, top: load.top + 0.5 });
      for (const pose of walk(l.route, 0.1))
        f.around(pose.x, pose.y, Math.cos(pose.r), Math.sin(pose.r), size.a, size.b, 0, (e, m) => {
          const room = f.low[e] - base;
          if (
            m < 0 &&
            f.owner[e] !== NO_FLOOR &&
            f.owner[e] !== STEP &&
            room > -2 * ask.rules.accuracy &&
            (!best || room < best.room)
          )
            best = { room, owner: f.owner[e], level: l.level, pose };
        });
    }
    return best;
  }
}

export interface Way {
  legs: Leg[];
  verdict: Verdict;
  low: number;
  high: number;
}

/** Distance between two rectangles along their own axes; below zero when they overlap. */
function overlap(p: Rect, q: Rect): number {
  let gap = -Infinity;
  for (const r of [p.r, p.r + Math.PI / 2, q.r, q.r + Math.PI / 2]) {
    const c = Math.cos(r);
    const s = Math.sin(r);
    const d = Math.abs(c * (q.x - p.x) + s * (q.y - p.y));
    const reach = (o: Rect) =>
      o.a * Math.abs(Math.cos(o.r - r)) + o.b * Math.abs(Math.sin(o.r - r));
    gap = Math.max(gap, d - reach(p) - reach(q));
  }
  return gap;
}

export function travelled(route: readonly Pose[]): number {
  let sum = 0;
  for (let i = 1; i < route.length; i++)
    sum += Math.hypot(route[i].x - route[i - 1].x, route[i].y - route[i - 1].y);
  return sum;
}

/** Poses along a route, about `step` metres apart. */
export function* walk(route: readonly Pose[], step: number): Generator<Pose> {
  if (route.length) yield route[0];
  for (let i = 1; i < route.length; i++) {
    const p = route[i - 1];
    const q = route[i];
    const dr = turn(p.r, q.r);
    const n = Math.max(1, Math.ceil((Math.hypot(q.x - p.x, q.y - p.y) + Math.abs(dr)) / step));
    for (let k = 1; k <= n; k++)
      yield {
        x: p.x + ((q.x - p.x) * k) / n,
        y: p.y + ((q.y - p.y) * k) / n,
        r: p.r + (dr * k) / n,
      };
  }
}

/** What stands to the left and right of the load, within half a metre. */
function sides(f: Field, p: Pose, size: { a: number; b: number }, clearance: number) {
  let left: Side | null = null;
  let right: Side | null = null;
  const c = Math.cos(p.r);
  const s = Math.sin(p.r);
  f.around(p.x, p.y, c, s, size.a, size.b, 0.5, (e) => {
    const o = e * 4;
    const u0 = c * (f.xy[o] - p.x) + s * (f.xy[o + 1] - p.y);
    const v0 = c * (f.xy[o + 1] - p.y) - s * (f.xy[o] - p.x);
    const u1 = c * (f.xy[o + 2] - p.x) + s * (f.xy[o + 3] - p.y);
    const v1 = c * (f.xy[o + 3] - p.y) - s * (f.xy[o + 2] - p.x);
    // The part of the edge beside the load.
    if (Math.max(u0, u1) < -size.a || Math.min(u0, u1) > size.a) return;
    const at = (u: number) =>
      Math.abs(u1 - u0) < 1e-9
        ? null
        : v0 + ((v1 - v0) * (Math.max(-size.a, Math.min(size.a, u)) - u0)) / (u1 - u0);
    for (const v of [at(u0) ?? v0, at(u1) ?? v1]) {
      const gap = Math.abs(v) - size.b + clearance;
      const side = { gap, owner: f.owner[e] };
      if (v >= 0) {
        if (!left || gap < left.gap) left = side;
      } else if (!right || gap < right.gap) right = side;
    }
  });
  return { left, right } as { left: Side | null; right: Side | null };
}
