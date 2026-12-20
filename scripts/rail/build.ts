/**
 * Build the GB rail pack from Darwin's timetable files.
 *
 *   npm run rail:build                      # newest PPTimetable_*_v8.xml.gz (+ _ref_v4) in .cache/rail
 *   npm run rail:build -- --tfl <snapshot>  # TfL snapshot to share stations and lines with (default: newest in dist/network)
 *
 * Output (dist/rail/): rail-<timetableId>.db and manifest.json.
 * Station positions: the TfL snapshot, else NaPTAN (downloaded once to .cache/naptan, OGL v3.0).
 */
import { createHash } from 'node:crypto';
import { copyFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { createGunzip, gunzipSync } from 'node:zlib';

import { computeWalks, PAIR_M, readWalkNet, type WalkStop } from '../network/walking.ts';
import { buildRailPack, JourneyReader, readNaptanCsv, readRefLines, writeRailPack, type RailPack, type StationInfo } from './darwin.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const RAIL = join(ROOT, '.cache/rail');
const NAPTAN = join(ROOT, '.cache/naptan/naptan-910.csv');
const NAPTAN_URL = 'https://naptan.api.dft.gov.uk/v1/access-nodes?atcoAreaCodes=910&dataFormat=csv';
const OUT = join(ROOT, 'dist/rail');
const OSM = join(ROOT, '.cache/osm/greater-london-latest.osm.pbf');

const arg = (name: string) => {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
};

function newest(dir: string, re: RegExp): string | null {
  if (!existsSync(dir)) return null;
  const f = readdirSync(dir).filter((x) => re.test(x)).sort();
  return f.length ? join(dir, f[f.length - 1]!) : null;
}

async function main() {
  const tt = arg('--timetable') ?? newest(RAIL, /^PPTimetable_\d+_v8\.xml\.gz$/);
  if (!tt) throw new Error(`No Darwin timetable (PPTimetable_*_v8.xml.gz) in ${RAIL}`);
  const timetableId = /PPTimetable_(\d+)_/.exec(tt)?.[1] ?? 'unknown';
  const refPath = arg('--ref') ?? join(RAIL, `PPTimetable_${timetableId}_ref_v4.xml.gz`);
  if (!existsSync(refPath)) throw new Error(`No reference file ${refPath}`);
  console.log(`Darwin timetable ${timetableId}`);

  const ref = readRefLines(gunzipSync(readFileSync(refPath)).toString('utf8').split('\n'));
  const reader = new JourneyReader();
  const rl = createInterface({ input: createReadStream(tt).pipe(createGunzip()), crlfDelay: Infinity });
  for await (const line of rl) reader.line(line);
  console.log(`${reader.journeys.length} passenger journeys`, reader.skipped);

  if (!existsSync(NAPTAN)) {
    console.log('Downloading NaPTAN rail stations…');
    const res = await fetch(NAPTAN_URL);
    if (!res.ok) throw new Error(`NaPTAN: HTTP ${res.status}`);
    mkdirSync(join(ROOT, '.cache/naptan'), { recursive: true });
    writeFileSync(NAPTAN, await res.text());
  }
  const naptan = readNaptanCsv(readFileSync(NAPTAN, 'utf8'));

  const tflPath = arg('--tfl') ?? newest(join(ROOT, 'dist/network'), /^network-\d+\.db$/);
  const tflStations = new Map<string, StationInfo>();
  const tflLines = new Map<string, { name: string; mode: string }>();
  const overgroundStops = new Map<string, Set<string>>();
  if (tflPath) {
    const db = new DatabaseSync(tflPath, { readOnly: true });
    for (const s of db.prepare("SELECT id, name, parent, lat, lon FROM stops WHERE id LIKE '910G%'").all() as unknown as StationInfo[]) tflStations.set(s.id, s);
    for (const l of db.prepare('SELECT id, name, mode FROM lines').all() as { id: string; name: string; mode: string }[]) tflLines.set(l.id, l);
    for (const r of db
      .prepare(
        `SELECT p.line_id, ps.stop_id FROM patterns p JOIN pattern_stops ps ON ps.pattern_id = p.id
          JOIN lines l ON l.id = p.line_id WHERE l.mode = 'overground'`,
      )
      .all() as { line_id: string; stop_id: string }[]) {
      const s = overgroundStops.get(r.line_id);
      if (s) s.add(r.stop_id);
      else overgroundStops.set(r.line_id, new Set([r.stop_id]));
    }
    db.close();
    console.log(`TfL snapshot ${tflPath.split('/').pop()}: ${tflStations.size} rail stations, ${overgroundStops.size} Overground lines`);
  } else console.warn('No TfL snapshot: stations come from NaPTAN only, and the Overground is one line.');

  const pack = buildRailPack({ journeys: reader.journeys, ref, naptan, tflStations, tflLines, overgroundStops });
  const worst = [...pack.unplaced].sort((a, b) => b[1] - a[1]).slice(0, 12);
  if (worst.length) console.warn('Calls at places with no known position (dropped), most frequent:', Object.fromEntries(worst));

  mkdirSync(OUT, { recursive: true });
  const file = `rail-${timetableId}.db`;
  const dbPath = join(OUT, file);
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  const attribution = 'Powered by National Rail Enquiries. Stations: NaPTAN, Department for Transport (Open Government Licence v3.0).';
  const createdAt = new Date().toISOString();
  writeRailPack(db, pack, { version: timetableId, createdAt, source: 'darwin', attribution });
  const osm = process.env.OSM_PBF ?? (existsSync(OSM) ? OSM : null);
  if (osm && tflPath) {
    const walks = railWalks(pack, tflPath, osm);
    db.exec('BEGIN');
    const ins = db.prepare('INSERT OR IGNORE INTO walks (from_stop, to_stop, metres) VALUES (?, ?, ?)');
    for (const w of walks) ins.run(w.from, w.to, w.metres);
    db.exec('COMMIT');
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('walkAttribution', 'Walking distances: © OpenStreetMap contributors (ODbL)');
    (pack.stats as Record<string, number>).walks = walks.length;
  } else console.warn('No OpenStreetMap extract or TfL snapshot: changes at rail stations use the straight-line guess.');
  db.exec('VACUUM');
  db.close();

  const bytes = readFileSync(dbPath);
  const manifest = {
    schemaVersion: 1,
    kind: 'rail',
    version: timetableId,
    createdAt,
    dates: pack.dates,
    file,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    attribution,
    stats: pack.stats,
  };
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  // Next to the network snapshot too, as its optional `rail` entry: what `npm run
  // network:serve` serves and the data repo publishes (the phone installs both).
  const netManifest = join(ROOT, 'dist/network/manifest.json');
  if (existsSync(netManifest)) {
    const m = JSON.parse(readFileSync(netManifest, 'utf8')) as Record<string, unknown>;
    const old = (m.rail as { file?: string } | undefined)?.file;
    copyFileSync(dbPath, join(ROOT, 'dist/network', file));
    if (old && old !== file) rmSync(join(ROOT, 'dist/network', old), { force: true });
    m.rail = { version: timetableId, file, bytes: bytes.length, sha256: manifest.sha256, attribution, dates: pack.dates };
    writeFileSync(netManifest, JSON.stringify(m, null, 2));
    console.log('Added to dist/network/manifest.json as its rail entry.');
  }
  console.log(`\n${file}: ${(bytes.length / 1e6).toFixed(1)} MB`, pack.stats, 'dates', pack.dates.join(' '));
}

/**
 * Walks from each rail station to the stops around it (rail or TfL), measured
 * along OpenStreetMap's paths like the TfL snapshot's own. Only pairs with a
 * rail station in them: TfL-to-TfL walks are already in the TfL snapshot.
 */
function railWalks(pack: RailPack, tflPath: string, osm: string): { from: string; to: string; metres: number }[] {
  const t0 = Date.now();
  const db = new DatabaseSync(tflPath, { readOnly: true });
  const doors = new Map<string, { lat: number; lon: number }[]>();
  for (const e of db.prepare('SELECT stop_id, lat, lon FROM entrances').all() as { stop_id: string; lat: number; lon: number }[]) {
    const l = doors.get(e.stop_id);
    if (l) l.push({ lat: e.lat, lon: e.lon });
    else doors.set(e.stop_id, [{ lat: e.lat, lon: e.lon }]);
  }
  const tfl = db
    .prepare('SELECT id, lat, lon, parent, modes FROM stops WHERE id IN (SELECT DISTINCT stop_id FROM tt_stops)')
    .all() as { id: string; lat: number; lon: number; parent: string | null; modes: string }[];
  db.close();
  const railIds = new Set(pack.stops.map((s) => s.id));
  // TfL stops near some rail station (a coarse grid is enough to pick them).
  const cell = (lat: number, lon: number) => `${Math.floor(lat / 0.005)}:${Math.floor(lon / 0.008)}`;
  const railCells = new Set<string>();
  for (const s of pack.stops) {
    const i = Math.floor(s.lat / 0.005);
    const j = Math.floor(s.lon / 0.008);
    for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) railCells.add(`${i + a}:${j + b}`);
  }
  const stops: WalkStop[] = [
    ...pack.stops.map((s) => ({ id: s.id, lat: s.lat, lon: s.lon, parent: s.parent, bus: false, access: doors.get(s.id) ?? [{ lat: s.lat, lon: s.lon }] })),
    ...tfl
      .filter((s) => !railIds.has(s.id) && railCells.has(cell(s.lat, s.lon)))
      .map((s) => ({ id: s.id, lat: s.lat, lon: s.lon, parent: s.parent, bus: s.modes === 'bus', access: doors.get(s.id) ?? [{ lat: s.lat, lon: s.lon }] })),
  ];
  const net = readWalkNet(osm);
  const { walks, stats } = computeWalks(net, stops);
  const kept = walks.filter((w) => railIds.has(w.from) || railIds.has(w.to));
  console.log(`Rail walks: ${kept.length} (pairs within ${PAIR_M} m) in ${((Date.now() - t0) / 1000).toFixed(0)} s`, stats);
  return kept;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
