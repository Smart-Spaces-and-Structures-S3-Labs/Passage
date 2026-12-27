/** Does the work off the page's own thread. It keeps one building and answers one request after another. */
import type { Spatial } from '../spatial/types.ts';
import { prepare, type Building, type Shaft } from './building.ts';
import { leastToOpen, type OpenUp } from './opening.ts';
import { reach, type Reach, type RoomReach } from './rooms.ts';
import { sampleModel } from './sample.ts';
import { section, type Section } from './section.ts';
import { itemOf, Solver, type Ask, type Item, type Result } from './solve.ts';

/** What the page needs to know about the building; the model itself stays where it is. */
export type Summary = Omit<Building, 'source' | 'roles' | 'skip' | 'jambs' | 'bare'>;

export interface Calls {
  sample: { ask: null; answer: Spatial };
  open: { ask: Spatial; answer: Summary };
  /** Levels at ground height, and the lifts, as the visitor corrected them. */
  correct: { ask: { ground: boolean[]; shafts: Shaft[] }; answer: null };
  section: { ask: number; answer: Section };
  item: { ask: number; answer: Item | null };
  solve: { ask: Ask; answer: Result };
  open_up: { ask: { ask: Ask; result: Result }; answer: OpenUp | null };
  reach: { ask: Ask; answer: { levels: Reach[]; rooms: RoomReach[] } };
}
export type CallName = keyof Calls;
export interface Request<K extends CallName = CallName> {
  id: number;
  call: K;
  ask: Calls[K]['ask'];
}
export type Reply = { id: number; answer: unknown } | { id: number; error: string };

let building: Building | null = null;
let solver: Solver | null = null;

const need = () => {
  if (!building || !solver) throw new Error('no building');
  return { b: building, s: solver };
};

const handlers: { [K in CallName]: (ask: Calls[K]['ask']) => Calls[K]['answer'] } = {
  sample: () => sampleModel(),
  open: (source) => {
    building = prepare(source);
    solver = new Solver(building);
    const { levels, doors, shafts, extent, warnings } = building;
    return { levels, doors, shafts, extent, warnings };
  },
  correct: ({ ground, shafts }) => {
    const { b } = need();
    b.levels.forEach((l, i) => (l.ground = ground[i]));
    b.shafts = shafts;
    solver = new Solver(b);
    return null;
  },
  section: (level) => section(need().b, level),
  item: (element) => itemOf(need().b, element),
  solve: (ask) => {
    const { s } = need();
    const r = s.solve(ask);
    if (r.failed === 'no-way' && ask.to === 'outside') {
      const out = reach(s, s.load(ask, [...s.begin(ask).freed, ...(ask.removed ?? [])]));
      const { level, route } = r.legs[0];
      const { field: f, width } = out.levels[level];
      const x = Math.floor((route[0].x - f.x0) / f.cell);
      const y = Math.floor((route[0].y - f.y0) / f.cell);
      r.widest = Math.max(0, width[x + y * f.cols] - 2 * ask.rules.clearance);
    }
    return r;
  },
  open_up: ({ ask, result }) => leastToOpen(need().s, ask, result),
  reach: (ask) => {
    const { s } = need();
    return reach(s, s.load(ask, []));
  },
};

self.addEventListener('message', ({ data }: MessageEvent<Request>) => {
  const { id, call, ask } = data;
  let reply: Reply;
  try {
    reply = { id, answer: (handlers[call] as (a: unknown) => unknown)(ask) };
  } catch (e) {
    reply = { id, error: e instanceof Error ? e.message : String(e) };
  }
  (self as unknown as Worker).postMessage(reply);
});
