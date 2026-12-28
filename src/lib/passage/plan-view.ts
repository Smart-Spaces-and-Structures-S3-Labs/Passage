/** The plan drawing on the page: a canvas that the visitor can move, zoom and point at. */
import type { SpatialElement, Space } from '../spatial/types.ts';
import type { Frame } from './field.ts';
import type { Rect } from './plan.ts';
import { corners } from './plan.ts';
import type { Reach } from './rooms.ts';
import type { Pose } from './search.ts';
import type { Section } from './section.ts';
import { walk } from './solve.ts';

export interface PlanMark {
  x: number;
  y: number;
  label: string;
  /** Whether it stops the load. */
  bad: boolean;
}

export interface PlanScene {
  extent: Frame;
  section: Section | null;
  elements: readonly SpatialElement[];
  spaces: readonly Space[];
  doors: readonly Rect[];
  lifts: readonly { rect: Rect; name: string }[];
  /** The element that moves, drawn in the accent colour where it stands. */
  chosen: number;
  route: readonly Pose[];
  /** Half length and half width of the load, without clearance. */
  load: { a: number; b: number } | null;
  /** Position along the route, 0 to 1. */
  at: number;
  marks: readonly PlanMark[];
  openings: readonly Rect[];
  /** The two ends that the visitor set. */
  from: { x: number; y: number } | null;
  to: { x: number; y: number } | null;
  reach: Reach | null;
  /** Width in metres that the load needs, for colouring `reach`. */
  need: number;
}

export interface PlanView {
  set(next: Partial<PlanScene>): void;
  fit(around?: Frame): void;
  zoom(by: number): void;
  pan(dx: number, dy: number): void;
  /** A PNG of the drawing on white, for the report. */
  picture(width: number, height: number): string;
  /** `keys` is true when the place was chosen by keyboard. */
  onPick: ((x: number, y: number, keys: boolean) => void) | null;
}

interface Look {
  ink: string;
  soft: string;
  faint: string;
  rule: string;
  paper: string;
  well: string;
  signal: string;
  fill: string;
  blue: string;
  good: string;
}

const PRINT: Look = {
  ink: '#15171a',
  soft: '#4f5459',
  faint: '#85857e',
  rule: '#cfcfc9',
  paper: '#ffffff',
  well: '#f1f0ec',
  signal: '#b93d0b',
  fill: '#e8571e',
  blue: '#1e4a8a',
  good: '#3f6b5e',
};

export function createPlan(host: HTMLElement, canvas: HTMLCanvasElement): PlanView {
  const ctx = canvas.getContext('2d')!;
  // Set here and not in the page, because the keys only work with this code.
  host.tabIndex = 0;
  host.setAttribute('role', 'group');
  host.setAttribute(
    'aria-label',
    'Plan of the level. Arrow keys move it under the cross in the middle, plus and minus zoom, Enter chooses what is under the cross.',
  );
  canvas.setAttribute('role', 'img');
  canvas.setAttribute('aria-label', 'Plan drawing');
  let scene: PlanScene = {
    extent: { x0: 0, y0: 0, x1: 10, y1: 10 },
    section: null,
    elements: [],
    spaces: [],
    doors: [],
    lifts: [],
    chosen: -1,
    route: [],
    load: null,
    at: 0,
    marks: [],
    openings: [],
    from: null,
    to: null,
    reach: null,
    need: 0,
  };
  // The middle of the picture in metres, and pixels per metre.
  let cx = 5;
  let cy = 5;
  let scale = 20;
  let frame = 0;
  let heat: HTMLCanvasElement | null = null;

  const probe = document.createElement('i');
  probe.hidden = true;
  host.append(probe);
  const look = (): Look => {
    const read = (name: string) => {
      probe.style.color = `var(${name})`;
      return getComputedStyle(probe).color;
    };
    return {
      ink: read('--c-fg'),
      soft: read('--c-fg-2'),
      faint: read('--c-rule-strong'),
      rule: read('--c-rule'),
      paper: read('--c-surface'),
      well: read('--c-surface-2'),
      signal: read('--c-signal'),
      fill: read('--c-signal-fill'),
      blue: read('--c-blueprint'),
      good: read('--c-patina'),
    };
  };

  const redraw = () => {
    frame ||= requestAnimationFrame(() => {
      frame = 0;
      const ratio = Math.min(devicePixelRatio, 2);
      paint(ctx, host.clientWidth, host.clientHeight, ratio, look(), { cx, cy, scale });
    });
  };
  new ResizeObserver(() => {
    const ratio = Math.min(devicePixelRatio, 2);
    canvas.width = Math.max(1, Math.round(host.clientWidth * ratio));
    canvas.height = Math.max(1, Math.round(host.clientHeight * ratio));
    redraw();
  }).observe(host);
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    heat = null;
    redraw();
  });
  addEventListener('s3:themechange', () => {
    heat = null;
    redraw();
  });

  const framing = (f: Frame, w: number, h: number) => ({
    cx: (f.x0 + f.x1) / 2,
    cy: (f.y0 + f.y1) / 2,
    scale: Math.min(w / (f.x1 - f.x0 + 1.5), h / (f.y1 - f.y0 + 1.5)),
  });

  function paint(
    c: CanvasRenderingContext2D,
    w: number,
    h: number,
    ratio: number,
    k: Look,
    v: { cx: number; cy: number; scale: number },
  ) {
    const X = (x: number) => (x - v.cx) * v.scale + w / 2;
    const Y = (y: number) => h / 2 - (y - v.cy) * v.scale;
    const outline = (q: ArrayLike<number>, close = true) => {
      c.moveTo(X(q[0]), Y(q[1]));
      for (let i = 2; i < q.length; i += 2) c.lineTo(X(q[i]), Y(q[i + 1]));
      if (close) c.closePath();
    };
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.fillStyle = k.paper;
    c.fillRect(0, 0, w, h);
    c.lineJoin = 'round';
    const s = scene;
    const level = s.section?.level ?? -1;

    if (s.reach) {
      const f = s.reach.field;
      heat ??= heatmap(s.reach, s.need, k);
      c.imageSmoothingEnabled = false;
      c.globalAlpha = 0.45;
      c.drawImage(
        heat,
        X(f.x0),
        Y(f.y0 + f.rows * f.cell),
        f.cols * f.cell * v.scale,
        f.rows * f.cell * v.scale,
      );
      c.globalAlpha = 1;
    }

    /* Low things, then what the cut goes through. */
    c.lineWidth = 1;
    if (s.section) {
      for (const b of s.section.below) {
        if (b.element === s.chosen) continue;
        c.beginPath();
        outline(b.points);
        c.setLineDash(b.furniture ? [3, 3] : []);
        c.strokeStyle = k.faint;
        c.stroke();
      }
      c.setLineDash([]);
      for (const e of s.section.cut) {
        if (e.element === s.chosen) continue;
        const kind = s.elements[e.element]?.ifcClass ?? '';
        const solid = /Wall|Column|Mesh|Beam|Slab|Stair|Footing|Proxy/i.test(kind);
        c.beginPath();
        for (const l of e.loops) outline(l);
        c.fillStyle = solid ? k.soft : /Window|Plate|Curtain/i.test(kind) ? k.well : k.faint;
        c.fill('evenodd');
        c.strokeStyle = solid ? k.soft : k.faint;
        c.lineWidth = 0.75;
        c.stroke();
      }
      const p = s.section.points;
      if (p) {
        c.fillStyle = k.soft;
        const d = Math.max(1, 0.03 * v.scale);
        for (let i = 0; i < p.length; i += 2)
          c.fillRect(X(p[i]) - d / 2, Y(p[i + 1]) - d / 2, d, d);
      }
    }

    c.lineWidth = 1;
    c.strokeStyle = k.blue;
    for (const l of s.lifts) {
      const q = corners(l.rect);
      c.beginPath();
      outline(q);
      c.moveTo(X(q[0]), Y(q[1]));
      c.lineTo(X(q[4]), Y(q[5]));
      c.moveTo(X(q[2]), Y(q[3]));
      c.lineTo(X(q[6]), Y(q[7]));
      c.stroke();
    }

    /* Room names, where they fit: in the middle, or above or below what stands there. */
    const busy: Frame[] = [];
    const occupy = (q: ArrayLike<number>) => {
      const f = { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity };
      for (let i = 0; i < q.length; i += 2) {
        f.x0 = Math.min(f.x0, X(q[i]));
        f.x1 = Math.max(f.x1, X(q[i]));
        f.y0 = Math.min(f.y0, Y(q[i + 1]));
        f.y1 = Math.max(f.y1, Y(q[i + 1]));
      }
      busy.push(f);
    };
    for (const b of s.section?.below ?? []) if (b.element !== s.chosen) occupy(b.points);
    for (const e of s.section?.cut ?? [])
      if (!/Wall|Slab|Curtain/i.test(s.elements[e.element]?.ifcClass ?? ''))
        for (const l of e.loops) occupy(l);
    if (s.load && s.route.length)
      occupy(corners({ ...poseAt(s.route, s.at), a: s.load.a, b: s.load.b }));
    const clearOf = (x: number, y: number, half: number) =>
      !busy.some((f) => x - half < f.x1 && x + half > f.x0 && y - 9 < f.y1 && y + 9 > f.y0);
    c.textAlign = 'center';
    c.textBaseline = 'middle';
    c.fillStyle = k.soft;
    c.font = '12px "Archivo Variable", Archivo, system-ui, sans-serif';
    for (const r of s.spaces) {
      if (r.storey !== level) continue;
      const m = middle(r.footprint);
      const name = r.longName || r.name;
      const wide = c.measureText(name).width;
      const tall = m.h * v.scale;
      if (wide > m.w * v.scale - 8 || tall < 20) continue;
      const y = [0, 0.15, -0.15, 0.3, -0.3, 0.4, -0.4]
        .map((d) => Y(m.y) + d * tall)
        .find((at) => clearOf(X(m.x), at, wide / 2 + 3));
      if (y !== undefined) c.fillText(name, X(m.x), y);
    }

    /* The way the load takes. */
    if (s.load && s.route.length) {
      const { a, b } = s.load;
      if (s.route.length > 1) {
        c.beginPath();
        for (const p of walk(s.route, 0.06)) outline(corners({ ...p, a, b }));
        c.fillStyle = k.fill;
        c.globalAlpha = 0.16;
        c.fill('nonzero');
        c.globalAlpha = 1;
        c.beginPath();
        s.route.forEach((p, i) => (i ? c.lineTo(X(p.x), Y(p.y)) : c.moveTo(X(p.x), Y(p.y))));
        c.strokeStyle = k.signal;
        c.lineWidth = 1.5;
        c.setLineDash([6, 4]);
        c.stroke();
        c.setLineDash([]);
      }
      const p = poseAt(s.route, s.at);
      c.beginPath();
      outline(corners({ ...p, a, b }));
      c.fillStyle = k.paper;
      c.globalAlpha = 0.75;
      c.fill();
      c.globalAlpha = 1;
      c.strokeStyle = k.signal;
      c.lineWidth = 2;
      c.stroke();
    }

    c.setLineDash([]);
    for (const o of s.openings) {
      c.beginPath();
      outline(corners({ ...o, b: Math.max(o.b, 0.12) }));
      c.fillStyle = k.fill;
      c.fill();
    }

    const flag = (p: { x: number; y: number } | null, text: string) => {
      if (!p) return;
      c.beginPath();
      c.arc(X(p.x), Y(p.y), 5, 0, 7);
      c.fillStyle = k.blue;
      c.fill();
      c.textAlign = 'left';
      c.fillText(text, X(p.x) + 9, Y(p.y));
    };
    flag(s.from, 'From');
    flag(s.to, 'To');

    c.textAlign = 'center';
    c.font = '600 12px "JetBrains Mono Variable", ui-monospace, monospace';
    for (const m of [...s.marks].reverse()) {
      c.beginPath();
      c.arc(X(m.x), Y(m.y), 10, 0, 7);
      c.fillStyle = m.bad ? k.signal : k.paper;
      c.fill();
      c.strokeStyle = m.bad ? k.signal : k.ink;
      c.lineWidth = 1.25;
      c.stroke();
      c.fillStyle = m.bad ? k.paper : k.ink;
      c.fillText(m.label, X(m.x), Y(m.y) + 0.5);
    }

    /* A scale bar of a round length. */
    const long = [0.5, 1, 2, 5, 10, 20, 50, 100].find((m) => m * v.scale > 56) ?? 100;
    c.strokeStyle = k.ink;
    c.fillStyle = k.ink;
    c.lineWidth = 1.5;
    c.beginPath();
    c.moveTo(12, h - 20);
    c.lineTo(12, h - 14);
    c.lineTo(12 + long * v.scale, h - 14);
    c.lineTo(12 + long * v.scale, h - 20);
    c.stroke();
    c.textAlign = 'left';
    c.font = '12px "JetBrains Mono Variable", ui-monospace, monospace';
    c.fillText(`${long} m`, 12, h - 30);
  }

  const zoom = (by: number, px = host.clientWidth / 2, py = host.clientHeight / 2) => {
    const next = Math.max(2, Math.min(600, scale * by));
    const dx = px - host.clientWidth / 2;
    const dy = host.clientHeight / 2 - py;
    cx += dx / scale - dx / next;
    cy += dy / scale - dy / next;
    scale = next;
    redraw();
  };
  const pan = (dx: number, dy: number) => {
    cx -= dx / scale;
    cy += dy / scale;
    redraw();
  };

  /* A mouse drags the drawing. On a touch screen two fingers do, so that one finger still scrolls the page. */
  const down = new Map<number, { x: number; y: number }>();
  let moved = 0;
  canvas.addEventListener('pointerdown', (e) => {
    if (!down.size) moved = 0;
    down.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
    if (e.pointerType === 'mouse') canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener('pointermove', (e) => {
    const p = down.get(e.pointerId);
    if (!p) return;
    const now = { x: e.offsetX, y: e.offsetY };
    moved += Math.hypot(now.x - p.x, now.y - p.y);
    if (down.size === 2) {
      const [i, j] = [...down.values()];
      const before = Math.hypot(i.x - j.x, i.y - j.y);
      const mid = { x: (i.x + j.x) / 2, y: (i.y + j.y) / 2 };
      Object.assign(p, now);
      const after = Math.hypot(i.x - j.x, i.y - j.y);
      pan((i.x + j.x) / 2 - mid.x, (i.y + j.y) / 2 - mid.y);
      if (before > 10) zoom(after / before, mid.x, mid.y);
    } else if (e.pointerType === 'mouse') {
      pan(now.x - p.x, now.y - p.y);
      Object.assign(p, now);
    }
  });
  canvas.addEventListener('pointerup', (e) => {
    const single = down.size === 1;
    down.delete(e.pointerId);
    if (single && moved < 6)
      view.onPick?.(
        cx + (e.offsetX - host.clientWidth / 2) / scale,
        cy + (host.clientHeight / 2 - e.offsetY) / scale,
        false,
      );
  });
  for (const t of ['pointercancel', 'lostpointercapture'] as const)
    canvas.addEventListener(t, (e) => down.delete(e.pointerId));
  // The wheel scrolls the page, unless a key says that the drawing is meant. A trackpad pinch sends that key too.
  canvas.addEventListener(
    'wheel',
    (e) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      zoom(Math.exp(-e.deltaY * 0.005), e.offsetX, e.offsetY);
    },
    { passive: false },
  );
  host.addEventListener('keydown', (e) => {
    // The buttons and fields around the drawing have keys of their own.
    if (e.target !== host) return;
    const step = e.shiftKey ? 8 : 40;
    const act: Record<string, () => void> = {
      ArrowLeft: () => pan(step, 0),
      ArrowRight: () => pan(-step, 0),
      ArrowUp: () => pan(0, step),
      ArrowDown: () => pan(0, -step),
      '+': () => zoom(1.3),
      '=': () => zoom(1.3),
      '-': () => zoom(1 / 1.3),
      Enter: () => view.onPick?.(cx, cy, true),
    };
    if (e.ctrlKey || e.metaKey || e.altKey || !act[e.key]) return;
    e.preventDefault();
    act[e.key]();
  });

  const view: PlanView = {
    set(next) {
      if ('reach' in next || 'need' in next) heat = null;
      scene = { ...scene, ...next };
      redraw();
    },
    fit(around = scene.extent) {
      ({ cx, cy, scale } = framing(around, host.clientWidth || 600, host.clientHeight || 400));
      redraw();
    },
    zoom: (by) => zoom(by),
    pan,
    picture(width, height) {
      const c = document.createElement('canvas');
      c.width = width * 2;
      c.height = height * 2;
      heat = null;
      paint(c.getContext('2d')!, width, height, 2, PRINT, framing(scene.extent, width, height));
      heat = null;
      return c.toDataURL('image/png');
    },
    onPick: null,
  };
  return view;
}

/** Where the load is after a share of the route. */
export function poseAt(route: readonly Pose[], share: number): Pose {
  const list = [...walk(route, 0.05)];
  return list[Math.min(list.length - 1, Math.round(share * (list.length - 1)))];
}

function middle(f: Float32Array) {
  let area = 0;
  let x = 0;
  let y = 0;
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (let i = 0; i < f.length; i += 6) {
    const a = Math.abs(
      (f[i + 2] - f[i]) * (f[i + 5] - f[i + 1]) - (f[i + 4] - f[i]) * (f[i + 3] - f[i + 1]),
    );
    area += a;
    x += (a * (f[i] + f[i + 2] + f[i + 4])) / 3;
    y += (a * (f[i + 1] + f[i + 3] + f[i + 5])) / 3;
    for (let k = 0; k < 6; k += 2) {
      x0 = Math.min(x0, f[i + k]);
      x1 = Math.max(x1, f[i + k]);
      y0 = Math.min(y0, f[i + k + 1]);
      y1 = Math.max(y1, f[i + k + 1]);
    }
  }
  return { x: x / (area || 1), y: y / (area || 1), w: x1 - x0, h: y1 - y0 };
}
export const middleOf = middle;

/** Places that the load can't be too wide for are green, the rest amber to red; nothing where nothing gets to. */
function heatmap({ field, width }: Reach, need: number, k: Look): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = field.cols;
  c.height = field.rows;
  const ctx = c.getContext('2d', { willReadFrequently: true })!;
  const rgb = (colour: string) => {
    ctx.fillStyle = colour;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data;
  };
  const good = rgb(k.good);
  const bad = rgb(k.fill);
  ctx.clearRect(0, 0, 1, 1);
  const img = ctx.createImageData(field.cols, field.rows);
  for (let i = 0; i < width.length; i++) {
    if (!width[i]) continue;
    const x = i % field.cols;
    const y = field.rows - 1 - (i - x) / field.cols;
    const o = (x + y * field.cols) * 4;
    img.data.set(width[i] >= need ? good : bad, o);
    img.data[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
