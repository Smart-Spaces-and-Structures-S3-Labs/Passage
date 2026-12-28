/** Copy and typical sizes for /passage/, the tool that finds out whether equipment can be moved in or out of a building. */

export interface Preset {
  id: string;
  name: string;
  /** Millimetres. */
  length: number;
  width: number;
  height: number;
  /** Whose product the size is from. */
  from: string;
  source: string;
}

/**
 * One product per kind, from its maker's own document (read on 27 December 2026). They are starting points: the visitor
 * types the size of the real thing, with its crate.
 */
export const presets: readonly Preset[] = [
  {
    id: 'chiller',
    name: 'Air-cooled chiller, 81 kW',
    length: 2109,
    width: 1090,
    height: 1330,
    from: 'Carrier 30RB 080R',
    source:
      'https://www.carrier.com/commercial/en/kw/media/10604_PSD_06_2024_30RB_RQ_R32_040R_160R_tcm477-289073.pdf',
  },
  {
    id: 'mri',
    name: 'MRI magnet, 1.5 T',
    length: 2450,
    width: 1938,
    height: 2400,
    from: 'GE SIGNA Voyager, wrapped for transport',
    source:
      'https://latam.gehealthcare.com/content/dam/gehc/global/support/site-planning/documents/SIGNA-Voyager-Preinstallation-Manual-PIM-5680008-1EN-14-ds-en.pdf',
  },
  {
    id: 'rack',
    name: 'Server rack, 42U',
    length: 1200,
    width: 600,
    height: 1991,
    from: 'APC NetShelter SX AR3300',
    source:
      'https://www.se.com/ph/en/product/AR3300/apc-netshelter-sx-server-rack-enclosure-42u-black-1991h-x-600w-x-1200d-mm',
  },
  {
    id: 'bed',
    name: 'Hospital bed',
    length: 2510,
    width: 1016,
    height: 830,
    from: 'Hillrom Centrella, foot section extended',
    source:
      'https://www.ihaonline.org/wp-content/uploads/2021/05/Centrella-Med-Surg-Bed-Spec-Sheet.pdf',
  },
  {
    id: 'robot',
    name: 'Transport robot',
    length: 800,
    width: 580,
    height: 300,
    from: 'MiR250',
    source: 'https://www.hartfiel.com/wp-content/uploads/2024/04/MiR250-Specs.pdf',
  },
];

export interface Example {
  id: string;
  name: string;
  /** Under public/; an IFC file is packed with gzip and ends in `.bin`, so that no server unpacks it on the way. */
  file: string;
  /** The name it is opened under. */
  as: string;
  size: string;
  /** The move to begin with: a preset, a room by its number and name, or a place in metres. */
  move: { preset: string; from: string | Spot; to: 'outside' | Spot };
  about: string;
  /** Credit in the form its authors ask for. */
  credit: string;
  source: string;
  licence: string;
  licenceUrl: string;
  /** What was done to the file, as its licence asks. */
  changes: string;
}
export interface Spot {
  level: number;
  x: number;
  y: number;
}

/** Real buildings that others published for anyone to use. Read public/licences.txt before adding one. */
export const examples: readonly Example[] = [
  {
    id: 'clinic',
    name: 'Medical and dental clinic, IFC model',
    file: '/examples/passage/clinic.ifc.bin',
    as: 'Clinic_Architectural.ifc',
    size: '2.6 MB',
    move: { preset: 'chiller', from: '1E15 CENTRAL MECH. RM.', to: 'outside' },
    about:
      'A real building of two floors. Its owner’s details were taken out before it was published.',
    credit: 'BSI (2020) “Medical-Dental Test Files,” buildingSMART International',
    source: 'https://github.com/buildingsmart-community/Community-Sample-Test-Files',
    licence: 'CC BY 4.0',
    licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
    changes: 'The file is unchanged.',
  },
  {
    id: 'digitalhub',
    name: 'DigitalHub in Aachen, IFC model',
    file: '/examples/passage/digitalhub.ifc.bin',
    as: 'DigitalHub_FM-ARC_v2.ifc',
    size: '1.6 MB',
    move: { preset: 'rack', from: '1-11 VR/AR LAB', to: 'outside' },
    about: 'A real office and event building with two floors and a basement.',
    credit:
      '© 2020 RWTH Aachen University, E3D Institute of Energy Efficiency and Sustainable Building',
    source: 'https://github.com/RWTH-E3D/DigitalHub',
    licence: 'MIT',
    licenceUrl: '/licences.txt',
    changes: 'The file is unchanged.',
  },
  {
    id: 'cras',
    name: 'CRAS labs in Porto, laser scan',
    file: '/examples/passage/cras-labs.laz',
    as: 'CRAS labs, Porto.laz',
    size: '8.8 MB',
    move: {
      preset: 'robot',
      from: { level: 0, x: 12.5, y: 6.5 },
      to: { level: 0, x: 9.1, y: -2 },
    },
    about:
      'A laser scan of real laboratories and their corridor, with the furniture and doors as they stood that day.',
    credit:
      'N. Abreu, R. Souza, A. Pinto, A. Matos and M. Pires (2023) “Indoor point cloud dataset for BIM related applications”',
    source: 'https://doi.org/10.5281/zenodo.7948116',
    licence: 'CC BY 4.0',
    licenceUrl: 'https://creativecommons.org/licenses/by/4.0/',
    changes:
      'We thinned 585 million points to 5 million, about one every 20 mm, and left out colours.',
  },
];

/** Under the size of something in the model. It is on the page from the start, so that nothing moves once the sample is open. */
export const sizeFromModel = 'Size taken from the model. Add the crate, if there is one.';

/** What the first version leaves out. Shown on the page and printed on every report. */
export const limits: readonly { title: string; text: string }[] = [
  {
    title: 'Whether the floor can carry it',
    text: 'Passage looks at space only. Ask a structural engineer about the load on floors, lifts and ramps.',
  },
  {
    title: 'Cranes and rigging',
    text: 'It rolls the load over the floor. Lifting through a roof or a facade is a separate study.',
  },
  {
    title: 'Stairs, steps and ramps',
    text: 'Stairs, and drops higher than the trolley rolls over, count as closed, because moving a load over them needs people and a plan. So does a floor more than 200 mm lower. A gentle slope above that isn’t noticed, so check ramps yourself.',
  },
  {
    title: 'Which door panels open',
    text: 'It opens every leaf that it recognises. A fixed panel without a post beside it can look like a second leaf, so check doors that have one.',
  },
  {
    title: 'Building codes',
    text: 'It doesn’t check escape routes or any other rule. Opening a wall needs the usual approvals.',
  },
];

export const steps: readonly { title: string; text: string }[] = [
  {
    title: 'It cuts the model at every height the load passes',
    text: 'Everything between the floor and the top of the load counts: walls, door frames, columns, low ducts. Door leaves are taken off their hinges.',
  },
  {
    title: 'It tries every position and every turn',
    text: 'The search splits positions and angles into ever smaller steps where it gets tight, until a route is found or every route has been ruled out.',
  },
  {
    title: 'It checks the route along its whole length',
    text: 'The gap is checked along the whole move, not at a few points. When the gap is smaller than the error of the model or the scan, the answer is “too close to call”.',
  },
];

export const faqs: readonly { id: string; q: string; a: string }[] = [
  {
    id: 'private',
    q: 'Do you see my building?',
    a: 'No. The file is read and checked in your browser. It isn’t sent to us or to anyone else, and it’s gone when you close the page.',
  },
  {
    id: 'files',
    q: 'Which files work?',
    a: 'IFC models (IFC2x3 and IFC4), and scans as LAS, LAZ or PLY. Meshes in OBJ, STL, GLB or PLY work too, but then doors and rooms have no names.',
  },
  {
    id: 'rely',
    q: 'Can I rely on the answer?',
    a: 'It is as good as the model. If a pipe or a door closer isn’t in the file, Passage can’t know about it. Use the list of tight places as a list of things to measure on site.',
  },
  {
    id: 'lifts',
    q: 'How does it treat lifts?',
    a: 'It looks for lifts in the model and lets you correct the size of the car. The load has to stand inside it, and to fit through the lift’s doors on both levels.',
  },
];
