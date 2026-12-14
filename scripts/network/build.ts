/**
 * Build the offline network snapshot from TfL open data.
 *
 *   npm run network:build            # uses cached TfL responses younger than 7 days
 *   npm run network:build -- --fresh # refetch everything
 *
 * Output (dist/network/): network-<version>.db and manifest.json. Serve them
 * locally with `npm run network:serve`, or publish both files anywhere static.
 *
 * A TfL key (TFL_APP_KEY or EXPO_PUBLIC_TFL_APP_KEY, read from the environment
 * or .env.local) makes it much faster; without one TfL rate-limits harder.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_VERSION, SnapshotBuilder, type TflRouteSequence, type TflStopPointTree, type TflTimetable } from './snapshot.ts';
import { computeWalks, readWalkNet, type WalkStop } from './walking.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const CACHE = join(ROOT, '.cache/tfl');
const OUT = join(ROOT, 'dist/network');
const MODES = ['tube', 'dlr', 'overground', 'elizabeth-line', 'tram', 'bus', 'national-rail'];
const DIRECTIONS = ['outbound', 'inbound'] as const;
/** App modes TfL publishes timetables for. Its rail lines (Elizabeth line, Overground) come back empty. */
const TIMETABLE_MODES = ['bus', 'tube', 'dlr', 'tram'];
const CACHE_MAX_AGE_MS = 7 * 24 * 3600_000;
/** Stations whose entrances are fetched: the timetabled ones that aren't bus stops. */
const ENTRANCE_MODES = ['tube', 'dlr', 'tram', 'overground', 'elizabeth'];
/** OpenStreetMap for Greater London (Geofabrik, updated daily). OSM_PBF overrides it (a local file). */
const OSM_URL = 'https://download.geofabrik.de/europe/united-kingdom/england/greater-london-latest.osm.pbf';
const OSM_CACHE = join(ROOT, '.cache/osm/greater-london-latest.osm.pbf');
const CONCURRENCY = 6;

const fresh = process.argv.includes('--fresh');
const appKey = process.env.TFL_APP_KEY || process.env.EXPO_PUBLIC_TFL_APP_KEY || readEnvLocal('EXPO_PUBLIC_TFL_APP_KEY');

function readEnvLocal(name: string): string | undefined {
  const p = join(ROOT, '.env.local');
  if (!existsSync(p)) return undefined;
  const line = readFileSync(p, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
  return line?.slice(name.length + 1).trim().replace(/^["']|["']$/g, '') || undefined;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJson(path: string, cacheName: string): Promise<unknown | null> {
  const cacheFile = join(CACHE, `${cacheName}.json`);
  if (!fresh && existsSync(cacheFile) && Date.now() - statSync(cacheFile).mtimeMs < CACHE_MAX_AGE_MS) {
    return JSON.parse(readFileSync(cacheFile, 'utf8'));
  }
  const url = new URL(`https://api.tfl.gov.uk${path}`);
  if (appKey) url.searchParams.set('app_key', appKey);
  for (let attempt = 0; attempt < 6; attempt++) {
    const res = await fetch(url, { headers: { Accept: 'application/json' } }).catch(() => null);
    if (res?.ok) {
      const body: unknown = await res.json();
      writeFileSync(cacheFile, JSON.stringify(body));
      return body;
    }
    if (res && res.status !== 429 && res.status < 500) {
      console.warn(`  skip ${path}: HTTP ${res.status}`);
      return null;
    }
    const retryAfter = Number(res?.headers.get('retry-after'));
    await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : 2000 * 2 ** attempt);
  }
  console.warn(`  give up ${path}`);
  return null;
}

async function pool<T>(items: readonly T[], n: number, fn: (x: T, i: number) => Promise<void>) {
  let next = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (next < items.length) {
        const i = next++;
        await fn(items[i]!, i);
      }
    }),
  );
}

async function main() {
  mkdirSync(CACHE, { recursive: true });
  mkdirSync(OUT, { recursive: true });
  console.log(`TfL key: ${appKey ? 'yes' : 'no (slower, rate-limited)'}`);

  const lines = (await getJson(`/Line/Mode/${MODES.join(',')}`, 'lines')) as { id?: string; modeName?: string }[] | null;
  if (!Array.isArray(lines)) throw new Error('Could not list lines');
  const ids = lines.flatMap((l) => (l.id ? [l.id] : []));
  console.log(`${ids.length} lines`);

  const builder = new SnapshotBuilder();
  const jobs = ids.flatMap((id) => DIRECTIONS.map((dir) => ({ id, dir })));
  let done = 0;
  await pool(jobs, CONCURRENCY, async ({ id, dir }) => {
    const seq = await getJson(`/Line/${encodeURIComponent(id)}/Route/Sequence/${dir}`, `seq-${id}-${dir}`);
    if (seq && typeof seq === 'object') builder.add(seq as TflRouteSequence);
    if (++done % 100 === 0 || done === jobs.length) console.log(`  ${done}/${jobs.length}`);
  });

  // Timetables: one call per line, direction and origin (journeys starting there).
  const origins = builder.timetableOrigins(TIMETABLE_MODES);
  console.log(`${origins.length} timetables`);
  done = 0;
  let empty = 0;
  await pool(origins, CONCURRENCY, async ({ lineId, direction, stopId }) => {
    const tt = await getJson(
      `/Line/${encodeURIComponent(lineId)}/Timetable/${encodeURIComponent(stopId)}?direction=${direction}`,
      `tt-${lineId}-${direction}-${stopId}`,
    );
    if (tt && typeof tt === 'object' && 'timetable' in tt) builder.addTimetable(tt as TflTimetable);
    else empty++;
    if (++done % 200 === 0 || done === origins.length) console.log(`  ${done}/${origins.length}`);
  });
  if (empty) console.log(`  ${empty} origins without a timetable`);
  // Entrances: one stop point tree per station.
  const stations = builder.timetabledStations(ENTRANCE_MODES);
  console.log(`${stations.length} stations: entrances`);
  await pool(stations, CONCURRENCY, async (id) => {
    const tree = await getJson(`/StopPoint/${encodeURIComponent(id)}`, `sp-${id}`);
    if (tree && typeof tree === 'object') builder.addEntrances(id, tree as TflStopPointTree);
  });
  if (builder.unknownDays.size) console.warn('  unread schedule names (skipped):', Object.fromEntries(builder.unknownDays));

  const now = new Date();
  const version = now.toISOString().replace(/[-:T]/g, '').slice(0, 12); // YYYYMMDDHHmm, UTC
  const file = `network-${version}.db`;
  const dbPath = join(OUT, file);
  rmSync(dbPath, { force: true });
  const db = new DatabaseSync(dbPath);
  // Exact statements required by TfL's transport data licence (checked Dec 2026).
  const attribution =
    'Powered by TfL Open Data. Contains OS data © Crown copyright and database rights 2016 and Geomni UK Map data © and database rights [2019].';
  const stats = builder.write(db, { version, createdAt: now.toISOString(), source: 'tfl', attribution });
  const osm = await osmExtract();
  if (osm) {
    stats.walks = addWalks(db, osm);
    db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('walkAttribution', 'Walking distances: © OpenStreetMap contributors (ODbL)');
  } else console.warn('No OpenStreetMap extract: changes keep the straight-line guess.');
  // Fingerprint of the network itself (not of version/date), so a publisher can skip
  // releases where nothing changed and phones don't re-download identical data.
  const content = createHash('sha256');
  for (const table of ['lines', 'stops', 'patterns', 'pattern_stops', 'shapes', 'tt_routes', 'tt_stops', 'tt_schedules', 'entrances', 'walks']) {
    for (const row of db.prepare(`SELECT * FROM ${table} ORDER BY 1, 2`).all()) content.update(JSON.stringify(row));
  }
  const contentHash = content.digest('hex');
  db.exec('VACUUM');
  db.close();

  const bytes = readFileSync(dbPath);
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    version,
    createdAt: now.toISOString(),
    file,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    contentHash,
    attribution,
    stats,
  };
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2));
  console.log(`\n${file}: ${(bytes.length / 1e6).toFixed(1)} MB`, stats);
}

/** The London extract: OSM_PBF, else a cached download younger than a week (refetched with --fresh). */
async function osmExtract(): Promise<string | null> {
  if (process.env.OSM_PBF) return process.env.OSM_PBF;
  if (!fresh && existsSync(OSM_CACHE) && Date.now() - statSync(OSM_CACHE).mtimeMs < CACHE_MAX_AGE_MS) return OSM_CACHE;
  console.log('Downloading OpenStreetMap (Greater London)…');
  const res = await fetch(OSM_URL).catch(() => null);
  if (!res?.ok) {
    console.warn(`  OpenStreetMap download failed${res ? `: HTTP ${res.status}` : ''}`);
    return existsSync(OSM_CACHE) ? OSM_CACHE : null;
  }
  mkdirSync(join(ROOT, '.cache/osm'), { recursive: true });
  writeFileSync(OSM_CACHE, Buffer.from(await res.arrayBuffer()));
  return OSM_CACHE;
}

/** Measure walks between nearby timetabled stops (entrance to entrance where known) and store them. */
function addWalks(db: DatabaseSync, osm: string): number {
  const t0 = Date.now();
  const net = readWalkNet(osm);
  const rows = db
    .prepare('SELECT id, lat, lon, parent, modes FROM stops WHERE id IN (SELECT DISTINCT stop_id FROM tt_stops) ORDER BY id')
    .all() as { id: string; lat: number; lon: number; parent: string | null; modes: string }[];
  const doors = new Map<string, { lat: number; lon: number }[]>();
  for (const e of db.prepare('SELECT stop_id, lat, lon FROM entrances').all() as { stop_id: string; lat: number; lon: number }[]) {
    const l = doors.get(e.stop_id);
    if (l) l.push({ lat: e.lat, lon: e.lon });
    else doors.set(e.stop_id, [{ lat: e.lat, lon: e.lon }]);
  }
  const stops: WalkStop[] = rows.map((r) => ({
    id: r.id,
    lat: r.lat,
    lon: r.lon,
    parent: r.parent,
    bus: r.modes === 'bus',
    access: doors.get(r.id) ?? [{ lat: r.lat, lon: r.lon }],
  }));
  const { walks, stats } = computeWalks(net, stops);
  db.exec('BEGIN');
  const ins = db.prepare('INSERT INTO walks (from_stop, to_stop, metres) VALUES (?, ?, ?)');
  for (const w of walks) ins.run(w.from, w.to, w.metres);
  db.exec('COMMIT');
  console.log(`Walks: ${walks.length} in ${((Date.now() - t0) / 1000).toFixed(0)} s`, stats);
  return walks.length;
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
