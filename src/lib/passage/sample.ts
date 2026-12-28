/**
 * A small made-up clinic that anyone can try the tool on. It is built from boxes in code, so it needs no download, and
 * it holds one case of each answer: a rack upstairs that comes out by the lift, a chiller that doesn't, and a magnet
 * that is too close to call. `sampleIfc` in sample-ifc.ts writes the same building as an IFC file.
 */
import { ModelBuilder } from '../spatial/read/build.ts';
import type { ElementFacts, SpatialModel, Vec3 } from '../spatial/types.ts';

/** x0 y0 z0 x1 y1 z1 */
export type Box = readonly [number, number, number, number, number, number];

export interface Part {
  guid: string;
  ifcClass: string;
  name: string;
  predefinedType: string;
  storey: number;
  boxes: Box[];
  facts: ElementFacts;
  color: readonly [number, number, number, number];
}

export interface Design {
  storeys: { guid: string; name: string; z: number }[];
  rooms: { guid: string; name: string; longName: string; storey: number; box: Box }[];
  parts: Part[];
}

const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz_$';
/** A fixed IFC GUID per part, so that issues exported for the sample find their elements again. */
export const guidOf = (n: number): string => {
  let out = '0S3sampleBuilding';
  for (let i = 4; i >= 0; i--) out += DIGITS[Math.floor(n / 64 ** i) % 64];
  return out;
};

const COLOR = {
  wall: [226, 224, 218, 255],
  light: [238, 236, 230, 255],
  slab: [186, 184, 178, 255],
  door: [150, 118, 84, 255],
  glass: [160, 190, 205, 110],
  steel: [140, 146, 152, 255],
  kit: [92, 122, 150, 255],
  duct: [170, 176, 180, 255],
} as const;

interface Hole {
  /** Middle of the hole along the wall. */
  at: number;
  width: number;
  height: number;
  sill?: number;
}

const FLOOR = 3.8;
const HEAD = 3.5;

export function design(): Design {
  const parts: Part[] = [];
  let n = 1;
  const add = (
    ifcClass: string,
    name: string,
    storey: number,
    boxes: Box[],
    color: Part['color'],
    facts: ElementFacts = {},
    predefinedType = '',
  ) =>
    parts.push({ guid: guidOf(n++), ifcClass, name, predefinedType, storey, boxes, facts, color });

  /** A wall along x or y, with its middle line on `line`. */
  const wall = (
    storey: number,
    name: string,
    axis: 'x' | 'y',
    line: number,
    from: number,
    to: number,
    thick: number,
    holes: Hole[],
    facts: ElementFacts,
  ) => {
    const z = storey * FLOOR;
    const box = (s: number, e: number, low: number, high: number): Box =>
      axis === 'x'
        ? [s, line - thick / 2, z + low, e, line + thick / 2, z + high]
        : [line - thick / 2, s, z + low, line + thick / 2, e, z + high];
    const boxes: Box[] = [];
    let s = from;
    for (const h of [...holes].sort((p, q) => p.at - q.at)) {
      const l = h.at - h.width / 2;
      const r = h.at + h.width / 2;
      if (l > s) boxes.push(box(s, l, 0, HEAD));
      if (h.sill) boxes.push(box(l, r, 0, h.sill));
      const top = (h.sill ?? 0) + h.height;
      if (top < HEAD) boxes.push(box(l, r, top, HEAD));
      s = r;
    }
    if (s < to) boxes.push(box(s, to, 0, HEAD));
    add(
      'IfcWall',
      name,
      storey,
      boxes,
      facts.isExternal ? COLOR.wall : COLOR.light,
      facts,
      'SOLIDWALL',
    );
  };

  /** A door: two jambs, a head and one or two leaves. `clear` is the width between the jambs. */
  const door = (
    storey: number,
    name: string,
    axis: 'x' | 'y',
    line: number,
    at: number,
    clear: number,
    height: number,
    facts: ElementFacts = { isExternal: false },
  ) => {
    const z = storey * FLOOR;
    const f = 0.05;
    const box = (s: number, e: number, half: number, low: number, high: number): Box =>
      axis === 'x'
        ? [s, line - half, z + low, e, line + half, z + high]
        : [line - half, s, z + low, line + half, e, z + high];
    const l = at - clear / 2;
    const r = at + clear / 2;
    const leaves: Box[] =
      clear > 1.15
        ? [
            box(l + 0.003, at - 0.003, 0.02, 0.005, height),
            box(at + 0.003, r - 0.003, 0.02, 0.005, height),
          ]
        : [box(l + 0.003, r - 0.003, 0.02, 0.005, height)];
    add(
      'IfcDoor',
      name,
      storey,
      [
        box(l - f, l, 0.06, 0, height + f),
        box(r, r + f, 0.06, 0, height + f),
        box(l, r, 0.06, height + 0.001, height + f),
        ...leaves,
      ],
      COLOR.door,
      { ...facts, width: clear + 2 * f, height: height + f },
      'DOOR',
    );
  };
  const hole = (at: number, clear: number, height: number): Hole => ({
    at,
    width: clear + 0.1,
    height: height + 0.05,
  });
  const window = (storey: number, axis: 'x' | 'y', line: number, at: number, width: number) => {
    const z = storey * FLOOR;
    const s = at - width / 2;
    const e = at + width / 2;
    add(
      'IfcWindow',
      `Window ${width.toFixed(1)} m`,
      storey,
      [
        axis === 'x'
          ? [s, line - 0.03, z + 0.9, e, line + 0.03, z + 2.4]
          : [line - 0.03, s, z + 0.9, line + 0.03, e, z + 2.4],
      ],
      COLOR.glass,
      { isExternal: true, width, height: 1.5 },
      'WINDOW',
    );
  };
  const pane = (at: number, width: number): Hole => ({ at, width, height: 1.5, sill: 0.9 });

  const W = 24;
  const D = 14;
  const outer = { isExternal: true, loadBearing: true };
  const core = { isExternal: false, loadBearing: true };
  const light = { isExternal: false, loadBearing: false };

  /* Slabs, with holes for the lift and the stair in the upper one. */
  add(
    'IfcSlab',
    'Ground slab',
    0,
    [[-0.15, -0.15, -0.3, W + 0.15, D + 0.15, 0]],
    COLOR.slab,
    core,
    'BASESLAB',
  );
  const shaft = { x0: 0.15, x1: 2.45, y0: 8.75, y1: 11.65 };
  const stair = { x0: 2.65, x1: 5.15, y0: 8.75, y1: 13.85 };
  const upper = (z0: number, z1: number): Box[] => [
    [-0.15, -0.15, z0, W + 0.15, shaft.y0, z1],
    [stair.x1, shaft.y0, z0, W + 0.15, D + 0.15, z1],
    [-0.15, shaft.y1, z0, stair.x0, D + 0.15, z1],
    [-0.15, shaft.y0, z0, shaft.x0, shaft.y1, z1],
    [shaft.x1, shaft.y0, z0, stair.x0, shaft.y1, z1],
    [stair.x0, stair.y1, z0, stair.x1, D + 0.15, z1],
  ];
  add('IfcSlab', 'First floor slab', 1, upper(FLOOR - 0.3, FLOOR), COLOR.slab, core, 'FLOOR');
  add(
    'IfcRoof',
    'Roof',
    2,
    [[-0.15, -0.15, 2 * FLOOR - 0.3, W + 0.15, D + 0.15, 2 * FLOOR]],
    COLOR.slab,
    core,
    'FLAT_ROOF',
  );

  /* Outside walls. */
  for (const s of [0, 1]) {
    const south = [3, 6.4, 11.6, 17, 21.4];
    const north = [8, 12, 16, 20.5];
    wall(
      s,
      `Outside wall south, level ${s}`,
      'x',
      0,
      -0.15,
      W + 0.15,
      0.3,
      south.map((x) => pane(x, 1.8)),
      outer,
    );
    south.forEach((x) => window(s, 'x', 0, x, 1.8));
    wall(
      s,
      `Outside wall north, level ${s}`,
      'x',
      D,
      -0.15,
      W + 0.15,
      0.3,
      north.map((x) => pane(x, 1.8)),
      outer,
    );
    north.forEach((x) => window(s, 'x', D, x, 1.8));
    wall(s, `Outside wall west, level ${s}`, 'y', 0, 0.15, D - 0.15, 0.3, [], outer);
    wall(
      s,
      `Outside wall east, level ${s}`,
      'y',
      W,
      0.15,
      D - 0.15,
      0.3,
      s ? [pane(7.3, 1.6)] : [hole(7.3, 2.2, 2.5)],
      outer,
    );
  }
  door(0, 'Delivery door', 'y', W, 7.3, 2.2, 2.5, { isExternal: true });
  window(1, 'y', W, 7.3, 1.6);

  /* The corridor runs from the lift to the delivery door, 2.4 m wide. */
  const lowY = 6.05; // middle of the corridor's south wall
  const highY = 8.6; // and of its north wall
  const inner = 0.1;

  /* Ground floor. */
  wall(
    0,
    'Partition, plant room to corridor',
    'x',
    lowY,
    0.15,
    7.95,
    inner,
    [hole(5.6, 1.2, 2.4)],
    light,
  );
  door(0, 'Plant room door', 'x', lowY, 5.6, 1.2, 2.4);
  wall(
    0,
    'Partition, scanner room to corridor',
    'x',
    lowY,
    8.05,
    14.95,
    inner,
    [hole(11.4, 1.81, 2.4)],
    light,
  );
  door(0, 'Scanner room door', 'x', lowY, 11.4, 1.81, 2.4);
  wall(
    0,
    'Partition, store and office to corridor',
    'x',
    lowY,
    15.05,
    W - 0.15,
    inner,
    [hole(17, 0.95, 2.1), hole(21, 0.95, 2.1)],
    light,
  );
  door(0, 'Store door', 'x', lowY, 17, 0.95, 2.1);
  door(0, 'Office door', 'x', lowY, 21, 0.95, 2.1);
  wall(0, 'Partition, plant room to scanner room', 'y', 8, 0.15, 6.1, inner, [], light);
  wall(0, 'Partition, scanner room to store', 'y', 15, 0.15, 6.1, inner, [], light);
  wall(0, 'Partition, store to office', 'y', 19, 0.15, 6, inner, [], light);
  wall(
    0,
    'Partition, ward to corridor',
    'x',
    highY,
    5.35,
    W - 0.15,
    inner,
    [hole(9, 1.2, 2.1), hole(15, 1.2, 2.1), hole(20.5, 0.95, 2.1)],
    light,
  );
  door(0, 'Ward 1 door', 'x', highY, 9, 1.2, 2.1);
  door(0, 'Ward 2 door', 'x', highY, 15, 1.2, 2.1);
  door(0, 'Laboratory door', 'x', highY, 20.5, 0.95, 2.1);
  wall(0, 'Partition, ward 1 to ward 2', 'y', 12, 8.65, D - 0.15, inner, [], light);
  wall(0, 'Partition, ward 2 to laboratory', 'y', 18, 8.65, D - 0.15, inner, [], light);

  /* First floor. */
  wall(
    1,
    'Partition, server room to corridor',
    'x',
    lowY,
    0.15,
    9.95,
    inner,
    [hole(7, 0.95, 2.3)],
    light,
  );
  door(1, 'Server room door', 'x', lowY, 7, 0.95, 2.3);
  wall(
    1,
    'Partition, offices to corridor',
    'x',
    lowY,
    10.05,
    W - 0.15,
    inner,
    [hole(13, 0.95, 2.1), hole(20, 0.95, 2.1)],
    light,
  );
  door(1, 'Open office door', 'x', lowY, 13, 0.95, 2.1);
  door(1, 'Meeting room door', 'x', lowY, 20, 0.95, 2.1);
  wall(1, 'Partition, server room to open office', 'y', 10, 0.15, 6.1, inner, [], light);
  wall(1, 'Partition, open office to meeting room', 'y', 17, 0.15, 6, inner, [], light);
  wall(
    1,
    'Partition, north rooms to corridor',
    'x',
    highY,
    5.35,
    W - 0.15,
    inner,
    [hole(9, 0.95, 2.1), hole(18, 0.95, 2.1)],
    light,
  );
  door(1, 'Archive door', 'x', highY, 9, 0.95, 2.1);
  door(1, 'Workshop door', 'x', highY, 18, 0.95, 2.1);
  wall(1, 'Partition, archive to workshop', 'y', 14, 8.65, D - 0.15, inner, [], light);

  /* The core: a lift and a stair, in walls that carry load. */
  for (const s of [0, 1]) {
    wall(
      s,
      `Core wall, lift and stair front, level ${s}`,
      'x',
      highY + 0.05,
      0.15,
      5.35,
      0.2,
      [hole(1.3, 1.1, 2.3), hole(3.9, 1, 2.1)],
      core,
    );
    door(s, `Lift door, level ${s}`, 'x', highY + 0.05, 1.3, 1.1, 2.3);
    door(s, `Stair door, level ${s}`, 'x', highY + 0.05, 3.9, 1, 2.1);
    wall(s, `Core wall, lift to stair, level ${s}`, 'y', 2.55, 8.75, D - 0.15, 0.2, [], core);
    wall(s, `Core wall, stair to rooms, level ${s}`, 'y', 5.25, 8.75, D - 0.15, 0.2, [], core);
    wall(s, `Core wall, back of lift, level ${s}`, 'x', 11.75, 0.15, 2.45, 0.2, [], core);
  }
  const car: Box[] = [
    [0.45, 8.85, 0, 2.15, 11.35, 0.02],
    [0.45, 8.85, 2.45, 2.15, 11.35, 2.5],
    [0.45, 11.3, 0.02, 2.15, 11.35, 2.45],
    [0.45, 8.85, 0.02, 0.5, 11.3, 2.45],
    [2.1, 8.85, 0.02, 2.15, 11.3, 2.45],
  ];
  add('IfcTransportElement', 'Bed lift', 0, car, COLOR.steel, {}, 'ELEVATOR');
  const flight = (x0: number, up: boolean, z: number): Box[] =>
    Array.from({ length: 10 }, (_, i): Box => {
      const y = up ? 9.6 + i * 0.28 : 12.4 - i * 0.28;
      return [
        x0,
        up ? y : y - 0.28,
        z + i * 0.19,
        x0 + 1.15,
        up ? y + 0.28 : y,
        z + (i + 1) * 0.19,
      ];
    });
  add('IfcStairFlight', 'Stair, lower flight', 0, flight(2.7, true, 0), COLOR.slab, {}, 'STRAIGHT');
  add(
    'IfcSlab',
    'Stair landing',
    0,
    [[2.65, 12.4, 1.75, 5.15, 13.85, 1.9]],
    COLOR.slab,
    core,
    'LANDING',
  );
  add(
    'IfcStairFlight',
    'Stair, upper flight',
    0,
    flight(3.95, false, 1.9),
    COLOR.slab,
    {},
    'STRAIGHT',
  );

  /* Overhead: suspended ceilings in the corridors and a duct that hangs lower. */
  add(
    'IfcCovering',
    'Corridor ceiling, level 0',
    0,
    [[0.15, 6.1, 2.8, W - 0.15, 8.55, 2.83]],
    COLOR.light,
    {},
    'CEILING',
  );
  add(
    'IfcCovering',
    'Corridor ceiling, level 1',
    1,
    [[0.15, 6.1, FLOOR + 2.7, W - 0.15, 8.55, FLOOR + 2.73]],
    COLOR.light,
    {},
    'CEILING',
  );
  add(
    'IfcDuctSegment',
    'Supply air duct over the corridor',
    0,
    [[19.2, 5.9, 2.42, 19.8, 8.7, 2.78]],
    COLOR.duct,
    {},
    'RIGIDSEGMENT',
  );

  /* What may have to move. */
  add(
    'IfcChiller',
    'Water chiller',
    0,
    [[1.2, 2, 0.1, 4.6, 3.45, 2.1]],
    COLOR.kit,
    {},
    'WATERCOOLED',
  );
  add('IfcBuildingElementProxy', 'Chiller plinth', 0, [[1.1, 1.9, 0, 4.7, 3.55, 0.1]], COLOR.slab);
  add(
    'IfcPipeSegment',
    'Chilled water pipe',
    0,
    [[1.4, 0.6, 1.5, 1.6, 2, 1.7]],
    COLOR.duct,
    {},
    'RIGIDSEGMENT',
  );
  add('IfcTank', 'Buffer tank', 0, [[6.3, 0.6, 0, 7.4, 1.7, 1.9]], COLOR.kit, {}, 'STORAGE');
  add('IfcMedicalDevice', 'MRI magnet', 0, [[10.4, 2.2, 0, 12.35, 3.9, 2.1]], COLOR.kit);
  for (let i = 0; i < 4; i++)
    add(
      'IfcElectricDistributionBoard',
      `Server rack ${i + 1}`,
      1,
      [[3 + i * 0.62, 1.9, FLOOR, 3.6 + i * 0.62, 3.1, FLOOR + 2]],
      COLOR.kit,
    );
  for (const x of [6.2, 9.6])
    add(
      'IfcFurniture',
      'Hospital bed',
      0,
      [[x, 11.6, 0.3, x + 1, 13.75, 0.9]],
      COLOR.light,
      {},
      'BED',
    );
  add(
    'IfcFurniture',
    'Hospital bed',
    0,
    [[13.2, 11.6, 0.3, 14.2, 13.75, 0.9]],
    COLOR.light,
    {},
    'BED',
  );
  for (const x of [11, 13.4])
    add(
      'IfcFurniture',
      'Desk',
      1,
      [[x, 1, FLOOR + 0.7, x + 1.6, 1.8, FLOOR + 0.74]],
      COLOR.light,
      {},
      'DESK',
    );

  const room = (
    storey: number,
    name: string,
    longName: string,
    x0: number,
    y0: number,
    x1: number,
    y1: number,
  ) => ({
    guid: guidOf(n++),
    name,
    longName,
    storey,
    box: [x0, y0, storey * FLOOR, x1, y1, storey * FLOOR + HEAD] as Box,
  });
  return {
    storeys: ['Ground floor', 'First floor', 'Roof'].map((name, i) => ({
      guid: guidOf(n++),
      name,
      z: i * FLOOR,
    })),
    rooms: [
      room(0, '0.01', 'Plant room', 0.15, 0.15, 7.95, 6),
      room(0, '0.02', 'Scanner room', 8.05, 0.15, 14.95, 6),
      room(0, '0.03', 'Store', 15.05, 0.15, 18.95, 6),
      room(0, '0.04', 'Office', 19.05, 0.15, 23.85, 6),
      room(0, '0.05', 'Corridor', 0.15, 6.1, 23.85, 8.55),
      room(0, '0.06', 'Ward 1', 5.35, 8.65, 11.95, 13.85),
      room(0, '0.07', 'Ward 2', 12.05, 8.65, 17.95, 13.85),
      room(0, '0.08', 'Laboratory', 18.05, 8.65, 23.85, 13.85),
      room(1, '1.01', 'Server room', 0.15, 0.15, 9.95, 6),
      room(1, '1.02', 'Open office', 10.05, 0.15, 16.95, 6),
      room(1, '1.03', 'Meeting room', 17.05, 0.15, 23.85, 6),
      room(1, '1.04', 'Corridor', 0.15, 6.1, 23.85, 8.55),
      room(1, '1.05', 'Archive', 5.35, 8.65, 13.95, 13.85),
      room(1, '1.06', 'Workshop', 14.05, 8.65, 23.85, 13.85),
    ],
    parts,
  };
}

/** The twelve triangles of a box, facing out. */
const FACES = [
  0, 2, 1, 0, 3, 2, 4, 5, 6, 4, 6, 7, 0, 1, 5, 0, 5, 4, 1, 2, 6, 1, 6, 5, 2, 3, 7, 2, 7, 6, 3, 0, 4,
  3, 4, 7,
];

export const SAMPLE_NAME = 'Sample clinic';

/** The clinic as a model, or any other design made of boxes. */
export function sampleModel(d: Design = design()): SpatialModel {
  const b = new ModelBuilder();
  const elements = d.parts.map((p, i) => {
    const firstTriangle = b.triangles;
    for (const [x0, y0, z0, x1, y1, z1] of p.boxes)
      b.add(
        i,
        [
          x0,
          y0,
          z0,
          x1,
          y0,
          z0,
          x1,
          y1,
          z0,
          x0,
          y1,
          z0,
          x0,
          y0,
          z1,
          x1,
          y0,
          z1,
          x1,
          y1,
          z1,
          x0,
          y1,
          z1,
        ],
        FACES,
        p.color,
      );
    return {
      expressId: i,
      guid: p.guid,
      ifcClass: p.ifcClass,
      name: p.name,
      typeName: '',
      predefinedType: p.predefinedType,
      tag: '',
      path: [
        { ifcClass: 'IfcBuilding', name: SAMPLE_NAME },
        { ifcClass: 'IfcBuildingStorey', name: d.storeys[p.storey].name },
      ],
      storey: p.storey,
      terrain: false,
      firstTriangle,
      triangleCount: b.triangles - firstTriangle,
      facts: p.facts,
    };
  });
  return b.finish({
    name: SAMPLE_NAME,
    format: 'sample',
    schema: 'IFC4',
    elements,
    storeys: d.storeys.map((s, i) => ({ expressId: i, guid: s.guid, name: s.name, z: s.z })),
    spaces: d.rooms.map((r, i) => {
      const [x0, y0, zMin, x1, y1, zMax] = r.box;
      return {
        expressId: i,
        guid: r.guid,
        name: r.name,
        longName: r.longName,
        storey: r.storey,
        footprint: new Float32Array([x0, y0, x1, y0, x1, y1, x0, y0, x1, y1, x0, y1]),
        zMin,
        zMax,
      };
    }),
  });
}

export const centreOf = (b: Box): Vec3 => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
