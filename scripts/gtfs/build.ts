/**
 * Build a city's offline pack from its GTFS timetable (see cities.ts).
 *
 *   npm run city:build -- budapest                 # downloads the timetable (kept a day in .cache/gtfs)
 *   npm run city:build -- budapest --zip <file>    # from a file you already have
 *
 * Output (dist/network/<city>/): network-<version>.db and manifest.json, which
 * `npm run network:serve` serves beside London's. Needs the `unzip` command.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';

import { SCHEMA_VERSION } from '../network/snapshot.ts';
import { CITIES } from './cities.ts';
import { GtfsPackBuilder, header, splitCsv, type Row } from './gtfs.ts';

const ROOT = resolve(import.meta.dirname, '../..');
const DAY_MS = 24 * 3600_000;

const args = process.argv.slice(2);
const zipArg = args.includes('--zip') ? args[args.indexOf('--zip') + 1] : undefined;
const city = CITIES.find((c) => c.id === args[0]);

/** Stream one file of the zip, line by line, with its column positions. */
async function eachLine(zip: string, name: string, use: (fields: string[], col: Map<string, number>) => void): Promise<void> {
  const child = spawn('unzip', ['-p', zip, name], { stdio: ['ignore', 'pipe', 'inherit'] });
  const done = new Promise<number | null>((res, rej) => child.on('error', rej).on('close', res));
  let col: Map<string, number> | null = null;
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line) continue;
    if (!col) col = header(line);
    else use(splitCsv(line), col);
  }
  const code = await done;
  if (code !== 0) throw new Error(`unzip ${name}: exit ${code}`);
}

const eachRow = (zip: string, name: string, use: (r: Row) => void) =>
  eachLine(zip, name, (f, col) => {
    const r: Row = {};
    for (const [k, i] of col) r[k] = f[i] ?? '';
    use(r);
  });

async function timetable(): Promise<string> {
  if (zipArg) return resolve(zipArg);
  const dir = join(ROOT, '.cache/gtfs');
  const path = join(dir, `${city!.id}.zip`);
  if (existsSync(path) && Date.now() - statSync(path).mtimeMs < DAY_MS) return path;
  console.log(`Downloading ${city!.url}`);
  const res = await fetch(city!.url);
  if (!res.ok) throw new Error(`Timetable download: HTTP ${res.status}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${path}.part`, Buffer.from(await res.arrayBuffer()));
  renameSync(`${path}.part`, path);
  return path;
}

async function main() {
  if (!city) throw new Error(`Which city? One of: ${CITIES.map((c) => c.id).join(', ')}`);
  const t0 = Date.now();
  const zip = await timetable();
  const files = new Set(execFileSync('unzip', ['-Z1', zip], { encoding: 'utf8' }).split('\n'));
  const b = new GtfsPackBuilder({ prefix: city.idPrefix });

  await eachRow(zip, 'routes.txt', (r) => b.addRoute(r));
  await eachRow(zip, 'stops.txt', (r) => b.addStop(r));
  if (files.has('calendar.txt')) await eachRow(zip, 'calendar.txt', (r) => b.addCalendar(r));
  if (files.has('calendar_dates.txt')) await eachRow(zip, 'calendar_dates.txt', (r) => b.addCalendarDate(r));
  await eachRow(zip, 'trips.txt', (r) => b.addTrip(r));
  await eachLine(zip, 'stop_times.txt', (f, c) =>
    b.addStopTime(f[c.get('trip_id')!]!, f[c.get('stop_id')!]!, f[c.get('arrival_time')!]!, f[c.get('departure_time')!]!, f[c.get('stop_sequence')!]!),
  );
  if (files.has('shapes.txt')) {
    await eachLine(zip, 'shapes.txt', (f, c) =>
      b.addShapePoint(f[c.get('shape_id')!]!, f[c.get('shape_pt_sequence')!]!, f[c.get('shape_pt_lat')!]!, f[c.get('shape_pt_lon')!]!),
    );
  }

  const now = new Date();
  const version = now.toISOString().replace(/[-:T]/g, '').slice(0, 12); // YYYYMMDDHHmm, UTC
  const out = join(ROOT, 'dist/network', city.id);
  mkdirSync(out, { recursive: true });
  const file = `network-${version}.db`;
  const path = join(out, file);
  rmSync(path, { force: true });
  const db = new DatabaseSync(path);
  const stats = b.write(db, {
    version,
    createdAt: now.toISOString(),
    source: city.source,
    timezone: city.timezone,
    attribution: city.attribution,
  });
  const hashOf = (tables: string[]) => {
    const h = createHash('sha256');
    for (const t of tables) for (const row of db.prepare(`SELECT * FROM ${t} ORDER BY 1, 2`).iterate()) h.update(JSON.stringify(row));
    return h.digest('hex');
  };
  // What the map draws changes far less often than the times: the app redraws only when this does.
  const mapHash = hashOf(['lines', 'stops', 'shapes']);
  const contentHash = hashOf(['lines', 'stops', 'patterns', 'pattern_stops', 'shapes', 'tt_routes', 'tt_stops', 'tt_schedules', 'tt_dates']);
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run('mapVersion', mapHash.slice(0, 16));
  db.exec('VACUUM');
  db.close();

  const today = now.toISOString().slice(0, 10);
  const low = Object.entries(city.atLeast).filter(([k, min]) => stats[k as keyof typeof city.atLeast] < min);
  if (low.length || !b.dates.some((d) => d >= today)) {
    rmSync(path);
    console.error(stats, 'dates', b.dates[0], '–', b.dates[b.dates.length - 1]);
    throw new Error(low.length ? `Timetable looks incomplete: too few ${low.map(([k]) => k).join(', ')}` : 'Timetable has no dates from today on');
  }

  const bytes = readFileSync(path);
  writeFileSync(
    join(out, 'manifest.json'),
    JSON.stringify(
      {
        schemaVersion: SCHEMA_VERSION,
        region: city.id,
        version,
        createdAt: now.toISOString(),
        file,
        bytes: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
        contentHash,
        attribution: city.attribution,
        dates: b.dates,
        stats,
      },
      null,
      2,
    ),
  );
  for (const f of readdirSync(out)) if (/^network-\d{12}\.db$/.test(f) && f !== file) rmSync(join(out, f));
  console.log(`${file}: ${(bytes.length / 1e6).toFixed(1)} MB in ${((Date.now() - t0) / 1000).toFixed(0)} s`, stats, 'left out', b.skipped);
  console.log(`Dates ${b.dates[0]} – ${b.dates[b.dates.length - 1]}`);
}

main().catch((e: unknown) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
