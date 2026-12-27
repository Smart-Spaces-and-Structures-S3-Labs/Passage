/** The building in 3D, cut above the load, with the load and the way it takes. */
import type { Spatial } from '../spatial/types.ts';
import { createView } from '../spatial/view.ts';
import { corners } from './plan.ts';
import type { Pose } from './search.ts';
import { walk, type Item } from './solve.ts';

export interface Way3D {
  route: readonly Pose[];
  item: Item;
  /** Height of the underside of the load. */
  z: number;
  /** The element that moves: it is drawn as the load instead. */
  chosen: number;
  /** Elements that come out first. */
  away: readonly number[];
}

export async function show3d(host: HTMLElement, source: Spatial) {
  const view = await createView(host, { label: 'The building in 3D, cut open above the load' });
  const { THREE, scene } = view;
  if (source.kind === 'model') view.setModel(source);
  else view.setScan(source);
  view.fit(source.bounds, { from: [-0.5, -1, 1.1] });

  const paint = new THREE.MeshLambertMaterial({ color: 0xe8571e });
  const trail = new THREE.MeshBasicMaterial({
    color: 0xe8571e,
    transparent: true,
    opacity: 0.28,
    side: THREE.DoubleSide,
    depthWrite: false,
  });
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), paint);
  box.visible = false;
  let ground: InstanceType<typeof THREE.Mesh> | null = null;
  scene.add(box);
  let way: Way3D | null = null;

  return {
    cut(z: number) {
      view.setClip(Number.isFinite(z) ? { normal: [0, 0, -1], point: [0, 0, z] } : null);
    },
    route(next: Way3D | null) {
      way = next;
      if (ground) {
        scene.remove(ground);
        ground.geometry.dispose();
        ground = null;
      }
      box.visible = !!next;
      if (source.kind === 'model')
        view.setHidden(new Set(next ? [next.chosen, ...next.away].filter((i) => i >= 0) : []));
      if (next) {
        const { length, width, height } = next.item;
        const a = Math.max(length, width) / 2;
        const b = Math.min(length, width) / 2;
        box.scale.set(a * 2, b * 2, height);
        if (next.route.length > 1) {
          // The floor that the load passes over, as one flat outline per step.
          const at: number[] = [];
          let k = 0;
          for (const p of walk(next.route, 0.12)) {
            const q = corners({ ...p, a, b });
            const z = next.z + 0.02 + (k++ % 40) * 1e-4;
            for (const i of [0, 1, 2, 0, 2, 3]) at.push(q[i * 2], q[i * 2 + 1], z);
          }
          const g = new THREE.BufferGeometry();
          g.setAttribute('position', new THREE.Float32BufferAttribute(at, 3));
          trail.opacity = 0.05;
          ground = new THREE.Mesh(g, trail);
          scene.add(ground);
        }
      }
      view.redraw();
    },
    load(p: Pose) {
      if (!way) return;
      box.position.set(p.x, p.y, way.z + way.item.height / 2);
      box.rotation.set(0, 0, p.r);
      view.redraw();
    },
    close() {
      paint.dispose();
      trail.dispose();
      view.dispose();
      host.replaceChildren();
    },
  };
}
