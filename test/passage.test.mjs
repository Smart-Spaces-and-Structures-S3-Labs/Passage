// Tests for the route search behind /passage/: cases with a known exact answer, and random plans checked by brute force.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { IfcAPI, LogLevel } from 'web-ifc';
import { examples, presets } from '../src/data/passage.ts';
import { prepare } from '../src/lib/passage/building.ts';
import { cellFor, EdgeList, Field, reachOf } from '../src/lib/passage/field.ts';
import { leastToOpen } from '../src/lib/passage/opening.ts';
import { corners, inside, rectangle } from '../src/lib/passage/plan.ts';
import { reach } from '../src/lib/passage/rooms.ts';
import { sampleIfc } from '../src/lib/passage/sample-ifc.ts';
import { sampleModel } from '../src/lib/passage/sample.ts';
import { PLENTY, Search, turn } from '../src/lib/passage/search.ts';
import { itemOf, Solver } from '../src/lib/passage/solve.ts';
import { tightText, verdictText } from '../src/lib/passage/tell.ts';
import { readIfc } from '../src/lib/spatial/read/ifc.ts';

/** A repeatable stream of numbers from 0 to 1. */
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

/** Longest box of width w that turns the corner between corridors of width a and b. */
const longest = (a, b, w) => {
  let best = Infinity;
  for (let i = 1; i < 20000; i++) {
    const t = ((i / 20000) * Math.PI) / 2;
    const s = Math.sin(t);
    const c = Math.cos(t);
    best = Math.min(best, (a * c + b * s - w) / (s * c));
  }
  return best;
};

/** The exact margin of a box L × w round that corner. */
const cornerMargin = (a, b, L, w) => {
  let lo = -w / 2;
  let hi = Math.min(a - w, b - w) / 2;
  if (longest(a, b, w + 2 * hi) >= L + 2 * hi) return hi;
  for (let i = 0; i < 50; i++) {
    const m = (lo + hi) / 2;
    if (longest(a, b, w + 2 * m) >= L + 2 * m) lo = m;
    else hi = m;
  }
  return lo;
};

const corner = (a, b, L, w) => {
  const T = 9;
  const e = new EdgeList();
  e.add(-T, 0, b, 0, 1, 0);
  e.add(b, 0, b, T, 2, 0);
  e.add(-T, a, 0, a, 3, 0);
  e.add(0, a, 0, T, 4, 0);
  const f = new Field(e, { x0: -T, y0: -0.5, x1: b + 0.5, y1: T });
  return new Search(
    f,
    { a: L / 2, b: w / 2 },
    { x: -T + L / 2 + 1, y: a / 2, r: 0 },
    { kind: 'pose', pose: { x: b / 2, y: T - L / 2 - 1, r: Math.PI / 2 } },
  );
};

test('the margin at a corridor corner brackets the exact answer', () => {
  for (const [a, b, L, w] of [
    [1.8, 1.8, 3, 1],
    [1.5, 2, 3, 0.8],
    [1.5, 2, 2.6, 0.8],
    [1.2, 1.2, 2, 0.8],
    [2.4, 1.6, 3.2, 1.2],
    [2, 2, 4.5, 0.5],
  ]) {
    const exact = cornerMargin(a, b, L, w);
    const { low, high } = corner(a, b, L, w).best([PLENTY, 0.02, -0.02]);
    const what = `${a} × ${b}, box ${L} × ${w}: ${low} … ${high}, exact ${exact}`;
    assert.ok(low <= exact + 0.0015, what);
    assert.ok(high >= exact - 0.0005, what);
    assert.ok(high - low < 0.02, what);
  }
});

test('a door leaves half the difference on each side', () => {
  for (const [door, w] of [
    [0.9, 0.8],
    [0.9, 0.86],
    [0.9, 0.95],
    [1.2, 1.1],
  ]) {
    const e = new EdgeList();
    e.box(0, 0, 0.2, 3, 1);
    e.box(0, 3 + door, 0.2, 7, 2);
    e.box(-4, -0.1, 4, 0, 3);
    e.box(-4, 7, 4, 7.1, 4);
    const f = new Field(e, { x0: -4, y0: -0.2, x1: 4, y1: 7.2 });
    const s = new Search(
      f,
      { a: 0.8, b: w / 2 },
      { x: -2, y: 2, r: 1 },
      {
        kind: 'area',
        has: (x) => x > 2,
      },
    );
    const { low, high, route } = s.best([PLENTY, 0.02, -0.02]);
    const exact = (door - w) / 2;
    assert.ok(
      low <= exact + 1e-6 && high >= exact - 1e-6 && low > exact - 0.008,
      `${low} ${exact} ${high}`,
    );
    assert.ok(route.length > 1);
  }
});

test('the distance to an edge agrees with a fine sample', () => {
  const next = random(1);
  for (let i = 0; i < 3000; i++) {
    const [u0, v0, u1, v1] = Array.from({ length: 4 }, () => next() * 6 - 3);
    const a = 0.3 + next();
    const b = 0.1 + next() * a;
    let least = Infinity;
    for (let k = 0; k <= 4000; k++) {
      const t = k / 4000;
      least = Math.min(
        least,
        Math.max(Math.abs(u0 + (u1 - u0) * t) - a, Math.abs(v0 + (v1 - v0) * t) - b),
      );
    }
    const got = reachOf(u0, v0, u1, v1, a, b, Infinity);
    assert.ok(got <= least + 1e-9 && got > least - 0.003, `${got} ${least}`);
  }
});

test('a wide low ceiling blocks a load that is wholly under it', () => {
  const e = new EdgeList();
  e.box(0, 0, 10, 10, 1);
  const f = new Field(e, { x0: -5, y0: -5, x1: 15, y1: 15 });
  assert.ok(f.margin(5, 5, 1, 0, 1, 0.5, 0.3) <= -0.5);
  assert.ok(f.margin(-3, 5, 1, 0, 1, 0.5, 0.3) >= 0.3);
});

/** Does a box touch a segment? Written separately from the code under test. */
const touches = (p, a, b, [x0, y0, x1, y1]) => {
  const c = Math.cos(p.r);
  const s = Math.sin(p.r);
  let lo = 0;
  let hi = 1;
  const u = [c * (x0 - p.x) + s * (y0 - p.y), c * (x1 - p.x) + s * (y1 - p.y)];
  const v = [c * (y0 - p.y) - s * (x0 - p.x), c * (y1 - p.y) - s * (x1 - p.x)];
  for (const [q, m] of [
    [u, a],
    [v, b],
  ]) {
    const d = q[1] - q[0];
    if (Math.abs(d) < 1e-12) {
      if (Math.abs(q[0]) >= m) return false;
      continue;
    }
    const t = [(-m - q[0]) / d, (m - q[0]) / d].sort((i, j) => i - j);
    lo = Math.max(lo, t[0]);
    hi = Math.min(hi, t[1]);
  }
  return lo < hi;
};

const randomPlan = (seed) => {
  const next = random(seed);
  const W = 7;
  const H = 5;
  const walls = [
    [0, 0, W, 0],
    [W, 0, W, H],
    [W, H, 0, H],
    [0, H, 0, 0],
  ];
  const e = new EdgeList();
  walls.forEach((w, i) => e.add(...w, i, 0));
  for (let i = 0; i < 10; i++) {
    const x = 1.6 + next() * 3.6;
    const y = next() * H;
    const q = corners({
      x,
      y,
      r: next() * Math.PI,
      a: 0.2 + next() * 0.9,
      b: 0.05 + next() * 0.25,
    });
    e.polygon(q, 10 + i, 0);
    for (let k = 0; k < 8; k += 2) walls.push([q[k], q[k + 1], q[(k + 2) % 8], q[(k + 3) % 8]]);
  }
  const size = { a: 0.45 + next() * 0.45, b: 0.2 + next() * 0.2 };
  return { e, walls, size, W, H };
};

test('no wrong answer on random plans', () => {
  let yes = 0;
  let no = 0;
  for (let seed = 1; seed <= 45; seed++) {
    const { e, walls, size, W, H } = randomPlan(seed);
    const f = new Field(e, { x0: -0.2, y0: -0.2, x1: W + 0.2, y1: H + 0.2 });
    const start = { x: 0.95, y: H / 2, r: Math.PI / 2 };
    const goal = (x) => x > W - 0.95;
    const s = new Search(f, size, start, { kind: 'area', has: (x) => goal(x) });
    if (s.at(start) < 0.02) continue;
    const t = 0.02;
    const answer = s.decide(t);
    if (answer.answer === 'yes') {
      yes++;
      // Walk the route in 4 mm steps with the separate check.
      const { route } = answer;
      assert.deepEqual(route[0].x, start.x);
      assert.ok(goal(route.at(-1).x), `seed ${seed}: ends short`);
      for (let i = 1; i < route.length; i++) {
        const p = route[i - 1];
        const q = route[i];
        const dr = turn(p.r, q.r);
        const n = Math.ceil((Math.hypot(q.x - p.x, q.y - p.y) + Math.abs(dr)) / 0.004) + 1;
        for (let k = 0; k <= n; k++) {
          const pose = {
            x: p.x + ((q.x - p.x) * k) / n,
            y: p.y + ((q.y - p.y) * k) / n,
            r: p.r + (dr * k) / n,
          };
          for (const w of walls)
            assert.ok(
              !touches(pose, size.a + t - 1e-6, size.b + t - 1e-6, w),
              `seed ${seed}: hits a wall`,
            );
        }
      }
    } else if (answer.answer === 'no') {
      no++;
      // A route over a fine grid of poses, tight enough that no wall can be missed between them, would disprove it.
      const h = 0.07;
      const turns = 36;
      const reach = Math.hypot(size.a + 0.1, size.b + 0.1);
      const need = t + h / 2 + reach * Math.sin(Math.PI / turns / 2);
      const cols = Math.ceil(W / h);
      const rows = Math.ceil(H / h);
      const seen = new Uint8Array(cols * rows * turns);
      const pose = (k) => ({
        x: ((k % cols) + 0.5) * h,
        y: ((Math.floor(k / cols) % rows) + 0.5) * h,
        r: (Math.floor(k / (cols * rows)) * Math.PI) / turns,
      });
      const free = (k) => {
        const p = pose(k);
        return walls.every((w) => !touches(p, size.a + need, size.b + need, w));
      };
      const first =
        Math.floor(start.x / h) +
        cols * (Math.floor(start.y / h) + rows * Math.round((start.r / Math.PI) * turns));
      const stack = [first];
      seen[first] = 1;
      while (stack.length) {
        const k = stack.pop();
        assert.ok(!goal(pose(k).x), `seed ${seed}: a route exists after all`);
        const x = k % cols;
        const y = Math.floor(k / cols) % rows;
        const r = Math.floor(k / (cols * rows));
        for (const [nx, ny, nr] of [
          [x + 1, y, r],
          [x - 1, y, r],
          [x, y + 1, r],
          [x, y - 1, r],
          [x, y, (r + 1) % turns],
          [x, y, (r + turns - 1) % turns],
        ]) {
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          const q = nx + cols * (ny + rows * nr);
          if (seen[q]) continue;
          seen[q] = 1;
          if (free(q)) stack.push(q);
        }
      }
    }
  }
  assert.ok(yes > 8 && no > 8, `${yes} yes, ${no} no`);
});

test('rectangles are found and fitted', () => {
  const r = rectangle(corners({ x: 2, y: 1, r: 0.4, a: 1.5, b: 0.5 }));
  assert.ok(Math.abs(r.a - 1.5) < 1e-6 && Math.abs(r.b - 0.5) < 1e-6 && Math.abs(r.r - 0.4) < 1e-6);
  const car = { x: 0, y: 0, r: 0, a: 1.05, b: 0.55 };
  assert.ok(Math.abs(inside(car, 0, 0, 0, 1, 0.5) - 0.05) < 1e-9);
  assert.ok(inside(car, 0, 0, Math.PI / 2, 1, 0.5) < 0);
});

const RULES = { clearance: 0.05, trolley: 0.15, step: 0.03, accuracy: 0.02, furniture: false };
const clinic = () => {
  const model = sampleModel();
  const building = prepare(model);
  const solver = new Solver(building);
  const move = (name) => {
    const element = model.elements.findIndex((e) => e.name === name);
    return { item: itemOf(building, element), rules: RULES, from: { element }, to: 'outside' };
  };
  return { model, building, solver, move };
};

test('the sample clinic holds one case of each answer', () => {
  const { model, solver, move } = clinic();
  const rack = solver.solve(move('Server rack 1'));
  assert.equal(rack.verdict, 'fits');
  assert.deepEqual(
    rack.legs.map((l) => l.level),
    [1, 0],
  );
  assert.equal(solver.solve(move('MRI magnet')).verdict, 'close');
  const ask = move('Water chiller');
  const chiller = solver.solve(ask);
  assert.equal(chiller.verdict, 'blocked');
  assert.deepEqual(
    chiller.freed.map((i) => model.elements[i].name),
    ['Chiller plinth', 'Chilled water pipe'],
  );
  const open = leastToOpen(solver, ask, chiller);
  assert.equal(open.result.verdict, 'fits');
  assert.deepEqual(
    open.openings.map((o) => model.elements[o.element].name),
    ['Partition, plant room to corridor'],
  );
  // Narrower than the load is long, and no narrower than the load is wide.
  assert.ok(open.openings[0].width > 1.55 && open.openings[0].width < 2.6);
});

test('no room is said to receive less than what was proven to get out of it', () => {
  const { model, building, solver, move } = clinic();
  const ask = move('Server rack 1');
  const { rooms } = reach(solver, solver.load(ask, []));
  const server = rooms.find((r) => model.spaces[r.space].longName === 'Server room');
  assert.ok(server.width >= 2 * (0.3 + RULES.clearance), String(server.width));
  assert.equal(building.levels.length, 2);
});

test('the words name the place and never contradict the answer', () => {
  const { building, solver, move } = clinic();
  for (const [name, title] of [
    ['Server rack 1', 'It fits'],
    ['MRI magnet', 'Too close to call'],
  ]) {
    const r = solver.solve(move(name));
    const words = verdictText(building, r);
    assert.equal(words.title, title);
    assert.match(words.text, /room door/);
    for (const t of r.tight) assert.ok(tightText(building, t, r).gap.includes('mm'));
  }
});

test('the sample as an IFC file reads back as the same building', async () => {
  const api = new IfcAPI();
  await api.Init();
  api.SetLogLevel(LogLevel.LOG_LEVEL_OFF);
  const bytes = new TextEncoder().encode(sampleIfc());
  const read = readIfc(api, bytes, 'sample-clinic.ifc');
  const made = sampleModel();
  assert.equal(read.triElement.length, made.triElement.length);
  assert.equal(read.spaces.length, made.spaces.length);
  const byGuid = new Map(read.elements.map((e) => [e.guid, e]));
  for (const e of made.elements) {
    const o = byGuid.get(e.guid);
    assert.ok(o, e.name);
    assert.deepEqual(
      [o.name, o.ifcClass, o.predefinedType, o.facts.loadBearing],
      [e.name, e.ifcClass, e.predefinedType, e.facts.loadBearing],
    );
  }
  for (let i = 0; i < 3; i++) assert.ok(Math.abs(read.bounds.max[i] - made.bounds.max[i]) < 1e-4);
});

test('a model without floor slabs gives the same answers, and says so', () => {
  const rules = { clearance: 0.05, trolley: 0.15, accuracy: 0.02, step: 0.03, furniture: false };
  const ask = (b) => {
    const from = { element: b.source.elements.findIndex((e) => e.name === 'Server rack 1') };
    const item = itemOf(b, from.element);
    return new Solver(b).solve({ item, rules, from, to: 'outside', plain: true });
  };
  const whole = prepare(sampleModel());
  const model = sampleModel();
  for (const e of model.elements) if (e.ifcClass === 'IfcSlab') e.triangleCount = 0;
  const bare = prepare(model);
  assert.ok(bare.bare.size > 0);
  assert.ok(bare.warnings.some((w) => w.includes('hardly any floor slabs')));
  assert.equal(ask(whole).verdict, 'fits');
  assert.equal(ask(bare).verdict, 'fits');
});

test('a level without rooms, such as the footings, is not taken for the ground', () => {
  const model = sampleModel();
  const names = (b) => b.levels.filter((l) => l.ground).map((l) => l.name);
  const before = names(prepare(model));
  model.storeys.push({ ...model.storeys[0], name: 'Top of footing', z: -1.2 });
  assert.ok(before.length > 0);
  assert.deepEqual(names(prepare(model)), before);
});

/**
 * Two rooms of 4 by 5 metres behind one another, with a door of 2 metres to the outside. A box is given as its two
 * corners. The floor of the first room and the ground outside can lie lower, and the door can have any parts.
 */
const house = ({ front = 0, outside = null, door = [], stairs = [] }) => {
  const parts = [];
  const add = (ifcClass, name, ...boxes) =>
    parts.push({
      guid: name,
      ifcClass,
      name,
      predefinedType: '',
      storey: 0,
      boxes,
      facts: {},
      color: [200, 200, 200, 255],
    });
  add('IfcSlab', 'floor behind', [0, 5, -0.3, 4, 10, 0]);
  add('IfcSlab', 'floor in front', [0, 0, -0.3, 4, 5, front]);
  if (outside !== null) add('IfcSlab', 'paving', [-15, -20, outside - 0.2, 19, -0.2, outside]);
  add('IfcWall', 'left', [-0.2, -0.2, 0, 0, 10.2, 3]);
  add('IfcWall', 'right', [4, -0.2, 0, 4.2, 10.2, 3]);
  add('IfcWall', 'back', [0, 10, 0, 4, 10.2, 3]);
  add('IfcWall', 'front', [0, -0.2, 0, 1, 0, 3], [3, -0.2, 0, 4, 0, 3], [1, -0.2, 2.4, 3, 0, 3]);
  if (door.length) add('IfcDoor', 'door', ...door);
  if (stairs.length) add('IfcStair', 'stairs', ...stairs);
  const m = sampleModel({ storeys: [{ guid: 's', name: 'Ground', z: 0 }], rooms: [], parts });
  return (width, rules = {}) =>
    new Solver(prepare(m)).solve({
      item: { name: 'load', length: Math.max(1, width), width, height: 1.5 },
      rules: {
        clearance: 0.02,
        trolley: 0.15,
        accuracy: 0.02,
        step: 0.03,
        furniture: false,
        ...rules,
      },
      from: { level: 0, x: 2, y: 7.5 },
      to: 'outside',
    });
};

test('a floor that lies lower than the trolley can roll over stops the load', () => {
  for (const front of [0, -0.02]) assert.equal(house({ front })(0.7).verdict, 'fits', `${front}`);
  for (const front of [-0.05, -0.1, -0.15, -0.19, -0.25]) {
    const move = house({ front });
    const r = move(0.7);
    assert.equal(r.verdict, 'blocked', `${front}`);
    assert.ok(r.uneven);
    assert.match(verdictText(prepare(sampleModel()), r).text, /floor drops/);
    // A floor over 200 mm lower is another floor, whatever the trolley can do.
    const able = move(0.7, { step: 0.2 }).verdict;
    assert.equal(able, front > -0.2 ? 'fits' : 'blocked', `${front}`);
  }
});

test('large paving below a room doesn’t set the height of the level', () => {
  for (const outside of [-0.04, -0.15]) {
    const r = house({ outside })(0.7, { step: 0.2 });
    assert.equal(r.verdict, 'fits', `${outside}`);
    assert.equal(house({ outside })(0.7).verdict, 'blocked');
    assert.equal(house({ outside })(0.7).failed, 'no-way');
  }
});

test('a large area gets a coarser grid, and one that is far too large is refused', () => {
  const square = (n) => ({ x0: 0, y0: 0, x1: n, y1: n });
  assert.equal(cellFor(square(100), 0.05), 0.05);
  assert.ok(cellFor(square(600), 0.05) > 0.1);
  assert.throws(() => cellFor(square(1500), 0.05), /too large/);
});

test('stairs or a drop outside the only door stop the load', () => {
  assert.equal(house({ outside: 0 })(0.7).verdict, 'fits');
  assert.equal(house({ outside: -0.02 })(0.7).verdict, 'fits');
  for (const outside of [-0.15, -0.9]) assert.equal(house({ outside })(0.7).verdict, 'blocked');
  const stairs = [0, 1, 2, 3].map((i) => [
    0.8,
    -0.5 - i * 0.3,
    -0.9,
    3.2,
    -0.2 - i * 0.3,
    -0.18 * (i + 1),
  ]);
  for (const outside of [-0.9, null]) {
    const r = house({ outside, stairs })(0.7);
    assert.equal(r.verdict, 'blocked');
    assert.ok(r.uneven);
  }
});

test('a post and a fixed panel beside the leaf of a door stay where they are', () => {
  const [y0, y1] = [-0.15, -0.05];
  const frame = [
    [1, y0, 0, 1.05, y1, 2.4],
    [2.95, y0, 0, 3, y1, 2.4],
    [1.05, y0, 2.35, 2.95, y1, 2.4],
  ];
  const post = [1.6, y0, 0, 1.65, y1, 2.35];
  const pane = [1.05, -0.11, 0, 1.6, -0.09, 2.35];
  const leaf = [1.65, -0.12, 0, 2.95, -0.08, 2.35];
  const halves = [
    [1.05, -0.12, 0, 1.998, -0.08, 2.35],
    [2.002, -0.12, 0, 2.95, -0.08, 2.35],
  ];
  const side = house({ door: [...frame, post, pane, leaf] });
  assert.equal(side(1.1).verdict, 'fits');
  assert.equal(side(1.5).verdict, 'blocked');
  // The leaf is the one with the handle, also when both are as thick.
  const thick = [1.05, -0.12, 0, 1.6, -0.08, 2.35];
  const handle = [1.75, -0.17, 1, 1.85, -0.13, 1.05];
  assert.equal(house({ door: [...frame, post, thick, leaf, handle] })(1.1).verdict, 'fits');
  // Both leaves of a double door open, with and without strips of their own where they meet.
  assert.equal(house({ door: [...frame, ...halves] })(1.5).verdict, 'fits');
  const strips = [
    [1.94, y0, 0, 1.998, y1, 2.35],
    [2.002, y0, 0, 2.06, y1, 2.35],
  ];
  assert.equal(house({ door: [...frame, ...halves, ...strips] })(1.5).verdict, 'fits');
});

/** A scanned room of 5 by 8 metres with a ceiling at 2 m. */
const lowRoom = () => {
  const list = [];
  for (let x = 0; x <= 5; x += 0.02)
    for (let y = 0; y <= 8; y += 0.02) {
      list.push(x, y, 0, x, y, 2);
      if (x < 0.01 || x > 4.99 || y < 0.01 || y > 7.99)
        for (let z = 0.02; z < 2; z += 0.02) list.push(x, y, z);
    }
  return {
    kind: 'scan',
    name: 'room',
    format: 'ply',
    origin: [0, 0, 0],
    bounds: { min: [0, 0, 0], max: [5, 8, 2] },
    positions: Float32Array.from(list),
    colors: null,
    classes: null,
    sourceCount: list.length / 3,
    spacing: 0.02,
    warnings: [],
  };
};

test('under a ceiling as high as the load, the answer is too close to call from the start', () => {
  const s = new Solver(prepare(lowRoom()));
  const rules = { clearance: 0.05, trolley: 0.15, accuracy: 0.025, step: 0.06, furniture: false };
  const verdict = (height) =>
    s.solve({
      item: { name: 'load', length: 1, width: 0.6, height },
      rules,
      from: { level: 0, x: 2.5, y: 2 },
      to: { level: 0, x: 2.5, y: 6 },
      plain: true,
    }).verdict;
  assert.equal(verdict(1.75), 'fits');
  assert.equal(verdict(1.81), 'close');
  assert.equal(verdict(1.85), 'blocked');
});

test('a few points far away from a scan are left out, and the answer stays the same', () => {
  const clean = lowRoom();
  const far = [900000, 900000, 900, -5000, 3, 1, 2, 7000, 1];
  const scan = {
    ...clean,
    positions: Float32Array.from([...clean.positions, ...far]),
    bounds: { min: [-5000, 0, 0], max: [900000, 900000, 900] },
  };
  const b = prepare(scan);
  assert.deepEqual(b.extent, prepare(clean).extent);
  assert.ok(b.warnings.some((w) => w.startsWith('3 points')));
});

test('a search that is pointed at another place answers like a new one', () => {
  const b = prepare(sampleModel());
  const rules = { clearance: 0.05, trolley: 0.15, accuracy: 0.02, step: 0.03, furniture: false };
  const shared = new Solver(b);
  for (const [x, y] of [
    [11.4, 3],
    [20.5, 11],
    [21.5, 7.3],
  ])
    for (const width of [0.6, 0.95]) {
      const ask = {
        item: { name: 'load', length: 1.4, width, height: 1.7 },
        rules,
        from: { level: 0, x: 20, y: 7.3 },
        to: { level: 0, x, y },
        plain: true,
      };
      const p = shared.solve(ask);
      const q = new Solver(b).solve(ask);
      assert.equal(p.verdict, q.verdict, `${x}, ${y}, ${width}`);
      // What one search proved possible the other can't have ruled out.
      assert.ok(p.low <= q.high + 1e-6 && q.low <= p.high + 1e-6);
    }
});

test('every example is there, with its credit, and its first move can be asked', async () => {
  const api = new IfcAPI();
  await api.Init();
  api.SetLogLevel(LogLevel.LOG_LEVEL_OFF);
  for (const e of examples) {
    const bytes = readFileSync(new URL(`../public${e.file}`, import.meta.url));
    assert.ok(bytes.length < 25 * 1024 * 1024, 'Cloudflare Pages takes files up to 25 MB');
    assert.equal(e.size, `${(bytes.length / 1e6).toFixed(1)} MB`);
    assert.ok(
      e.credit && e.licence && e.licenceUrl && e.changes && e.source.startsWith('https://'),
    );
    assert.ok(presets.some((p) => p.id === e.move.preset));
    if (typeof e.move.from !== 'string') continue;
    const m = readIfc(api, gunzipSync(bytes), e.as);
    assert.ok(m.spaces.some((s) => `${s.name} ${s.longName}` === e.move.from));
  }
});
