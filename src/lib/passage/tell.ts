/** Puts a result into words. No numbers are made up here: every one comes from the result. */
import type { Building } from './building.ts';
import { NO_FLOOR, SCANNED, STEP } from './field.ts';
import type { Opening } from './opening.ts';
import type { Result, Tight } from './solve.ts';

const NAMES: Record<string, string> = {
  IfcDoor: 'door',
  IfcWindow: 'window',
  IfcWall: 'wall',
  IfcCurtainWall: 'curtain wall',
  IfcColumn: 'column',
  IfcBeam: 'beam',
  IfcSlab: 'slab',
  IfcRoof: 'roof',
  IfcCovering: 'covering',
  IfcRailing: 'railing',
  IfcStair: 'stair',
  IfcStairFlight: 'stair',
  IfcRamp: 'ramp',
  IfcMember: 'member',
  IfcPlate: 'panel',
  IfcFurniture: 'furniture',
  IfcFurnishingElement: 'furniture',
  IfcFlowTerminal: 'fitting',
  IfcFlowSegment: 'pipe or duct',
  IfcPipeSegment: 'pipe',
  IfcDuctSegment: 'duct',
  IfcBuildingElementProxy: 'object',
  IfcTransportElement: 'lift',
  Mesh: 'part',
};

/** The everyday word for an IFC class: IfcWallStandardCase is a wall, IfcCableCarrierSegment a cable carrier segment. */
export const kindOf = (ifcClass: string): string => {
  const c = ifcClass.replace(/(StandardCase|ElementedCase)$/, '');
  return (
    NAMES[c] ??
    c
      .replace(/^Ifc/, '')
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .toLowerCase()
  );
};

/** What stands in the way, by name. */
export function ownerName(b: Building, owner: number): string {
  if (owner === NO_FLOOR) return 'edge of the floor';
  if (owner === STEP) return 'step in the floor';
  if (owner === SCANNED) return 'scanned surface';
  if (owner < 0 || b.source.kind !== 'model') return 'unnamed surface';
  const e = b.source.elements[owner];
  const kind = kindOf(e.ifcClass);
  // Revit ends a name with the element's number, which means nothing to a reader.
  const name = (e.name || e.typeName).replace(/:\d{4,}(:\d+)?$/, '').trim();
  if (!name) return kind;
  return name.toLowerCase().includes(kind) ? name : `${kind} “${name}”`;
}

export const mm = (metres: number) => `${Math.round(metres * 1000).toLocaleString('en-GB')} mm`;
export const metres = (v: number) => `${v.toFixed(v < 10 ? 2 : 1)} m`;

/** Where a tight place is: in the way sideways, overhead, or underfoot. */
export function tightText(b: Building, t: Tight, r: Result): { where: string; gap: string } {
  const { clearance, trolley } = r.rules;
  const name = ownerName(b, t.owner);
  if (t.height > 1 && t.margin < 0)
    return {
      where: `Under the ${name}`,
      gap: `${metres(t.height)} of clear height, and it needs ${metres(r.item.height + trolley + clearance)} with its trolley and clearance`,
    };
  const where =
    t.height > 1.6
      ? `Under the ${name}`
      : t.height > 0 && t.height < 0.3 && /step|slab|stair/.test(name)
        ? `At the step of the ${name}`
        : `At the ${name}`;
  if (t.margin < 0)
    return { where, gap: `${mm(-2 * t.margin)} too large with its ${mm(clearance)} clearance` };
  return {
    where,
    gap: `${t.margin > 0.145 ? 'at least ' : ''}${mm(t.margin)} to spare on each side beyond the clearance`,
  };
}

export interface Words {
  title: string;
  text: string;
}

export function verdictText(b: Building, r: Result): Words {
  const { clearance, accuracy } = r.rules;
  const t = r.tight[0];
  const at = t ? tightText(b, t, r).where : '';
  const lower = r.lower === null ? '' : ` It would fit if it were ${mm(r.lower)} lower.`;
  const kept = clearance > 0 ? `, on top of the ${mm(clearance)} working clearance` : '';
  if (r.failed === 'start' || r.failed === 'end') {
    const place = r.failed === 'start' ? 'where it stands' : 'at its destination';
    return {
      title: 'It doesn’t fit',
      text: `There is no room for it ${place}, even before it moves. ${at ? `It runs into the ${ownerName(b, t.owner)}.` : ''}`.trim(),
    };
  }
  if (r.failed === 'no-exit')
    return {
      title: 'There is no way off this level',
      text: 'No door on this level leads to the ground outside, and no lift was found that is large enough. Stairs don’t count. If there is a lift or a door at ground level, set it under “Levels and lifts”.',
    };
  if (r.verdict === 'fits') {
    const spare = Math.max(0, r.low);
    return {
      title: 'It fits',
      text:
        r.tight.length && spare < 0.145
          ? `There is a way. The tightest place leaves ${mm(spare)} on each side${kept}. ${at}.`
          : `There is a way, with at least ${mm(Math.min(spare, 0.15))} to spare on each side everywhere${kept}.`,
    };
  }
  if (r.verdict === 'close') {
    if (r.legs.some((l) => l.headroom))
      return {
        title: 'Too close to call',
        text: `Height decides here. The gap overhead is smaller than the ${mm(accuracy)} by which the ${b.source.kind} may be off, so measure the head height along the route.${lower}`,
      };
    return {
      title: 'Too close to call',
      text: `The gap at the tightest place is within ${mm(accuracy)}, which is how far the ${b.source.kind} may be off. ${at ? `Measure it on site. ${at}.` : 'Measure the tightest places on site.'}${lower}`,
    };
  }
  if (r.uneven)
    return {
      title: 'It doesn’t fit',
      text: `The way is wide and high enough, but the floor drops along it by more than the ${mm(r.rules.step)} that the trolley rolls over. Look for steps, stairs or a lower floor${b.levels.some((l) => l.ground) ? ', also just outside the doors' : ''}. A ramp or a lifting table needs a plan of its own.`,
    };
  const narrow = Math.min(r.item.length, r.item.width);
  if (r.failed === 'no-way' && r.widest !== null && r.widest < narrow)
    return {
      title: 'It doesn’t fit',
      text: `${r.widest > 0.05 ? `Nothing wider than ${metres(r.widest)} can get out from here at this height, and it is ${metres(narrow)} wide.` : 'Nothing this high can get out from here.'}${lower}`,
    };
  if (r.failed === 'no-way' || !t)
    return {
      title: 'It doesn’t fit',
      text: `Every way is too narrow, too low or too short to turn in, by a wide margin.${lower}`,
    };
  return {
    title: 'It doesn’t fit',
    text: `Even the best way is ${mm(-2 * r.low)} too tight${clearance > 0 ? `, with ${mm(clearance)} clearance kept on each side` : ''}. ${at}.${lower}`,
  };
}

export function openingText(b: Building, o: Opening): string {
  const name = ownerName(b, o.element);
  return o.whole
    ? `Take out the ${name}${/door/i.test(name) ? ', with its frame' : ''}.`
    : `Open the ${name}: ${metres(o.width)} wide and ${metres(o.height)} high.`;
}

/** Things a reader should know about an opening before anyone cuts. */
export function openingNote(b: Building, o: Opening): string {
  if (b.source.kind !== 'model') return '';
  const { ifcClass, facts } = b.source.elements[o.element];
  if (!/^Ifc(Wall|Slab|Curtain|Plate|Member)/i.test(ifcClass)) return '';
  if (facts.loadBearing) return 'The model says that it carries load.';
  if (facts.loadBearing === false) return 'The model says that it carries no load.';
  return 'The model doesn’t say whether it carries load.';
}
