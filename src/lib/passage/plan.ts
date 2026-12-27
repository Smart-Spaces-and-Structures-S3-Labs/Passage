/** Small pieces of plan geometry: hulls, best-fitting rectangles and polygon clipping. */

export interface Rect {
  x: number;
  y: number;
  /** Direction of the long side, in radians. */
  r: number;
  /** Half length and half width. */
  a: number;
  b: number;
}

/** Convex hull of xy pairs, anticlockwise. */
export function hull(points: ArrayLike<number>): number[] {
  const n = points.length / 2;
  const order = Array.from({ length: n }, (_, i) => i).sort(
    (i, j) => points[i * 2] - points[j * 2] || points[i * 2 + 1] - points[j * 2 + 1],
  );
  const half = (list: number[]) => {
    const out: number[] = [];
    for (const i of list) {
      const x = points[i * 2];
      const y = points[i * 2 + 1];
      while (out.length >= 4) {
        const m = out.length;
        const turn =
          (out[m - 2] - out[m - 4]) * (y - out[m - 3]) -
          (out[m - 1] - out[m - 3]) * (x - out[m - 4]);
        if (turn > 1e-12) break;
        out.length -= 2;
      }
      out.push(x, y);
    }
    out.length -= 2;
    return out;
  };
  if (n < 3) return Array.from(points);
  return [...half(order), ...half(order.reverse())];
}

/** The rectangle of least area around some points. */
export function rectangle(points: ArrayLike<number>): Rect {
  const h = hull(points);
  const n = h.length / 2;
  let best: Rect = { x: h[0] ?? 0, y: h[1] ?? 0, r: 0, a: 0, b: 0 };
  let least = Infinity;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const dx = h[j * 2] - h[i * 2];
    const dy = h[j * 2 + 1] - h[i * 2 + 1];
    const l = Math.hypot(dx, dy);
    if (l < 1e-6) continue;
    const c = dx / l;
    const s = dy / l;
    let u0 = Infinity;
    let u1 = -Infinity;
    let v0 = Infinity;
    let v1 = -Infinity;
    for (let k = 0; k < n; k++) {
      const u = c * h[k * 2] + s * h[k * 2 + 1];
      const v = c * h[k * 2 + 1] - s * h[k * 2];
      u0 = Math.min(u0, u);
      u1 = Math.max(u1, u);
      v0 = Math.min(v0, v);
      v1 = Math.max(v1, v);
    }
    const area = (u1 - u0) * (v1 - v0);
    if (area > least - 1e-9) continue;
    least = area;
    const u = (u0 + u1) / 2;
    const v = (v0 + v1) / 2;
    const a = (u1 - u0) / 2;
    const b = (v1 - v0) / 2;
    const r = Math.atan2(s, c);
    best = {
      x: c * u - s * v,
      y: s * u + c * v,
      r: a >= b ? r : r + Math.PI / 2,
      a: Math.max(a, b),
      b: Math.min(a, b),
    };
  }
  best.r -= Math.PI * Math.floor(best.r / Math.PI);
  return best;
}

/** The corners of a rectangle, as xy pairs. */
export function corners({ x, y, r, a, b }: Rect): number[] {
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [
    [a, b],
    [-a, b],
    [-a, -b],
    [a, -b],
  ].flatMap(([u, v]) => [x + c * u - s * v, y + s * u + c * v]);
}

/** How far a rectangle at pose p stays inside `outer` on every side; negative when it sticks out. */
export function inside(outer: Rect, x: number, y: number, r: number, a: number, b: number): number {
  const c = Math.cos(outer.r);
  const s = Math.sin(outer.r);
  const u = c * (x - outer.x) + s * (y - outer.y);
  const v = c * (y - outer.y) - s * (x - outer.x);
  const dc = Math.abs(Math.cos(r - outer.r));
  const ds = Math.abs(Math.sin(r - outer.r));
  // Growing the box by m on every side pushes its corners out by m(dc + ds) along each axis.
  return (
    Math.min(outer.a - Math.abs(u) - a * dc - b * ds, outer.b - Math.abs(v) - a * ds - b * dc) /
    (dc + ds)
  );
}

/** The part of a triangle between two heights, as xyz corners; empty when there is none. */
export function between(t: readonly number[], low: number, high: number): number[] {
  return cut(cut(t, low, 1), high, -1);
}

function cut(p: readonly number[], z: number, side: 1 | -1): number[] {
  const out: number[] = [];
  const n = p.length / 3;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const d = (p[i * 3 + 2] - z) * side;
    const e = (p[j * 3 + 2] - z) * side;
    if (d >= 0) out.push(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]);
    if (d >= 0 !== e >= 0) {
      const s = d / (d - e);
      for (let k = 0; k < 3; k++)
        out.push(k === 2 ? z : p[i * 3 + k] + (p[j * 3 + k] - p[i * 3 + k]) * s);
    }
  }
  return out;
}

/** `t` is three xy pairs. */
export function inTriangle(t: ArrayLike<number>, x: number, y: number): boolean {
  const side = (i: number, j: number) =>
    (t[j * 2] - t[i * 2]) * (y - t[i * 2 + 1]) - (t[j * 2 + 1] - t[i * 2 + 1]) * (x - t[i * 2]);
  const p = side(0, 1);
  const q = side(1, 2);
  const r = side(2, 0);
  return (p >= 0 && q >= 0 && r >= 0) || (p <= 0 && q <= 0 && r <= 0);
}
