/** Writes the sample clinic as an IFC4 file, so that it opens in BIM software too. */
import { design, guidOf, SAMPLE_NAME, type Box, type Part } from './sample.ts';

const text = (s: string) => `'${s.replaceAll("'", "''")}'`;
const real = (v: number) => {
  const s = String(Math.round(v * 1e6) / 1e6);
  return s.includes('.') ? s : `${s}.`;
};

/** Attributes after Tag, per class: usually only the type, but doors, windows and stairs have sizes first. */
const rest = (p: Part): string => {
  const type = p.predefinedType ? `.${p.predefinedType}.` : '$';
  if (/^Ifc(Door|Window)$/.test(p.ifcClass))
    return `,${real(p.facts.height!)},${real(p.facts.width!)},${type},$,$`;
  if (p.ifcClass === 'IfcStairFlight') return `,10,10,0.19,0.28,${type}`;
  return `,${type}`;
};

export function sampleIfc(): string {
  const d = design();
  const lines: string[] = [];
  const add = (s: string) => {
    lines.push(`#${lines.length + 1}=${s};`);
    return `#${lines.length}`;
  };
  // The GUIDs of parts, rooms and storeys come from the design; the rest are numbered well clear of them.
  let n = 100_000;
  const guid = () => `'${guidOf(n++)}'`;

  const zero = add('IFCCARTESIANPOINT((0.,0.,0.))');
  const world = add(`IFCAXIS2PLACEMENT3D(${zero},$,$)`);
  const context = add(`IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-05,${world},$)`);
  const body = add(
    `IFCGEOMETRICREPRESENTATIONSUBCONTEXT('Body','Model',*,*,*,*,${context},$,.MODEL_VIEW.,$)`,
  );
  const unitList = [
    'IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.)',
    'IFCSIUNIT(*,.AREAUNIT.,$,.SQUARE_METRE.)',
    'IFCSIUNIT(*,.VOLUMEUNIT.,$,.CUBIC_METRE.)',
    'IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.)',
  ].map(add);
  const units = add(`IFCUNITASSIGNMENT((${unitList.join()}))`);
  const project = add(`IFCPROJECT(${guid()},$,${text(SAMPLE_NAME)},$,$,$,$,(${context}),${units})`);
  const at = add(`IFCLOCALPLACEMENT($,${world})`);
  const site = add(`IFCSITE(${guid()},$,'Site',$,$,${at},$,$,.ELEMENT.,$,$,$,$,$)`);
  const building = add(
    `IFCBUILDING(${guid()},$,${text(SAMPLE_NAME)},$,$,${at},$,$,.ELEMENT.,$,$,$)`,
  );
  const storeys = d.storeys.map((s) =>
    add(`IFCBUILDINGSTOREY('${s.guid}',$,${text(s.name)},$,$,${at},$,$,.ELEMENT.,${real(s.z)})`),
  );
  const group = (whole: string, parts: string[]) =>
    add(`IFCRELAGGREGATES(${guid()},$,$,$,${whole},(${parts.join()}))`);
  group(project, [site]);
  group(site, [building]);
  group(building, storeys);

  const up = add('IFCDIRECTION((0.,0.,1.))');
  const solid = ([x0, y0, z0, x1, y1, z1]: Box) => {
    const mid = add(`IFCCARTESIANPOINT((${real((x0 + x1) / 2)},${real((y0 + y1) / 2)}))`);
    const plane = add(`IFCAXIS2PLACEMENT2D(${mid},$)`);
    const shape = add(
      `IFCRECTANGLEPROFILEDEF(.AREA.,$,${plane},${real(x1 - x0)},${real(y1 - y0)})`,
    );
    const foot = add(`IFCCARTESIANPOINT((0.,0.,${real(z0)}))`);
    const place = add(`IFCAXIS2PLACEMENT3D(${foot},$,$)`);
    return add(`IFCEXTRUDEDAREASOLID(${shape},${place},${up},${real(z1 - z0)})`);
  };
  const styles = new Map<string, string>();
  const style = (c: Part['color']) => {
    const key = c.join();
    let id = styles.get(key);
    if (!id) {
      const rgb = add(
        `IFCCOLOURRGB($,${real(c[0] / 255)},${real(c[1] / 255)},${real(c[2] / 255)})`,
      );
      const clear = real(1 - c[3] / 255);
      const look = add(`IFCSURFACESTYLERENDERING(${rgb},${clear},$,$,$,$,$,$,.NOTDEFINED.)`);
      id = add(`IFCSURFACESTYLE($,.BOTH.,(${look}))`);
      styles.set(key, id);
    }
    return id;
  };
  const shapeOf = (boxes: readonly Box[], color?: Part['color']) => {
    const solids = boxes.map(solid);
    if (color) for (const s of solids) add(`IFCSTYLEDITEM(${s},(${style(color)}),$)`);
    const r = add(`IFCSHAPEREPRESENTATION(${body},'Body','SweptSolid',(${solids.join()}))`);
    return add(`IFCPRODUCTDEFINITIONSHAPE($,$,(${r}))`);
  };

  const placed: string[][] = storeys.map(() => []);
  for (const p of d.parts) {
    const shape = shapeOf(p.boxes, p.color);
    const id = add(
      `${p.ifcClass.toUpperCase()}('${p.guid}',$,${text(p.name)},$,$,${at},${shape},$${rest(p)})`,
    );
    placed[p.storey].push(id);
    const values: string[] = [];
    const fact = (name: string, v: boolean | undefined) => {
      if (v !== undefined)
        values.push(add(`IFCPROPERTYSINGLEVALUE('${name}',$,IFCBOOLEAN(${v ? '.T.' : '.F.'}),$)`));
    };
    fact('LoadBearing', p.facts.loadBearing);
    fact('IsExternal', p.facts.isExternal);
    if (!values.length) continue;
    const set = add(
      `IFCPROPERTYSET(${guid()},$,'Pset_${p.ifcClass.slice(3)}Common',$,(${values.join()}))`,
    );
    add(`IFCRELDEFINESBYPROPERTIES(${guid()},$,$,$,(${id}),${set})`);
  }
  placed.forEach((ids, i) => {
    if (ids.length)
      add(`IFCRELCONTAINEDINSPATIALSTRUCTURE(${guid()},$,$,$,(${ids.join()}),${storeys[i]})`);
  });
  storeys.forEach((s, i) => {
    const rooms = d.rooms
      .filter((r) => r.storey === i)
      .map((r) => {
        const shape = shapeOf([r.box]);
        return add(
          `IFCSPACE('${r.guid}',$,${text(r.name)},$,$,${at},${shape},${text(r.longName)},.ELEMENT.,.INTERNAL.,$)`,
        );
      });
    if (rooms.length) group(s, rooms);
  });

  return [
    'ISO-10303-21;',
    'HEADER;',
    "FILE_DESCRIPTION(('ViewDefinition [ReferenceView_V1.2]'),'2;1');",
    "FILE_NAME('sample-clinic.ifc','2026-12-27T00:00:00',(''),('S3 Labs'),'Passage','s3spatial.com','');",
    "FILE_SCHEMA(('IFC4'));",
    'ENDSEC;',
    'DATA;',
    ...lines,
    'ENDSEC;',
    'END-ISO-10303-21;',
    '',
  ].join('\n');
}
