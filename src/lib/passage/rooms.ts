/** For every place in the building: the widest load that could be brought there from outside at a given height. */
import { flood, type Building, type Load } from './building.ts';
import type { Solver } from './solve.ts';
import type { Field } from './field.ts';
import { inTriangle } from './plan.ts';

export interface Reach {
  level: number;
  field: { x0: number; y0: number; cell: number; cols: number; rows: number };
  /** Widest load in metres, per cell; 0 where nothing gets to. */
  width: Float32Array;
}

export interface RoomReach {
  /** Index into the model's spaces. */
  space: number;
  level: number;
  name: string;
  /** No load whose narrow side is wider than this can get in. 0 when there is no way in at all. */
  width: number;
}

/** Loads wider than this aren't told apart. */
export const WIDEST = 4;

export function reach(solver: Solver, load: Load): { levels: Reach[]; rooms: RoomReach[] } {
  const b = solver.building;
  const fields = b.levels.map((_, i) => solver.field(i, load));
  const levels = fields.map((f, level): Reach => ({
    level,
    field: { ...f.frame, cell: f.cell, cols: f.cols, rows: f.rows },
    width: new Float32Array(f.cols * f.rows),
  }));
  b.levels.forEach((l, i) => {
    solver.tick?.();
    if (!l.ground) return;
    const outside = flood(fields[i], WIDEST / 2);
    const seeds: [number, number][] = [];
    for (let k = 0; k < outside.length; k++) if (outside[k]) seeds.push([k, WIDEST]);
    spread(fields[i], seeds, levels[i].width);
  });
  // Lifts carry a width from level to level; twice round settles chains of them.
  for (let pass = 0; pass < 2; pass++)
    for (const s of b.shafts) {
      if (load.top > s.height) continue;
      const at = (i: number) => cellAt(fields[i], s.rect.x, s.rect.y);
      let most = 0;
      for (const i of s.levels) most = Math.max(most, levels[i].width[at(i)] ?? 0);
      const through = Math.min(most, s.rect.b * 2);
      if (through <= 0) continue;
      for (const i of s.levels) {
        if (levels[i].width[at(i)] >= through) continue;
        solver.tick?.();
        spread(fields[i], [[at(i), through]], levels[i].width);
      }
    }
  return { levels, rooms: rooms(b, levels) };
}

const cellAt = (f: Field, x: number, y: number) =>
  Math.floor((x - f.frame.x0) / f.cell) + f.cols * Math.floor((y - f.frame.y0) / f.cell);

/** Raises `out` to the widest disc that can roll from the seeds to each cell. */
function spread(f: Field, seeds: readonly [number, number][], out: Float32Array) {
  const { cols, rows, distance, slack } = f;
  const STEP = 0.01;
  // Widths are whole centimetres, rounded up, so that a width is never understated.
  const buckets: number[][] = Array.from({ length: Math.round(WIDEST / STEP) + 1 }, () => []);
  const room = (k: number) => (distance[k] <= 0 ? 0 : Math.min(WIDEST, 2 * (distance[k] + slack)));
  const give = (k: number, w: number) => {
    const v = Math.ceil(Math.min(w, room(k)) / STEP - 1e-6);
    if (v <= 0 || v * STEP <= out[k] + 1e-4) return;
    out[k] = v * STEP;
    buckets[v].push(k);
  };
  for (const [k, w] of seeds) give(k, w);
  for (let v = buckets.length - 1; v > 0; v--) {
    const list = buckets[v];
    while (list.length) {
      const k = list.pop()!;
      if (Math.round(out[k] / STEP) !== v) continue;
      const x = k % cols;
      if (x) give(k - 1, out[k]);
      if (x < cols - 1) give(k + 1, out[k]);
      if (k >= cols) give(k - cols, out[k]);
      if (k < cols * (rows - 1)) give(k + cols, out[k]);
    }
  }
}

function rooms(b: Building, levels: readonly Reach[]): RoomReach[] {
  if (b.source.kind !== 'model') return [];
  return b.source.spaces.flatMap((s, space): RoomReach[] => {
    const level = b.levels.findIndex((l) => l.storey === s.storey);
    if (level < 0) return [];
    const { field: f, width } = levels[level];
    let most = 0;
    for (let i = 0; i < s.footprint.length; i += 6) {
      const t = s.footprint.subarray(i, i + 6);
      const x0 = Math.min(t[0], t[2], t[4]);
      const x1 = Math.max(t[0], t[2], t[4]);
      const y0 = Math.min(t[1], t[3], t[5]);
      const y1 = Math.max(t[1], t[3], t[5]);
      for (let y = Math.floor((y0 - f.y0) / f.cell); y <= (y1 - f.y0) / f.cell; y++)
        for (let x = Math.floor((x0 - f.x0) / f.cell); x <= (x1 - f.x0) / f.cell; x++) {
          const px = f.x0 + (x + 0.5) * f.cell;
          const py = f.y0 + (y + 0.5) * f.cell;
          if (inTriangle(t, px, py)) most = Math.max(most, width[x + y * f.cols] ?? 0);
        }
    }
    return [{ space, level, name: [s.name, s.longName].filter(Boolean).join(' '), width: most }];
  });
}
