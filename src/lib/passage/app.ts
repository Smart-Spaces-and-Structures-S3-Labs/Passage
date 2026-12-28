/** Runs the tool on /passage/: reads the controls, asks the worker, and shows what comes back. */
import { examples, limits, presets, type Example } from '@/data/passage';
import { bcf, csv, download, type BcfTopic } from '../spatial/files.ts';
import { openSpatial } from '../spatial/open.ts';
import {
  SpatialError,
  type OpenOptions,
  type Spatial,
  type SpatialElement,
  type Unit,
  type Up,
  type Vec3,
} from '../spatial/types.ts';
import type { Building, Shaft } from './building.ts';
import { Client, Stopped } from './client.ts';
import type { OpenUp } from './opening.ts';
import type { Summary } from './passage.worker.ts';
import { createPlan, middleOf, poseAt } from './plan-view.ts';
import type { Reach, RoomReach } from './rooms.ts';
import type { Section } from './section.ts';
import type { Ask, From, Result, Rules, Tight, To } from './solve.ts';
import {
  kindOf,
  metres,
  mm,
  openingNote,
  openingText,
  ownerName,
  tightText,
  verdictText,
  type Words,
} from './tell.ts';

type Three3D = Awaited<ReturnType<(typeof import('./view3d.ts'))['show3d']>>;

const MOVABLE =
  /^Ifc(Flow(Moving|Treatment|Storage|Terminal|Controller)|EnergyConversion|Chiller|Boiler|Tank|UnitaryEquipment|AirToAir|Fan|Pump|Compressor|CoolingTower|Condenser|Evaporat|HeatExchanger|Medical|Electric|Transformer|Engine|MotorConnection|Solar|SwitchingDevice|Furni|SystemFurni|Distribution(Element|FlowElement)|BuildingElementProxy|ElementAssembly|Burner|Cooled|TubeBundle|SpaceHeater|Audio|Communications)/i;

/** What the search says about an area that needs more memory than there is (field.ts). */
const isTooLarge = (e: unknown) => e instanceof Error && e.message === 'too large';
const TOO_LARGE =
  'The area is too large to search, over a kilometre across. Check the unit of the file, or export one building.';

const OTHER = /^Ifc(Furni|SystemFurni|BuildingElementProxy)/i;

export function start(root: HTMLElement) {
  const $ = <T extends HTMLElement = HTMLElement>(name: string) =>
    root.querySelector<T>(`[data-${name}]`)!;
  const form = $<HTMLFormElement>('form');
  const equipment = $<HTMLSelectElement>('equipment');
  const fromBox = $<HTMLSelectElement>('from');
  const toBox = $<HTMLSelectElement>('to');
  const levelBox = $<HTMLSelectElement>('level');
  const go = $<HTMLButtonElement>('go');
  const stop = $<HTMLButtonElement>('stop');
  const scrub = $<HTMLInputElement>('scrub');
  const client = new Client();
  const plan = createPlan($('plan'), $<HTMLCanvasElement>('canvas'));

  let spatial: Spatial | null = null;
  let summary: Summary | null = null;
  let level = 0;
  /** Places that the visitor pointed at on the plan. */
  const spots: { from: To | null; to: To | null } = { from: null, to: null };
  let picked: { x: number; y: number; element: number } | null = null;
  let ask: Ask | null = null;
  let result: Result | null = null;
  let opened: OpenUp | null = null;
  let rooms: { levels: Reach[]; rooms: RoomReach[]; ask: Ask } | null = null;
  let view: Three3D | null = null;
  let reading: AbortController | null = null;
  /** Counts what was opened, so that only the last one says how it went. */
  let turn = 0;
  /** Whether the width of the way to every room is being worked out. */
  let reaching = false;
  /** The visitor's file that the unit boxes are about, and the one behind the building that is open. */
  let file: File | null = null;
  let source: File | null = null;
  const unitBox = $<HTMLSelectElement>('unit');
  const upBox = $<HTMLSelectElement>('up');
  const sections = new Map<number, Section>();

  /** Enough of a building for the words in tell.ts. */
  const building = () => ({ ...summary, source: spatial }) as unknown as Building;
  const elements = (): SpatialElement[] => (spatial?.kind === 'model' ? spatial.elements : []);

  const make = (tag: string, text = '', className = '') => {
    const e = document.createElement(tag);
    e.textContent = text;
    if (className) e.className = className;
    return e;
  };
  const say = (words: Words, verdict = 'none') => {
    $('verdict-title').textContent = words.title;
    $('verdict-text').textContent = words.text;
    $('answer').dataset.verdict = verdict;
  };

  /* ---- Opening a building ---- */

  /** Files of these kinds don't say their unit, so the visitor can set it. */
  const unitless = (f: File | null) => (f && /\.(obj|stl|ply)$/i.test(f.name) ? f : null);
  const askUnit = (about: File | null) => {
    file = about;
    $('unit-box').hidden = !file;
    if (file && file === source && spatial?.read) {
      unitBox.value = spatial.read.unit;
      upBox.value = spatial.read.up;
    }
  };

  async function open(load: () => Promise<Spatial>, name: string, from: File | null = null) {
    const mine = ++turn;
    client.stop();
    reading?.abort();
    clear();
    working(true);
    say({ title: `Opening ${name}…`, text: '' });
    try {
      const next = await load();
      const about = await client.call('open', next);
      if (mine !== turn) return false;
      spatial = next;
      summary = about;
      sections.clear();
      spots.from = spots.to = null;
      picked = null;
      view?.close();
      view = null;
      $('view').hidden = true;
      $('3d').setAttribute('aria-expanded', 'false');
      $('3d').textContent = 'Show it in 3D';
      $('file').textContent =
        next.kind === 'model' && next.format === 'sample'
          ? 'Sample clinic, made up for this page'
          : next.name;
      const scanned = next.kind === 'scan';
      rule('accuracy').value = scanned ? '25' : '20';
      rule('step').value = scanned ? '60' : '30';
      fillLevels();
      fillEquipment();
      fillPlaces();
      // Without a ground level there is no outside to go to.
      if (!about.levels.some((l) => l.ground)) toBox.value = 'spot';
      fillCorrections();
      const notes = [...next.warnings, ...about.warnings];
      $('warnings').replaceChildren(...notes.map((n) => make('li', n)));
      $('warnings').hidden = !notes.length;
      credit('');
      source = unitless(from);
      askUnit(source);
      plan.set({
        extent: about.extent,
        elements: elements(),
        spaces: next.kind === 'model' ? next.spaces : [],
      });
      await showLevel(startLevel());
      plan.fit();
      working(false);
      return true;
    } catch (e) {
      // Another one is being opened by now.
      if (mine !== turn) return false;
      working(false);
      const still = summary ? ` ${$('file').textContent!.trim()} is still open.` : '';
      if (e instanceof Stopped || (e instanceof DOMException && e.name === 'AbortError')) {
        askUnit(source);
        say({ title: 'Stopped', text: still.trim() || 'Open a file or an example to begin.' });
        return false;
      }
      // Another unit may help this file, so the boxes are about it now. If not, they go back to the open one.
      askUnit(unitless(from) ?? source);
      say({
        title: 'This file couldn’t be opened',
        text: `${
          e instanceof SpatialError
            ? e.message
            : isTooLarge(e)
              ? TOO_LARGE
              : 'Something went wrong while reading it. Try another file.'
        }${still}`,
      });
      return false;
    }
  }

  const read = (file: File, signal: AbortSignal, said: Pick<OpenOptions, 'unit' | 'up'> = {}) =>
    openSpatial(file, {
      ...said,
      signal,
      onProgress: (p) =>
        say({
          title: `Opening ${file.name}…`,
          text: p.ratio === null ? p.stage : `${p.stage}, ${Math.round(p.ratio * 100)}%`,
        }),
    });

  const openFile = (next: File, said?: { unit: Unit; up: Up }) => {
    const load = () => {
      reading = new AbortController();
      return read(next, reading.signal, said);
    };
    void open(load, next.name, next).then((ok) => {
      if (ok)
        say({
          title: 'The building is open',
          text:
            spatial?.kind === 'scan'
              ? 'Choose what moves. Click the plan where it stands and choose “Start here”, then where it goes and choose “End here”.'
              : 'Choose what moves, or point at it on the plan. Then find the way out.',
        });
    });
  };
  const again = () => {
    if (file) openFile(file, { unit: unitBox.value as Unit, up: upBox.value as Up });
  };

  async function openSample() {
    const ok = await open(() => client.call('sample', null), 'the sample building');
    if (!ok) return;
    const i = elements().findIndex((e) => e.name === 'Water chiller');
    equipment.value = `element:${i}`;
    await chooseEquipment();
    await solve();
  }

  const credit = (id: string) =>
    root
      .querySelectorAll<HTMLElement>('[data-credit]')
      .forEach((p) => (p.hidden = p.dataset.credit !== id));

  /** Fetches a real building from this site, and asks the first question about it. */
  async function openExample(e: Example) {
    const ok = await open(async () => {
      reading = new AbortController();
      const { signal } = reading;
      return read(await fetchExample(e, signal), signal);
    }, e.as);
    if (!ok) return;
    credit(e.id);
    const { preset, from, to } = e.move;
    equipment.value = `preset:${preset}`;
    const place = (box: HTMLSelectElement, at: typeof from) => {
      if (typeof at !== 'string') box.value = 'spot';
      else if (at === 'outside') box.value = at;
      else box.value = [...box.options].find((o) => o.text === at)?.value ?? 'spot';
    };
    if (typeof from !== 'string') spots.from = from;
    if (typeof to !== 'string') spots.to = to;
    fillPlaces();
    place(fromBox, from);
    place(toBox, to);
    await chooseEquipment();
    await showLevel(startLevel());
    await solve();
  }

  const option = (value: string, text: string) => new Option(text, value);

  function fillLevels() {
    levelBox.replaceChildren(...summary!.levels.map((l, i) => option(String(i), l.name)).reverse());
  }

  function fillEquipment() {
    const group = root.querySelector<HTMLOptGroupElement>('[data-in-model]')!;
    const size = (e: SpatialElement) => {
      if (spatial?.kind !== 'model') return 0;
      const low = [Infinity, Infinity, Infinity];
      const high = [-Infinity, -Infinity, -Infinity];
      const { indices, positions } = spatial;
      for (let i = e.firstTriangle * 3; i < (e.firstTriangle + e.triangleCount) * 3; i++)
        for (let k = 0; k < 3; k++) {
          const v = positions[indices[i] * 3 + k];
          low[k] = Math.min(low[k], v);
          high[k] = Math.max(high[k], v);
        }
      const d = high.map((v, k) => v - low[k]);
      return Math.min(...d) < 0.25 || Math.max(...d) > 12 ? 0 : d[0] * d[1] * d[2];
    };
    const list = elements()
      .map((e, i) => ({ e, i, v: MOVABLE.test(e.ifcClass) && !e.terrain ? size(e) : 0 }))
      .filter((q) => q.v > 0.1)
      // Building services first, furniture and unnamed objects after them.
      .sort(
        (p, q) => Number(OTHER.test(p.e.ifcClass)) - Number(OTHER.test(q.e.ifcClass)) || q.v - p.v,
      )
      .slice(0, 200);
    group.replaceChildren(
      ...list.map(({ e, i }) => option(`element:${i}`, e.name || kindOf(e.ifcClass))),
    );
    group.hidden = !list.length;
    equipment.value = list.length ? `element:${list[0].i}` : `preset:${presets[0].id}`;
    void chooseEquipment();
  }

  const roomsOf = () => {
    if (spatial?.kind !== 'model' || !summary) return [];
    const { spaces } = spatial;
    return spaces.flatMap((s, i) => {
      const l = summary!.levels.findIndex((q) => q.storey === s.storey);
      return l < 0
        ? []
        : [{ i, l, name: [s.name, s.longName].filter(Boolean).join(' ') || `Room ${i + 1}` }];
    });
  };

  function fillPlaces() {
    const list = roomsOf();
    const groups = () =>
      summary!.levels.flatMap((l, i) => {
        const here = list.filter((r) => r.l === i);
        if (!here.length) return [];
        const g = document.createElement('optgroup');
        g.label = l.name;
        g.append(...here.map((r) => option(`room:${r.i}`, r.name)));
        return [g];
      });
    const start = [option('here', 'Where it stands in the model')];
    const fromSpot = option(
      'spot',
      spots.from ? 'The place marked on the plan' : 'A place I point at on the plan',
    );
    const toSpot = option(
      'spot',
      spots.to ? 'The place marked on the plan' : 'A place I point at on the plan',
    );
    const keep = [fromBox.value, toBox.value];
    fromBox.replaceChildren(...start, fromSpot, ...groups());
    toBox.replaceChildren(option('outside', 'Outside, at ground level'), toSpot, ...groups());
    fromBox.value = keep[0] || 'here';
    toBox.value = keep[1] || 'outside';
    if (!fromBox.value) fromBox.value = 'here';
    if (!toBox.value) toBox.value = 'outside';
    placeRules();
  }

  /** "Where it stands" only makes sense for something in the model. */
  function placeRules() {
    const inModel = equipment.value.startsWith('element:');
    const here = fromBox.options[0];
    if (!here) return;
    here.disabled = !inModel;
    if (!inModel && fromBox.value === 'here')
      fromBox.value = spots.from ? 'spot' : (roomsOf()[0] && `room:${roomsOf()[0].i}`) || 'spot';
  }

  function fillCorrections() {
    const ground = $('ground');
    ground.replaceChildren(
      ...summary!.levels.map((l, i) => {
        const label = make('label', '', 'check');
        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = l.ground;
        box.addEventListener('change', () => {
          summary!.levels[i].ground = box.checked;
          void correct();
        });
        label.append(box, make('span', l.name));
        return label;
      }),
    );
    fillLifts();
  }

  function fillLifts() {
    const box = $('lifts');
    const s = summary!;
    const rows = s.shafts.map((lift, i) => {
      const set = document.createElement('fieldset');
      set.className = 'more__set';
      const title = lift.levels.map((l) => s.levels[l].name).join(', ');
      set.append(
        make('legend', `${lift.name}: ${title}${lift.assumed ? ' (car size assumed)' : ''}`),
      );
      const pair = make('div', '', 'more__sizes');
      const size = (label: string, read: () => number, write: (v: number) => void) => {
        const l = make('label', '', 'field');
        const input = document.createElement('input');
        input.type = 'number';
        input.min = '300';
        input.max = '10000';
        input.value = String(Math.round(read() * 1000));
        input.addEventListener('change', () => {
          if (!input.checkValidity()) return;
          write(Number(input.value) / 1000);
          lift.assumed = false;
          void correct();
        });
        l.append(make('span', label), input);
        return l;
      };
      pair.append(
        size(
          'Car length, mm',
          () => lift.rect.a * 2,
          (v) => (lift.rect.a = v / 2),
        ),
        size(
          'Car width, mm',
          () => lift.rect.b * 2,
          (v) => (lift.rect.b = v / 2),
        ),
      );
      if (lift.kind === 'lift')
        pair.append(
          size(
            'Car height, mm',
            () => lift.height,
            (v) => (lift.height = v),
          ),
        );
      const remove = make('button', 'Leave this lift out', 'btn') as HTMLButtonElement;
      remove.type = 'button';
      remove.addEventListener('click', () => {
        s.shafts.splice(i, 1);
        fillLifts();
        void correct();
      });
      set.append(pair, remove);
      return set;
    });
    if (!rows.length)
      box.replaceChildren(make('p', 'No lift was found in this building.', 'caption'));
    else box.replaceChildren(...rows);
    if (s.levels.length < 2) return;
    const add = make('button', 'Add a lift or floor opening here', 'btn') as HTMLButtonElement;
    add.type = 'button';
    add.addEventListener('click', () => {
      if (!picked) {
        say({
          title: 'Point at the plan first',
          text: 'Click the middle of the lift or opening, then add it.',
        });
        return;
      }
      const shaft: Shaft = {
        name: `Lift ${s.shafts.length + 1}`,
        kind: 'lift',
        rect: { x: picked.x, y: picked.y, r: Math.PI / 2, a: 1.05, b: 0.55 },
        height: 2.2,
        levels: s.levels.map((_, i) => i),
        assumed: true,
      };
      s.shafts.push(shaft);
      fillLifts();
      void correct();
    });
    box.append(add);
  }

  async function correct() {
    stale();
    client.stop();
    const { levels, shafts } = summary!;
    await client.call('correct', { ground: levels.map((l) => l.ground), shafts }).catch(() => {});
    drawPlan();
  }

  /* ---- Reading the controls ---- */

  const rule = (name: keyof Rules) =>
    root.querySelector<HTMLInputElement>(`[data-rule="${name}"]`)!;
  const sizeBox = (name: string) => root.querySelector<HTMLInputElement>(`[data-size="${name}"]`)!;

  async function chooseEquipment() {
    placeRules();
    const [kind, id] = equipment.value.split(':');
    const note = $('size-note');
    note.hidden = kind === 'own';
    const put = (l: number, w: number, h: number) => {
      sizeBox('length').value = String(Math.round(l));
      sizeBox('width').value = String(Math.round(w));
      sizeBox('height').value = String(Math.round(h));
    };
    if (kind === 'preset') {
      const p = presets.find((q) => q.id === id)!;
      put(p.length, p.width, p.height);
      note.textContent = `Size of the ${p.from}. Change it to match yours.`;
    } else if (kind === 'element') {
      fromBox.value = 'here';
      note.textContent = 'Size taken from the model. Add the crate, if there is one.';
      const item = await client.call('item', Number(id)).catch(() => null);
      if (item) put(item.length * 1000, item.width * 1000, item.height * 1000);
    }
    drawPlan();
  }

  const placeOf = (value: string, end: 'from' | 'to'): To | null => {
    if (value === 'outside') return 'outside';
    if (value === 'spot') return spots[end];
    const i = Number(value.split(':')[1]);
    if (spatial?.kind !== 'model' || Number.isNaN(i)) return null;
    const s = spatial.spaces[i];
    const m = middleOf(s.footprint);
    return {
      level: summary!.levels.findIndex((l) => l.storey === s.storey),
      x: m.x,
      y: m.y,
      space: i,
    };
  };

  const startLevel = () => {
    const [kind, id] = equipment.value.split(':');
    if (kind === 'element' && fromBox.value === 'here' && summary) {
      const e = elements()[Number(id)];
      const at = summary.levels.findIndex((l) => l.storey === e?.storey);
      if (at >= 0) return at;
    }
    const p = placeOf(fromBox.value, 'from');
    if (p && p !== 'outside') return p.level;
    return Math.max(0, summary?.levels.findIndex((l) => l.ground) ?? 0);
  };

  function readAsk(): Ask | null {
    if (!form.reportValidity()) return null;
    const [kind, id] = equipment.value.split(':');
    const from: From | null =
      kind === 'element' && fromBox.value === 'here'
        ? { element: Number(id) }
        : (placeOf(fromBox.value, 'from') as Exclude<To, 'outside'> | null);
    const to = placeOf(toBox.value, 'to');
    if (!from || !to) {
      say({
        title: 'Where does it go?',
        text: `Point at the plan and choose “${from ? 'End here' : 'Start here'}”.`,
      });
      return null;
    }
    const n = (e: HTMLInputElement) => Number(e.value) / 1000;
    const item = {
      name: equipment.selectedOptions[0]?.textContent ?? 'Load',
      length: n(sizeBox('length')),
      width: n(sizeBox('width')),
      height: n(sizeBox('height')),
    };
    const rules: Rules = {
      clearance: n(rule('clearance')),
      trolley: n(rule('trolley')),
      accuracy: n(rule('accuracy')),
      step: n(rule('step')),
      furniture: rule('furniture').checked,
    };
    // Something from the model that starts elsewhere still isn't in its own way.
    const removed = kind === 'element' && !('element' in from) ? [Number(id)] : [];
    return { item, rules, from, to, removed };
  }

  /* ---- Asking ---- */

  function working(on: boolean) {
    stop.hidden = !on;
    go.disabled = on;
    $('answer').setAttribute('aria-busy', String(on));
  }

  function clear() {
    ask = result = opened = rooms = null;
    $('detail').hidden = true;
    $('scrub-box').hidden = true;
    $('reach-box').hidden = true;
    $('reach').setAttribute('aria-expanded', 'false');
    view?.route(null);
    drawPlan();
  }

  /** The controls no longer match what is on show. */
  function stale() {
    if (!ask && !rooms && !reaching) return;
    // An answer that is still being worked out would be about the old values.
    const early = !result && !rooms;
    clear();
    if (early || client.busy) client.stop();
    say({
      title: 'Ready when you are',
      text: early
        ? 'You changed something, so the search was stopped.'
        : 'You changed something, so the last answer is gone.',
    });
  }

  async function solve() {
    if (!summary) return;
    const next = readAsk();
    if (!next) return;
    client.stop();
    clear();
    ask = next;
    working(true);
    // Once another search or another building has begun, this one has nothing more to say.
    const mine = turn;
    const over = () => mine !== turn || ask !== next;
    const from = Date.now();
    const patience = () => {
      const spent = Math.round((Date.now() - from) / 1000);
      return `This mostly takes a few seconds, and up to a minute in a large building.${spent >= 10 ? ` ${spent} seconds so far.` : ''}`;
    };
    say({ title: 'Trying every turn…', text: patience() });
    const clock = setInterval(() => {
      if (ask === next && !result) $('verdict-text').textContent = patience();
    }, 10_000);
    try {
      const r = await client.call('solve', next);
      if (over()) return;
      result = r;
      showResult();
      const first = r.tight[0];
      await showLevel(first?.level ?? r.legs[0].level);
      if (r.verdict !== 'fits' && spatial?.kind === 'model' && !r.failed?.match(/start|end|exit/)) {
        $('open-box').hidden = false;
        $('openings').replaceChildren(make('p', 'Looking for the least to open…', 'caption'));
        const least = await client.call('open_up', { ask: next, result: r });
        if (over()) return;
        opened = least;
        showOpenings();
      }
    } catch (e) {
      if (over()) return;
      if (!(e instanceof Stopped)) {
        say({
          title: 'The search stopped',
          text: isTooLarge(e)
            ? TOO_LARGE
            : 'Something went wrong. Change the size a little and try again.',
        });
        if (!isTooLarge(e)) console.error(e);
      } else if (!result) say({ title: 'Stopped', text: '' });
      else if ($('open-box') && !opened) $('open-box').hidden = true;
    } finally {
      clearInterval(clock);
      // A changed input clears `ask` without starting anything new.
      if (mine === turn && (!ask || ask === next)) working(false);
    }
  }

  /* ---- Showing ---- */

  /** The route on show: past the openings when it takes openings to get out. */
  const shown = () => (opened?.result.verdict === 'fits' ? opened.result : result);

  function drawPlan() {
    const s = summary;
    if (!s) return;
    const r = shown();
    const leg = r?.legs.find((l) => l.level === level);
    const [kind, id] = equipment.value.split(':');
    const spot = (p: To | null, box: HTMLSelectElement) =>
      box.value === 'spot' && p && p !== 'outside' && p.level === level ? p : null;
    const reach = rooms?.levels.find((l) => l.level === level) ?? null;
    plan.set({
      section: sections.get(level) ?? null,
      lifts: s.shafts.filter((f) => f.levels.includes(level)),
      chosen: r && kind === 'element' ? Number(id) : -1,
      route: leg?.route ?? [],
      load: r
        ? {
            a: Math.max(r.item.length, r.item.width) / 2,
            b: Math.min(r.item.length, r.item.width) / 2,
          }
        : null,
      at: Number(scrub.value) / 1000,
      marks: (result?.tight ?? []).flatMap((t, i) =>
        t.level === level ? [{ x: t.pose.x, y: t.pose.y, label: String(i + 1), bad: bad(t) }] : [],
      ),
      openings: (opened?.openings ?? [])
        .filter((o) => o.level === level)
        .map((o) => ({ x: o.x, y: o.y, r: o.r, a: o.width / 2, b: 0.1 })),
      from: spot(spots.from, fromBox),
      to: spot(spots.to, toBox),
      reach,
      need: rooms
        ? Math.min(rooms.ask.item.length, rooms.ask.item.width) + 2 * rooms.ask.rules.clearance
        : 0,
    });
    $('scrub-box').hidden = (leg?.route.length ?? 0) < 2;
  }

  const bad = (t: Tight) => t.margin < (result?.rules.accuracy ?? 0);

  async function showLevel(i: number) {
    level = i;
    levelBox.value = String(i);
    if (!sections.has(i)) {
      const s = await client.call('section', i);
      sections.set(i, s);
    }
    drawPlan();
    show3d();
  }

  function showResult() {
    const r = result!;
    const b = building();
    say(verdictText(b, r), r.verdict);
    $('detail').hidden = false;
    $('open-box').hidden = true;
    $('openings').replaceChildren();
    $('tight-box').hidden = !r.tight.length;
    $('tight').replaceChildren(
      ...r.tight.map((t, i) => {
        const li = document.createElement('li');
        li.toggleAttribute('data-bad', bad(t));
        const words = tightText(b, t, r);
        const button = document.createElement('button');
        button.type = 'button';
        const body = make('span');
        body.append(
          make(
            'span',
            summary!.levels.length > 1
              ? `${words.where}, ${summary!.levels[t.level].name}`
              : words.where,
          ),
          make('span', words.gap, 'tight__gap'),
        );
        button.append(make('span', String(i + 1), 'tight__n'), body);
        button.addEventListener('click', () => void showTight(t));
        li.append(button);
        return li;
      }),
    );
    $('notes').replaceChildren(...assumptions().map((n) => make('li', n)));
    scrub.value = r.verdict === 'fits' ? '350' : '0';
    drawPlan();
  }

  async function showTight(t: Tight) {
    await showLevel(t.level);
    const { x, y } = t.pose;
    plan.fit({ x0: x - 3, y0: y - 3, x1: x + 3, y1: y + 3 });
    const route = shown()?.legs[t.leg]?.route ?? [];
    if (route.length > 1) {
      // Move the load to the nearest point of its way.
      let near = Infinity;
      let at = 0;
      for (let k = 0; k <= 200; k++) {
        const p = poseAt(route, k / 200);
        const d = Math.hypot(p.x - x, p.y - y) + Math.abs(p.r - t.pose.r) * 0.1;
        if (d < near) {
          near = d;
          at = k / 200;
        }
      }
      scrub.value = String(Math.round(at * 1000));
      drawPlan();
      view?.load(poseAt(route, at));
    }
    $('plan').scrollIntoView({ block: 'nearest' });
  }

  function showOpenings() {
    const box = $('openings');
    const b = building();
    $('open-box').hidden = false;
    if (!opened) {
      box.replaceChildren(
        make('p', 'No small set of walls or doors was found that would make a way.', 'caption'),
      );
      return;
    }
    const list = make('ul', '', 'openings');
    list.setAttribute('role', 'list');
    for (const o of opened.openings) {
      const li = make('li', openingText(b, o));
      const note = openingNote(b, o);
      if (note) li.append(make('small', note));
      list.append(li);
    }
    box.replaceChildren(
      list,
      make(
        'p',
        `Then it fits, with ${mm(Math.max(0, opened.result.low))} to spare on each side at the tightest place. This is the least we found. Ask a structural engineer before you open anything.`,
        'caption',
      ),
    );
    scrub.value = '350';
    drawPlan();
    show3d();
  }

  function assumptions(): string[] {
    const r = result!;
    const b = building();
    const out = [
      `${mm(r.rules.clearance)} kept free on every side and overhead, on a trolley ${mm(r.rules.trolley)} high.`,
      `The ${spatial!.kind} may be off by ${mm(r.rules.accuracy)}, and the trolley rolls over steps up to ${mm(r.rules.step)}.`,
      'The load can move in any direction and turn on the spot, as it can on skates.',
    ];
    if (spatial!.kind === 'model') {
      out.push('Door leaves are taken off and frames stay.');
      out.push(
        r.rules.furniture
          ? 'Furniture stays where it is.'
          : 'Furniture is moved out of the way first.',
      );
    }
    if (r.freed.length)
      out.push(
        `Disconnected or lifted off first: ${r.freed
          .slice(0, 6)
          .map((i) => ownerName(b, i))
          .join(', ')}${r.freed.length > 6 ? ` and ${r.freed.length - 6} more` : ''}.`,
      );
    const used = r.legs.filter((l) => l.shaft >= 0).map((l) => summary!.shafts[l.shaft]);
    for (const s of new Set(used))
      out.push(
        `The car of “${s.name}” is ${metres(s.rect.a * 2)} by ${metres(s.rect.b * 2)}${s.assumed ? '. That is an assumption, so check it' : ''}.`,
      );
    if (r.overhead && r.overhead.room < 0.25)
      out.push(
        `Overhead, the least room above the clearance is ${mm(Math.max(0, r.overhead.room))}, under the ${ownerName(b, r.overhead.owner)}.`,
      );
    return [...out, ...r.notes];
  }

  /* ---- 3D ---- */

  async function toggle3d() {
    const box = $('view');
    const button = $('3d');
    if (!box.hidden) {
      box.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      button.textContent = 'Show it in 3D';
      return;
    }
    if (!spatial) return;
    box.hidden = false;
    button.setAttribute('aria-expanded', 'true');
    button.textContent = 'Hide the 3D view';
    await ensure3d();
    show3d();
  }

  async function ensure3d() {
    if (view || !spatial) return;
    try {
      const { show3d: create } = await import('./view3d.ts');
      view = await create($('view'), spatial);
    } catch (e) {
      $('view').replaceChildren(
        make('p', e instanceof Error ? e.message : 'The 3D view could not start.', 'caption'),
      );
    }
  }

  function show3d() {
    if (!view || !summary) return;
    const r = shown();
    const leg = r?.legs.find((l) => l.level === level);
    const next = summary.levels[level + 1]?.z;
    const z = summary.levels[level].z;
    view.cut(Math.min(z + 2.4, next ? next - 0.4 : Infinity));
    view.route(
      r && leg
        ? {
            route: leg.route,
            item: r.item,
            z: z + r.rules.trolley,
            chosen: equipment.value.startsWith('element:')
              ? Number(equipment.value.split(':')[1])
              : -1,
            away: (opened?.openings ?? []).filter((o) => o.whole).map((o) => o.element),
          }
        : null,
    );
    if (leg) view.load(poseAt(leg.route, Number(scrub.value) / 1000));
  }

  /* ---- What each room can receive ---- */

  async function toggleReach() {
    const box = $('reach-box');
    if (!box.hidden) {
      box.hidden = true;
      $('reach').setAttribute('aria-expanded', 'false');
      rooms = null;
      drawPlan();
      return;
    }
    const next = readAsk() ?? null;
    if (!next || !summary) return;
    const button = $<HTMLButtonElement>('reach');
    button.disabled = true;
    reaching = true;
    try {
      rooms = { ...(await client.call('reach', next)), ask: next };
      const { clearance } = next.rules;
      const need = Math.min(next.item.length, next.item.width);
      $('reach-text').textContent =
        `Coming from outside, for a load ${metres(next.item.height)} high with the clearance and trolley above. A load that is wider than this can’t get to the room, whatever its length. A narrower one still needs room to turn, so find its way to be sure. On the plan, green is wide enough for ${metres(need)}, orange isn’t, and nothing gets to the rest.`;
      $('reach-rows').replaceChildren(
        ...rooms.rooms
          .toSorted((p, q) => p.level - q.level || p.name.localeCompare(q.name))
          .map((r) => {
            const tr = document.createElement('tr');
            const w = r.width - 2 * clearance;
            const th = make('th', r.name || 'Room');
            th.setAttribute('scope', 'row');
            tr.append(
              th,
              make('td', summary!.levels[r.level].name),
              make(
                'td',
                w > 0.05 ? (r.width >= 4 ? 'Over 3.9 m' : metres(w)) : 'Nothing this high',
              ),
            );
            return tr;
          }),
      );
      root.querySelector<HTMLElement>('.reach__scroll')!.hidden = !rooms.rooms.length;
      box.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      drawPlan();
    } catch (e) {
      if (!(e instanceof Stopped)) console.error(e);
    }
    reaching = false;
    button.disabled = false;
  }

  /* ---- Taking it away ---- */

  const stem = () =>
    `passage-${(spatial?.name ?? 'building').replace(/\.\w+$/, '').replace(/[^\p{L}\p{N}]+/gu, '-')}`;
  const guidOf = (i: number) => elements()[i]?.guid ?? '';

  function report() {
    const r = result!;
    const b = building();
    const box = document.querySelector<HTMLElement>('[data-report]')!;
    const words = verdictText(b, r);
    const { item } = r;
    const main = shown()!.legs.find((l) => l.level === level) ?? shown()!.legs[0];
    const image = document.createElement('img');
    image.src = plan.picture(1100, 620);
    image.alt = `Plan of ${summary!.levels[main.level].name} with the way of the load`;
    const list = (tag: 'ol' | 'ul', rows: string[]) => {
      const l = document.createElement(tag);
      l.append(...rows.map((t) => make('li', t)));
      return l;
    };
    const parts: Node[] = [
      make(
        'p',
        `Passage report, ${new Date().toLocaleDateString('en-GB', { dateStyle: 'long' })}, ${spatial!.name}`,
        'report__meta',
      ),
      make('h1', `${item.name}: ${words.title.charAt(0).toLowerCase()}${words.title.slice(1)}`),
      make('p', words.text),
      make(
        'p',
        `Load: ${mm(item.length)} long, ${mm(item.width)} wide, ${mm(item.height)} high.${r.length ? ` Way: ${metres(r.length)} over the floor.` : ''}`,
        'report__meta',
      ),
      image,
    ];
    if (r.tight.length)
      parts.push(
        make('h2', 'Where it gets tight'),
        list(
          'ol',
          r.tight.map((t) => {
            const w = tightText(b, t, r);
            const g = guidOf(t.owner);
            return `${w.where}, ${summary!.levels[t.level].name}: ${w.gap}.${g ? ` IFC GUID ${g}` : ''}`;
          }),
        ),
      );
    if (opened)
      parts.push(
        make('h2', 'The least to open that we found'),
        list(
          'ul',
          opened.openings.map((o) => `${openingText(b, o)} ${openingNote(b, o)}`),
        ),
      );
    parts.push(
      make('h2', 'Taken for granted'),
      list('ul', assumptions()),
      make('h2', 'Not checked'),
      make('p', limits.map((l) => l.text).join(' ')),
      make(
        'p',
        'Made with Passage by S3 Labs, s3spatial.com/passage. Measure the tight places on site before you order a move.',
        'report__meta',
      ),
    );
    box.replaceChildren(...parts);
    return image;
  }

  async function print() {
    if (!result) return;
    const image = report();
    await image.decode().catch(() => {});
    window.print();
  }

  function table() {
    if (!result || !spatial) return;
    const b = building();
    const rows: (string | number)[][] = [
      ['Building', spatial.name],
      ['Load', result.item.name],
      ['Length (mm)', Math.round(result.item.length * 1000)],
      ['Width (mm)', Math.round(result.item.width * 1000)],
      ['Height (mm)', Math.round(result.item.height * 1000)],
      ['Clearance (mm)', Math.round(result.rules.clearance * 1000)],
      ['Trolley (mm)', Math.round(result.rules.trolley * 1000)],
      ['Accuracy (mm)', Math.round(result.rules.accuracy * 1000)],
      ['Answer', verdictText(b, result).title],
      [],
      [
        'No.',
        'Place',
        'Level',
        'Spare on each side beyond clearance (mm)',
        'X (m)',
        'Y (m)',
        'IFC class',
        'IFC GUID',
      ],
      ...result.tight.map((t, i) => [
        i + 1,
        tightText(b, t, result!).where,
        summary!.levels[t.level].name,
        Math.round(t.margin * 1000),
        Number((t.pose.x + spatial!.origin[0]).toFixed(3)),
        Number((t.pose.y + spatial!.origin[1]).toFixed(3)),
        elements()[t.owner]?.ifcClass ?? '',
        guidOf(t.owner),
      ]),
    ];
    if (opened)
      rows.push(
        [],
        ['Open', 'Level', 'Width (mm)', 'Height (mm)', 'IFC class', 'IFC GUID'],
        ...opened.openings.map((o) => [
          ownerName(b, o.element),
          summary!.levels[o.level].name,
          Math.round(o.width * 1000),
          Math.round(o.height * 1000),
          elements()[o.element]?.ifcClass ?? '',
          guidOf(o.element),
        ]),
      );
    if (rooms)
      rows.push(
        [],
        ['Room', 'Level', 'Widest load (mm)'],
        ...rooms.rooms.map((r) => [
          r.name,
          summary!.levels[r.level].name,
          Math.max(0, Math.round((r.width - 2 * rooms!.ask.rules.clearance) * 1000)),
        ]),
      );
    download(`${stem()}.csv`, csv(rows), 'text/csv');
  }

  async function issues() {
    if (!result || !spatial) return;
    const b = building();
    const r = result;
    const o = spatial.origin;
    /** Looks down at a place from the south, at an angle that shows walls and floor. */
    const camera = (x: number, y: number, l: number) => {
      const z = summary!.levels[l].z;
      const position: Vec3 = [x + o[0], y - 4 + o[1], z + 6 + o[2]];
      const d = [0, 4, -5];
      const n = Math.hypot(...d);
      const direction = d.map((v) => v / n) as Vec3;
      return { position, direction, up: [0, 5 / n, 4 / n] as Vec3, fov: 60 };
    };
    const picture = plan.picture(960, 600);
    const topics: BcfTopic[] = r.tight
      .filter((t) => r.verdict !== 'fits' || t.margin < 0.05)
      .map((t) => {
        const w = tightText(b, t, r);
        return {
          title: `${r.item.name}: ${w.where.charAt(0).toLowerCase()}${w.where.slice(1)}`,
          description: `${w.gap}. Load ${mm(r.item.length)} × ${mm(r.item.width)} × ${mm(r.item.height)}, with ${mm(r.rules.clearance)} clearance.`,
          type: bad(t) ? 'Clash' : 'Issue',
          guids: [guidOf(t.owner)].filter(Boolean),
          camera: camera(t.pose.x, t.pose.y, t.level),
          snapshot: picture,
        };
      });
    for (const p of opened?.openings ?? [])
      topics.push({
        title: openingText(b, p),
        description:
          `${openingNote(b, p)} The least we found for ${r.item.name} to get through.`.trim(),
        type: 'Request',
        guids: [guidOf(p.element)].filter(Boolean),
        camera: camera(p.x, p.y, p.level),
        snapshot: picture,
      });
    if (!topics.length)
      topics.push({
        title: `${r.item.name}: ${verdictText(b, r).title}`,
        description: verdictText(b, r).text,
        type: 'Info',
        guids: 'element' in ask!.from ? [guidOf(ask!.from.element)].filter(Boolean) : [],
        camera: camera(r.legs[0].route[0].x, r.legs[0].route[0].y, r.legs[0].level),
        snapshot: picture,
      });
    download(
      `${stem()}.bcf`,
      bcf(topics, 'Passage by S3 Labs') as BlobPart,
      'application/octet-stream',
    );
  }

  /* ---- Events ---- */

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    void solve();
  });
  stop.addEventListener('click', () => {
    reading?.abort();
    client.stop();
  });
  equipment.addEventListener('change', () => {
    stale();
    void chooseEquipment().then(() => showLevel(startLevel()));
  });
  for (const box of [fromBox, toBox])
    box.addEventListener('change', () => {
      stale();
      if (box === fromBox) void showLevel(startLevel());
      else drawPlan();
    });
  form.addEventListener('input', (e) => {
    const t = e.target as HTMLElement;
    if (t.matches('[data-size], [data-rule]')) stale();
    if (t.matches('[data-size]')) $('size-note').hidden = true;
  });
  levelBox.addEventListener('change', () => void showLevel(Number(levelBox.value)));
  scrub.addEventListener('input', () => {
    drawPlan();
    const leg = shown()?.legs.find((l) => l.level === level);
    if (leg) view?.load(poseAt(leg.route, Number(scrub.value) / 1000));
  });
  root.querySelectorAll<HTMLButtonElement>('[data-zoom]').forEach((b) =>
    b.addEventListener('click', () => {
      if (b.dataset.zoom === 'fit') plan.fit();
      else plan.zoom(b.dataset.zoom === 'in' ? 1.4 : 1 / 1.4);
    }),
  );
  $<HTMLInputElement>('open').addEventListener('change', (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    if (file) openFile(file);
    input.value = '';
  });
  unitBox.addEventListener('change', again);
  upBox.addEventListener('change', again);
  $('example-open').addEventListener('click', () => {
    const e = examples.find((q) => q.id === $<HTMLSelectElement>('example').value);
    void (e ? openExample(e) : openSample());
  });
  $('3d').addEventListener('click', () => void toggle3d());
  $('reach').addEventListener('click', () => void toggleReach());
  $('print').addEventListener('click', () => void print());
  $('csv').addEventListener('click', table);
  $('bcf').addEventListener('click', () => void issues());
  $('sample-ifc').addEventListener('click', () => {
    void import('./sample-ifc.ts').then(({ sampleIfc }) =>
      download('sample-clinic.ifc', sampleIfc(), 'application/x-step'),
    );
  });

  plan.onPick = (x, y, keys) => {
    if (!summary) return;
    let hit = -1;
    const s = sections.get(level);
    // Smallest thing under the pointer first.
    let least = Infinity;
    const see = (element: number, q: ArrayLike<number>) => {
      const e = elements()[element];
      if (!e || !MOVABLE.test(e.ifcClass)) return;
      const { area, has } = around(q, x, y);
      if (has && area < least) {
        least = area;
        hit = element;
      }
    };
    s?.cut.forEach((c) => c.loops.forEach((l) => see(c.element, l)));
    s?.below.forEach((c) => see(c.element, c.points));
    picked = { x, y, element: hit };
    const e = elements()[hit];
    $('pick').hidden = false;
    $('pick-text').textContent = e
      ? e.name || kindOf(e.ifcClass)
      : `${roomAt(x, y) || 'A place on the plan'} (${x.toFixed(1)}, ${y.toFixed(1)} m)`;
    $('pick-move').hidden = !e;
    // Without a pointer, go on where the choice is made.
    if (keys) $('pick-from').focus();
  };
  const roomAt = (x: number, y: number) => {
    if (spatial?.kind !== 'model') return '';
    const storey = summary!.levels[level].storey;
    const s = spatial.spaces.find((q) => {
      if (q.storey !== storey) return false;
      for (let i = 0; i < q.footprint.length; i += 6)
        if (around(q.footprint.subarray(i, i + 6), x, y).has) return true;
      return false;
    });
    return s ? s.longName || s.name : '';
  };
  const mark = (end: 'from' | 'to') => {
    if (!picked) return;
    stale();
    spots[end] = { level, x: picked.x, y: picked.y };
    fillPlaces();
    (end === 'from' ? fromBox : toBox).value = 'spot';
    const back = $('pick').contains(document.activeElement);
    $('pick').hidden = true;
    if (back) $('plan').focus();
    drawPlan();
  };
  $('pick-from').addEventListener('click', () => mark('from'));
  $('pick-to').addEventListener('click', () => mark('to'));
  $('pick-move').addEventListener('click', () => {
    if (!picked || picked.element < 0) return;
    stale();
    const value = `element:${picked.element}`;
    if (![...equipment.options].some((o) => o.value === value)) {
      const e = elements()[picked.element];
      root.querySelector('[data-in-model]')!.append(option(value, e.name || kindOf(e.ifcClass)));
    }
    equipment.value = value;
    $('pick').hidden = true;
    $('plan').focus({ preventScroll: true });
    void chooseEquipment();
  });

  const drop = $('drop');
  // Anywhere on the page: a file dropped beside the tool would make the browser leave it.
  document.addEventListener('dragover', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    drop.hidden = false;
  });
  document.addEventListener('dragleave', (e) => {
    if (!e.relatedTarget) drop.hidden = true;
  });
  document.addEventListener('drop', (e) => {
    if (!e.dataTransfer?.types.includes('Files')) return;
    e.preventDefault();
    drop.hidden = true;
    const file = e.dataTransfer?.files[0];
    if (file) openFile(file);
  });

  void openSample();
}

async function fetchExample(e: Example, signal: AbortSignal): Promise<File> {
  const lost = () =>
    new SpatialError('The example could not be fetched. Check your connection and try again.');
  const reply = await fetch(e.file, { signal }).catch((why) => {
    throw signal.aborted ? why : lost();
  });
  if (!reply.ok || !reply.body) throw lost();
  const packed = e.file.endsWith('.bin');
  const body = packed ? reply.body.pipeThrough(new DecompressionStream('gzip')) : reply.body;
  return new File([await new Response(body).blob()], e.as);
}

/** Area of an outline, and whether a point lies in it. */
function around(q: ArrayLike<number>, x: number, y: number) {
  let area = 0;
  let has = false;
  for (let i = 0, j = q.length - 2; i < q.length; j = i, i += 2) {
    area += q[j] * q[i + 1] - q[i] * q[j + 1];
    if (
      q[i + 1] > y !== q[j + 1] > y &&
      x < ((q[j] - q[i]) * (y - q[i + 1])) / (q[j + 1] - q[i + 1]) + q[i]
    )
      has = !has;
  }
  return { area: Math.abs(area) / 2, has };
}
