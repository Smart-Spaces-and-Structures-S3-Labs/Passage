# Passage

Can this piece of equipment ever get in or out of the building? Open a model or a scan, choose what moves, and Passage
finds the route with every turn, shows where it gets tight and by how much, and, if there is no way, the least to open.

It runs in the browser. Files are read on your own computer and are not uploaded.

## Run it

Needs Node.js 22.23.4 or later.

```sh
npm ci
npm run dev      # http://localhost:4321
npm run verify   # format, types, tests and build
```

The page starts with a made-up clinic, and offers three real buildings. It opens IFC, OBJ, STL, GLB and PLY models, and
LAS, LAZ and PLY scans.

## How it works

1. **The floor.** For each level, everything between the floor and the top of the load becomes an obstacle: walls, door
   frames, low ducts, and places without a floor. Door leaves are taken off.
2. **The search.** Positions and directions are split into cells. A cell is ruled out only when no pose in it can work,
   and cells are split only along the best route still possible. A route counts once it is checked along its whole length.
3. **The answer.** "It fits" and "It doesn't fit" hold for the building as drawn, give or take the accuracy you set.
   Everything between is "Too close to call".

| Folder            | What it holds                                                                                                                                                                                            |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/passage` | levels and doors (`building`), distances (`field`), one floor (`search`), across floors (`solve`), the least to open (`opening`), rooms (`rooms`), wording (`tell`), plan and 3D views, controls (`app`) |
| `src/lib/spatial` | file readers, 3D view and exports, with its own README. Blind Spots uses the same code; this is where it is edited                                                                                       |
| `src/components`  | the tool's controls and layout                                                                                                                                                                           |
| `src/data`        | the page's words, typical sizes with their sources, and the examples with their credits                                                                                                                  |
| `public/examples` | the real buildings                                                                                                                                                                                       |
| `test`            | cases with a known answer, and random plans checked by brute force                                                                                                                                       |

`src/pages/index.astro` and `src/styles/global.css` are a plain page to work on the tool. The page on
<https://s3spatial.com> is in the website's own repository.

## Limits

It checks shape only: not floor strength, cranes and rigging, stairs, ramps or building codes. What isn't in the file, it
can't know about. A scan holds only what the scanner saw. It was checked on public IFC models and one real scan, not
against a move that was really made. The method, searching over positions and turns, is not new.

## Examples

| Building                      | Published by                                                                               | Licence   |
| ----------------------------- | ------------------------------------------------------------------------------------------ | --------- |
| Medical and dental clinic     | [buildingSMART](https://github.com/buildingsmart-community/Community-Sample-Test-Files)    | CC BY 4.0 |
| DigitalHub, Aachen            | [RWTH Aachen University, E3D](https://github.com/RWTH-E3D/DigitalHub)                      | MIT       |
| CRAS labs, Porto (laser scan) | [N. Abreu, R. Souza, A. Pinto, A. Matos, M. Pires](https://doi.org/10.5281/zenodo.7948116) | CC BY 4.0 |

The IFC files are unchanged and packed with gzip. The scan was thinned from 585 million points to 5 million.

## Serving it

The workers use WebAssembly to read IFC and LAZ files. If your site sets a Content-Security-Policy, serve
`/_astro/worker/*` with `script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'`.

## Licence

[MIT](LICENSE), © 2026 Smart Spaces and Structures Labs (S3 Labs). The S3 Labs name and logo are not part of the licence.
The libraries and the example files keep their own licences: see [licences.txt](public/licences.txt).
