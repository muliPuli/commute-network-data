/**
 * Turns a GTFS timetable into an offline network pack: the same tables as the
 * London snapshot (scripts/network/snapshot.ts), so the app reads both alike.
 * Knows nothing about any city, and does no I/O apart from the database it
 * writes to, so tests can run it on a few lines of CSV.
 *
 * This file must not import app code (it runs under plain Node).
 */
import { encodePolyline, groupKeys, SCHEMA_SQL, SCHEMA_VERSION, shortHash, type SnapshotDb } from '../network/snapshot.ts';

export type Row = Record<string, string>;

/** One CSV record's fields. Quotes are rare in GTFS, so lines without any take the fast path. */
export function splitCsv(line: string): string[] {
  if (!line.includes('"')) return line.split(',');
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i]!;
    if (quoted) {
      if (c !== '"') field += c;
      else if (line[i + 1] === '"') {
        field += '"';
        i++;
      } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ',') {
      out.push(field);
      field = '';
    } else field += c;
  }
  out.push(field);
  return out;
}

/** Column positions from a header line (byte order mark tolerated). */
export function header(line: string): Map<string, number> {
  return new Map(splitCsv(line.replace(/^\uFEFF/, '')).map((name, i) => [name.trim(), i]));
}

/** "08:03:30" (may pass 24:00) as minutes, or NaN. */
export function minutesOf(time: string | undefined): number {
  const p = (time ?? '').split(':');
  return p.length === 3 ? Number(p[0]) * 60 + Number(p[1]) + Number(p[2]) / 60 : NaN;
}

/** App mode of a GTFS route type (basic and extended). Trolleybuses count as buses, suburban railways as rail. */
export function modeOf(routeType: string): string {
  const t = Number(routeType);
  if (t === 0 || (t >= 900 && t < 1000)) return 'tram';
  if (t === 1 || (t >= 400 && t < 500)) return 'tube';
  if (t === 2 || (t >= 100 && t < 200)) return 'rail';
  if (t === 3 || t === 11 || (t >= 700 && t < 900)) return 'bus';
  return 'other';
}

/** 20261223 -> 2026-12-23, the form the app compares. */
export const isoDate = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
const weekday = (iso: string) => new Date(`${iso}T00:00:00Z`).getUTCDay();

interface Trip {
  line: string;
  direction: string;
  shape: string;
  service: string;
}
interface Call {
  stop: string;
  seq: number;
  at: number;
}
interface Pattern {
  lineId: string;
  direction: string;
  stopIds: string[];
  /** Vehicle-days run: tells the everyday route from a diversion. */
  runs: number;
  shapes: Map<string, number>;
}
interface TtRoute {
  line: string;
  direction: string;
  stops: string[];
  offsets: number[];
  /** Departure minute from the origin -> the dates it runs, as a bitmask over `dates`. */
  departures: Map<number, bigint>;
}

export interface GtfsStats {
  lines: number;
  stops: number;
  trips: number;
  patterns: number;
  shapes: number;
  timetableRoutes: number;
  schedules: number;
  dateSets: number;
  departures: number;
}

/**
 * A pattern running less than this share of its line and direction (a
 * diversion, a depot run) counts as the same service as the main one it
 * shares most stops with, so the board doesn't list it separately.
 */
const MINOR_SHARE = 0.05;

/** Feed the files in this order: routes, stops, calendars, trips, stop times, then shapes. */
export class GtfsPackBuilder {
  private readonly prefix: string;
  private lines = new Map<string, { name: string; mode: string; type: string; color: string | null; textColor: string | null }>();
  private stops = new Map<string, { name: string; parent: string | null; lat: number; lon: number; modes: Set<string> }>();
  private calendars: Row[] = [];
  private exceptions: Row[] = [];
  private services: Map<string, bigint> | null = null;
  private dateList: string[] = [];
  private trips = new Map<string, Trip>();
  private seen = new Set<string>();
  private current: { trip: string; calls: Call[] } | null = null;
  private patterns = new Map<string, Pattern>();
  private routes = new Map<string, TtRoute>();
  private shapePoints = new Map<string, { seq: number; lat: number; lon: number }[]>();
  private wantedShapes: Set<string> | null = null;
  /** Trips left out, by reason (for the build log). */
  readonly skipped = { notRunning: 0, unknownStop: 0, tooShort: 0, badTimes: 0 };
  private tripCount = 0;

  constructor(opts: { prefix: string }) {
    this.prefix = opts.prefix;
  }

  addRoute(r: Row): void {
    if (!r.route_id) return;
    const hex = (c: string | undefined) => (c && /^[0-9a-f]{6}$/i.test(c) ? c.toUpperCase() : null);
    this.lines.set(this.prefix + r.route_id, {
      name: r.route_short_name || r.route_long_name || r.route_id,
      mode: modeOf(r.route_type ?? ''),
      type: r.route_type ?? '',
      color: hex(r.route_color),
      textColor: hex(r.route_text_color),
    });
  }

  addStop(r: Row): void {
    const lat = Number(r.stop_lat);
    const lon = Number(r.stop_lon);
    if (!r.stop_id || !r.stop_lat || !r.stop_lon || !Number.isFinite(lat) || !Number.isFinite(lon)) return;
    this.stops.set(this.prefix + r.stop_id, {
      name: (r.stop_name || r.stop_id).replace(/\s+/g, ' ').trim(),
      parent: r.parent_station ? this.prefix + r.parent_station : null,
      lat,
      lon,
      modes: new Set(),
    });
  }

  addCalendar(r: Row): void {
    this.calendars.push(r);
  }

  addCalendarDate(r: Row): void {
    this.exceptions.push(r);
  }

  /** The days each service runs, from weekly calendars and dated exceptions. */
  private serviceDays(): Map<string, bigint> {
    if (this.services) return this.services;
    const days = new Map<string, Set<string>>();
    const of = (id: string) => days.get(id) ?? days.set(id, new Set()).get(id)!;
    const names = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
    for (const c of this.calendars) {
      const end = isoDate(c.end_date ?? '');
      const d = new Date(`${isoDate(c.start_date ?? '')}T00:00:00Z`);
      for (; !Number.isNaN(d.getTime()); d.setUTCDate(d.getUTCDate() + 1)) {
        const iso = d.toISOString().slice(0, 10);
        if (iso > end) break;
        if (c[names[d.getUTCDay()]!] === '1') of(c.service_id!).add(iso);
      }
    }
    for (const x of this.exceptions) {
      if (x.exception_type === '1') of(x.service_id!).add(isoDate(x.date!));
      else if (x.exception_type === '2') days.get(x.service_id!)?.delete(isoDate(x.date!));
    }
    // Every day in the feed, past ones too: the same feed must always give the same pack.
    this.dateList = [...new Set([...days.values()].flatMap((s) => [...s]))].sort();
    const bit = new Map(this.dateList.map((d, i) => [d, 1n << BigInt(i)]));
    this.services = new Map([...days].map(([id, s]) => [id, [...s].reduce((m, d) => m | (bit.get(d) ?? 0n), 0n)]));
    return this.services;
  }

  addTrip(r: Row): void {
    if (!(this.serviceDays().get(r.service_id ?? '') ?? 0n)) {
      this.skipped.notRunning++;
      return;
    }
    this.trips.set(r.trip_id!, {
      line: this.prefix + r.route_id,
      direction: r.direction_id === '1' ? '1' : '0',
      shape: r.shape_id ?? '',
      service: r.service_id!,
    });
  }

  /** Stop times must come grouped by trip (feeds do); their order within a trip doesn't matter. */
  addStopTime(trip: string, stop: string, arrival: string, departure: string, seq: string): void {
    if (this.current?.trip !== trip) {
      this.endTrip();
      if (this.seen.has(trip)) throw new Error(`stop_times isn't grouped by trip (${trip} comes back)`);
      this.seen.add(trip);
      this.current = { trip, calls: [] };
    }
    this.current!.calls.push({ stop: this.prefix + stop, seq: Number(seq), at: minutesOf(departure || arrival) });
  }

  private endTrip(): void {
    const cur = this.current;
    this.current = null;
    const trip = cur && this.trips.get(cur.trip);
    if (!cur || !trip || !this.lines.has(trip.line)) return;
    const calls = cur.calls.sort((a, b) => a.seq - b.seq);
    if (calls.length < 2) return void this.skipped.tooShort++;
    if (calls.some((c) => !this.stops.has(c.stop))) return void this.skipped.unknownStop++;
    // Half a minute is as fine as the app shows; finer would only multiply the routes stored.
    const start = Math.round(calls[0]!.at * 2) / 2;
    const offsets = calls.map((c) => Math.round(c.at * 2) / 2 - start);
    if (offsets.some((o, i) => !Number.isFinite(o) || (i > 0 && o < offsets[i - 1]!))) return void this.skipped.badTimes++;

    const mask = this.serviceDays().get(trip.service)!;
    const stops = calls.map((c) => c.stop);
    const mode = this.lines.get(trip.line)!.mode;
    for (const s of stops) this.stops.get(s)!.modes.add(mode);
    this.tripCount++;

    const list = stops.join(',');
    const pkey = `${trip.line}:${trip.direction}:${shortHash(list)}`;
    let p = this.patterns.get(pkey);
    if (!p) this.patterns.set(pkey, (p = { lineId: trip.line, direction: trip.direction, stopIds: stops, runs: 0, shapes: new Map() }));
    const runs = bits(mask);
    p.runs += runs;
    if (trip.shape) p.shapes.set(trip.shape, (p.shapes.get(trip.shape) ?? 0) + runs);

    const rkey = `${trip.line}|${trip.direction}|${list}|${offsets.join(',')}`;
    let r = this.routes.get(rkey);
    if (!r) this.routes.set(rkey, (r = { line: trip.line, direction: trip.direction, stops, offsets, departures: new Map() }));
    r.departures.set(start, (r.departures.get(start) ?? 0n) | mask);
  }

  private groupsOnce: Map<string, string> | null = null;
  private groups(): Map<string, string> {
    return (this.groupsOnce ??= serviceGroups(this.patterns));
  }

  /** Call once every stop time is in. Only the shapes worth drawing are kept: each main pattern's usual one. */
  addShapePoint(shape: string, seq: string, lat: string, lon: string): void {
    this.endTrip();
    this.wantedShapes ??= new Set(this.mainShapes().map((s) => s.shape));
    if (!this.wantedShapes.has(shape)) return;
    const l = this.shapePoints.get(shape);
    const p = { seq: Number(seq), lat: Number(lat), lon: Number(lon) };
    if (l) l.push(p);
    else this.shapePoints.set(shape, [p]);
  }

  private mainShapes(): { lineId: string; direction: string; shape: string }[] {
    return [...this.patterns].flatMap(([key, p]) => {
      if (this.groups().get(key) !== key) return [];
      const top = [...p.shapes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))[0];
      return top ? [{ lineId: p.lineId, direction: p.direction, shape: top[0] }] : [];
    });
  }

  /** Service dates covered. */
  get dates(): readonly string[] {
    this.serviceDays();
    return this.dateList;
  }

  write(db: SnapshotDb, meta: Record<string, string>): GtfsStats {
    this.endTrip();
    db.exec(SCHEMA_SQL);
    // A city's schedules share few distinct sets of dates, so each is stored once.
    db.exec(`
CREATE TABLE tt_dates (id INTEGER PRIMARY KEY, dates TEXT NOT NULL);  -- YYYY-MM-DD, comma-separated
ALTER TABLE tt_schedules ADD COLUMN date_set INTEGER;                 -- runs only on these tt_dates
ALTER TABLE stops ADD COLUMN search TEXT;                             -- the name without accents, lowercase
CREATE TABLE line_details (line_id TEXT PRIMARY KEY, gtfs_type TEXT NOT NULL, color TEXT, text_color TEXT);
PRAGMA user_version = ${SCHEMA_VERSION};
BEGIN`);

    const usedStops = new Set([...this.patterns.values()].flatMap((p) => p.stopIds));
    const usedLines = new Set([...this.patterns.values()].map((p) => p.lineId));
    const box = [90, 180, -90, -180];
    for (const id of usedStops) {
      const s = this.stops.get(id)!;
      box[0] = Math.min(box[0]!, s.lat);
      box[1] = Math.min(box[1]!, s.lon);
      box[2] = Math.max(box[2]!, s.lat);
      box[3] = Math.max(box[3]!, s.lon);
    }

    const m = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    const all = { ...meta, schemaVersion: String(SCHEMA_VERSION), bbox: box.map(round6).join(','), dates: this.dateList.join(',') };
    for (const [k, v] of Object.entries(all)) m.run(k, v);

    const l = db.prepare('INSERT INTO lines (id, name, mode) VALUES (?, ?, ?)');
    const ld = db.prepare('INSERT INTO line_details (line_id, gtfs_type, color, text_color) VALUES (?, ?, ?, ?)');
    for (const [id, x] of sorted(this.lines)) {
      if (!usedLines.has(id)) continue;
      l.run(id, x.name, x.mode);
      ld.run(id, x.type, x.color, x.textColor);
    }

    const s = db.prepare('INSERT INTO stops (id, name, code, towards, parent, lat, lon, modes, search) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?, ?)');
    for (const [id, x] of sorted(this.stops)) {
      if (usedStops.has(id)) s.run(id, x.name, x.parent, round6(x.lat), round6(x.lon), [...x.modes].sort().join(','), plain(x.name));
    }

    const p = db.prepare(
      'INSERT INTO patterns (id, key, group_key, line_id, direction, name, destination, last_stop, stop_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const ps = db.prepare('INSERT INTO pattern_stops (pattern_id, seq, stop_id) VALUES (?, ?, ?)');
    let pid = 0;
    for (const [key, x] of sorted(this.patterns)) {
      pid++;
      const last = x.stopIds[x.stopIds.length - 1]!;
      const to = this.stops.get(last)!.name;
      p.run(pid, key, this.groups().get(key)!, x.lineId, x.direction, `${this.stops.get(x.stopIds[0]!)!.name} – ${to}`, to, last, x.stopIds.length);
      x.stopIds.forEach((id, i) => ps.run(pid, i, id));
    }

    const sh = db.prepare('INSERT INTO shapes (line_id, direction, polyline) VALUES (?, ?, ?)');
    const drawn = new Set<string>();
    for (const x of this.mainShapes().sort((a, b) => cmp(a.lineId, b.lineId) || cmp(a.direction, b.direction) || cmp(a.shape, b.shape))) {
      const pts = this.shapePoints.get(x.shape)?.sort((a, b) => a.seq - b.seq);
      const key = `${x.lineId}|${x.direction}|${x.shape}`;
      if (!pts || pts.length < 2 || drawn.has(key)) continue;
      drawn.add(key);
      sh.run(x.lineId, x.direction, encodePolyline(pts.map((q) => [q.lat, q.lon] as const)));
    }

    const tr = db.prepare('INSERT INTO tt_routes (id, line_id, direction, origin, last_stop) VALUES (?, ?, ?, ?, ?)');
    const ts = db.prepare('INSERT INTO tt_stops (route_id, seq, stop_id, minutes) VALUES (?, ?, ?, ?)');
    const sc = db.prepare('INSERT INTO tt_schedules (route_id, days, school, departures, frequent, date_set) VALUES (?, ?, 0, ?, NULL, ?)');
    const td = db.prepare('INSERT INTO tt_dates (id, dates) VALUES (?, ?)');
    const sets = new Map<bigint, { id: number; days: number }>();
    const setOf = (mask: bigint) => {
      let v = sets.get(mask);
      if (!v) {
        const dates = this.dateList.filter((_, i) => (mask >> BigInt(i)) & 1n);
        v = { id: sets.size + 1, days: dates.reduce((d, x) => d | (1 << weekday(x)), 0) };
        sets.set(mask, v);
        td.run(v.id, dates.join(','));
      }
      return v;
    };
    let rid = 0;
    let schedules = 0;
    let departures = 0;
    for (const [, r] of sorted(this.routes)) {
      rid++;
      tr.run(rid, r.line, r.direction, r.stops[0]!, r.stops[r.stops.length - 1]!);
      r.stops.forEach((id, i) => ts.run(rid, i, id, r.offsets[i]!));
      const byDates = new Map<bigint, number[]>();
      for (const [t, mask] of [...r.departures].sort((a, b) => a[0] - b[0])) {
        const list = byDates.get(mask);
        if (list) list.push(t);
        else byDates.set(mask, [t]);
      }
      for (const [mask, times] of [...byDates].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
        const set = setOf(mask);
        sc.run(rid, set.days, times.join(','), set.id);
        schedules++;
        departures += times.length;
      }
    }
    db.exec('COMMIT');
    return {
      lines: usedLines.size,
      stops: usedStops.size,
      trips: this.tripCount,
      patterns: pid,
      shapes: drawn.size,
      timetableRoutes: rid,
      schedules,
      dateSets: sets.size,
      departures,
    };
  }
}

/** groupKeys (short workings join the longer route), then rare variants join the main pattern they overlap most. */
export function serviceGroups(
  patterns: ReadonlyMap<string, { lineId: string; direction: string; stopIds: string[]; runs: number }>,
): Map<string, string> {
  const byLine = new Map<string, string[]>();
  for (const [key, p] of patterns) {
    const k = `${p.lineId}|${p.direction}`;
    byLine.set(k, [...(byLine.get(k) ?? []), key]);
  }
  const major = new Map<string, { lineId: string; direction: string; stopIds: string[] }>();
  const minor: { key: string; mains: string[] }[] = [];
  for (const keys of byLine.values()) {
    const total = keys.reduce((n, k) => n + patterns.get(k)!.runs, 0);
    const mains = keys.filter((k) => patterns.get(k)!.runs >= total * MINOR_SHARE);
    // Nothing stands out (many equal variants): treat them all alike.
    if (mains.length === 0) mains.push(...keys);
    for (const k of mains) major.set(k, patterns.get(k)!);
    for (const k of keys) if (!mains.includes(k)) minor.push({ key: k, mains });
  }
  const out = groupKeys(major);
  for (const { key, mains } of minor) {
    const stops = new Set(patterns.get(key)!.stopIds);
    let best = key;
    let most = 0;
    for (const m of mains) {
      const shared = patterns.get(m)!.stopIds.filter((s) => stops.has(s)).length;
      if (shared > most) [best, most] = [out.get(m)!, shared];
    }
    out.set(key, best);
  }
  return out;
}

/** For searching: "Örs vezér tere" as "ors vezer tere". */
export const plain = (s: string) => s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

function bits(mask: bigint): number {
  let n = 0;
  for (let m = mask; m > 0n; m >>= 1n) if (m & 1n) n++;
  return n;
}
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const sorted = <V,>(m: ReadonlyMap<string, V>) => [...m].sort(([a], [b]) => cmp(a, b));
const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
