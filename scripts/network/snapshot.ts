/**
 * Builds the offline network snapshot: one SQLite file with stops, lines,
 * route patterns (line + direction + branch, as an ordered stop list) and line
 * shapes. Pure apart from the database it writes to, so tests can run it
 * against an in-memory database with fixture responses.
 *
 * This file must not import app code (it runs under plain Node), and the app
 * reads the result through src/storage/network. Bump SCHEMA_VERSION on any
 * incompatible change; the app ignores snapshots with a schema it doesn't know.
 */

export const SCHEMA_VERSION = 1;

/** The subset of node:sqlite's DatabaseSync this module uses. */
export interface SnapshotDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: (string | number | null)[]): unknown };
}

/** TfL route-sequence response, only the fields we read. */
export interface TflRouteSequence {
  lineId?: string;
  lineName?: string;
  direction?: string;
  mode?: string;
  lineStrings?: string[];
  stopPointSequences?: {
    stopPoint?: {
      id?: string;
      name?: string;
      stopLetter?: string | null;
      towards?: string | null;
      topMostParentId?: string;
      lat?: number;
      lon?: number;
    }[];
  }[];
  orderedLineRoutes?: { name?: string; naptanIds?: string[]; serviceType?: string }[];
}

/** Same mapping as src/providers/tfl/mappers.ts (kept separate: this runs under Node). */
const MODE_MAP: Record<string, string> = {
  bus: 'bus',
  tube: 'tube',
  dlr: 'dlr',
  overground: 'overground',
  'elizabeth-line': 'elizabeth',
  tram: 'tram',
  'national-rail': 'rail',
};
export const toMode = (tfl: string | undefined) => (tfl && MODE_MAP[tfl]) || 'other';

/** TfL stop point tree (GET /StopPoint/{id}), only the fields we read. */
export interface TflStopPointTree {
  naptanId?: string;
  stopType?: string;
  lat?: number;
  lon?: number;
  children?: TflStopPointTree[];
}

/**
 * A station's entrances. TfL answers with the whole interchange and doesn't
 * always file entrances under their own station (Bank: the Tube's 13 sit
 * under the DLR), but their ids carry the station's code: 940GZZLUBNK's are
 * 4900ZZLUBNK2, 4900ZZLUBNK3… So: entrances named for the station, wherever
 * they are; else those under the station's node. Never the rest of the
 * interchange (Canary Wharf: 10 entrances, 4 of them the DLR's).
 */
export function entrancesOf(tree: TflStopPointTree, stopId: string): { lat: number; lon: number }[] {
  const all: { node: TflStopPointTree; under: boolean }[] = [];
  const walk = (n: TflStopPointTree, under: boolean) => {
    const here = under || n.naptanId === stopId;
    if (/Entrance$/.test(n.stopType ?? '') && typeof n.lat === 'number' && typeof n.lon === 'number') all.push({ node: n, under: here });
    for (const c of n.children ?? []) walk(c, here);
  };
  walk(tree, false);
  const prefix = `4900${stopId.slice(4)}`;
  const named = all.filter((e) => e.node.naptanId?.startsWith(prefix));
  const picked = named.length > 0 ? named : all.filter((e) => e.under);
  const out = new Map<string, { lat: number; lon: number }>();
  for (const { node } of picked) {
    const lat = round6(node.lat!);
    const lon = round6(node.lon!);
    out.set(`${lat},${lon}`, { lat, lon });
  }
  return [...out.values()].sort((a, b) => a.lat - b.lat || a.lon - b.lon);
}

/**
 * Walking (added without a schema bump, like timetables): station entrances,
 * and walking distances between stops along OpenStreetMap's paths (see
 * walking.ts). Older readers ignore both; without them the app measures
 * straight lines to the stop's point.
 */
export const WALKING_SQL = `
CREATE TABLE entrances (
  stop_id TEXT NOT NULL,
  lat     REAL NOT NULL,
  lon     REAL NOT NULL
);
CREATE INDEX entrances_stop ON entrances(stop_id);
CREATE TABLE walks (
  from_stop TEXT NOT NULL,
  to_stop   TEXT NOT NULL,
  metres    INTEGER NOT NULL,
  PRIMARY KEY (from_stop, to_stop)
) WITHOUT ROWID;
`;

/**
 * Timetables (added without a schema bump: the tables are new and optional, so
 * older readers ignore them). One tt_route is one way a journey runs from its
 * origin: the stops after it, with minutes from the origin. Its schedules hold
 * the departures from the origin per set of days.
 */
export const TIMETABLE_SQL = `
CREATE TABLE tt_routes (
  id        INTEGER PRIMARY KEY,
  line_id   TEXT NOT NULL,
  direction TEXT NOT NULL,
  origin    TEXT NOT NULL,
  last_stop TEXT NOT NULL
);
CREATE TABLE tt_stops (
  route_id INTEGER NOT NULL,
  seq      INTEGER NOT NULL,
  stop_id  TEXT NOT NULL,
  minutes  REAL NOT NULL               -- from the origin's departure
  , PRIMARY KEY (route_id, seq)
) WITHOUT ROWID;
CREATE INDEX tt_stops_stop ON tt_stops(stop_id);
CREATE TABLE tt_schedules (
  route_id   INTEGER NOT NULL,
  days       INTEGER NOT NULL,         -- bit per weekday of the service day, 1 = Sunday … 64 = Saturday
  school     INTEGER NOT NULL,         -- 0 = any day, 1 = schooldays only, 2 = school holidays only
  departures TEXT NOT NULL,            -- minutes after the service day's midnight (may pass 1440), comma-separated
  frequent   TEXT                      -- "from-to:min-max;…" periods run as "every min–max minutes"
);
CREATE INDEX tt_schedules_route ON tt_schedules(route_id);
`;

export const SCHEMA_SQL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE lines (id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL);
CREATE TABLE stops (
  id      TEXT PRIMARY KEY,   -- provider-native id (NaPTAN)
  name    TEXT NOT NULL,
  code    TEXT,               -- bus stop letter
  towards TEXT,
  parent  TEXT,               -- station or stop cluster
  lat     REAL NOT NULL,
  lon     REAL NOT NULL,
  modes   TEXT NOT NULL       -- comma-separated app modes served here
);
CREATE INDEX stops_lat_lon ON stops(lat, lon);
CREATE TABLE patterns (
  id          INTEGER PRIMARY KEY,
  key         TEXT NOT NULL UNIQUE,  -- line:direction:hash of the stop list
  group_key   TEXT NOT NULL,         -- key of the longest pattern this one is part of (short workings merge)
  line_id     TEXT NOT NULL,
  direction   TEXT NOT NULL,
  name        TEXT NOT NULL,
  destination TEXT,
  last_stop   TEXT NOT NULL,
  stop_count  INTEGER NOT NULL
);
CREATE TABLE pattern_stops (
  pattern_id INTEGER NOT NULL,
  seq        INTEGER NOT NULL,
  stop_id    TEXT NOT NULL,
  PRIMARY KEY (pattern_id, seq)
) WITHOUT ROWID;
CREATE INDEX pattern_stops_stop ON pattern_stops(stop_id);
CREATE TABLE shapes (
  id        INTEGER PRIMARY KEY,
  line_id   TEXT NOT NULL,
  direction TEXT NOT NULL,
  polyline  TEXT NOT NULL            -- Google encoded polyline, precision 5
);
CREATE INDEX shapes_line ON shapes(line_id);
` + TIMETABLE_SQL + WALKING_SQL;

/** FNV-1a, base 36. Content-addressed pattern keys stay stable while a route is unchanged. */
export function shortHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/** Google polyline encoding of [lat, lon] pairs. */
export function encodePolyline(points: readonly (readonly [number, number])[], precision = 5): string {
  const f = 10 ** precision;
  let out = '';
  let pLat = 0;
  let pLon = 0;
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1;
    while (n >= 0x20) {
      out += String.fromCharCode((0x20 | (n & 0x1f)) + 63);
      n >>= 5;
    }
    out += String.fromCharCode(n + 63);
  };
  for (const [lat, lon] of points) {
    const la = Math.round(lat * f);
    const lo = Math.round(lon * f);
    enc(la - pLat);
    enc(lo - pLon);
    pLat = la;
    pLon = lo;
  }
  return out;
}

/** TfL timetable response (GET /Line/{id}/Timetable/{fromStopId}?direction=), only the fields we read. */
export interface TflTimetable {
  lineId?: string;
  direction?: string;
  timetable?: {
    departureStopId?: string;
    routes?: {
      stationIntervals?: { id?: string | number; intervals?: { stopId?: string; timeToArrival?: number }[] }[];
      schedules?: {
        name?: string;
        knownJourneys?: { hour?: string | number; minute?: string | number; intervalId?: string | number }[];
        periods?: TflPeriod[];
      }[];
    }[];
  };
}

export interface TflPeriod {
  type?: string;
  fromTime?: { hour?: string | number; minute?: string | number };
  toTime?: { hour?: string | number; minute?: string | number };
  frequency?: { lowestFrequency?: number; highestFrequency?: number };
}

const DAY_NAMES: readonly [RegExp, number][] = [
  [/^su(n|ndays?)?$/, 0],
  [/^mo(n|ndays?)?$/, 1],
  [/^tu(e|es|esdays?)?$/, 2],
  [/^we(d|dnesdays?)?$/, 3],
  [/^th(u|ur|urs|ursdays?)?$/, 4],
  [/^fr(i|idays?)?$/, 5],
  [/^sa(t|turdays?)?$/, 6],
];
const dayOf = (word: string) => DAY_NAMES.find(([re]) => re.test(word))?.[1];

/**
 * The days a TfL schedule runs, as a bitmask of the *service day* (bit 0 =
 * Sunday). Night schedules are named by the night they start: "Friday
 * Night/Saturday Morning" is Friday's service, its journeys after 24:00.
 * Returns null for names it can't read, so they're skipped rather than guessed.
 *
 *   "Monday - Friday", "Monday to Thursday", "Mo-Th Nights/Tu-Fr Morning",
 *   "Saturday (also Good Friday)", "Saturdays and Public Holidays", "Mon-Fri Schooldays",
 *   "Non-School Friday"
 */
export function parseDays(name: string): { days: number; school: 0 | 1 | 2 } | null {
  const lower = name.toLowerCase();
  const head = lower.split('/')[0]!.replace(/\(.*?\)/g, ' ');
  const words = head.split(/[^a-z]+/).filter(Boolean);
  let days = 0;
  let from: number | null = null;
  let range = false;
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === 'to') {
      range = true;
      continue;
    }
    const d = dayOf(w);
    if (d === undefined) continue;
    if (range && from !== null) {
      for (let k = from; k !== d; k = (k + 1) % 7) days |= 1 << k;
      days |= 1 << d;
      range = false;
      from = null;
      continue;
    }
    days |= 1 << d;
    from = d;
  }
  // "Mon-Fri": the hyphen splits words above; read ranges written with "-" here.
  for (const m of head.matchAll(/([a-z]{2,})\s*-\s*([a-z]{2,})/g)) {
    const a = dayOf(m[1]!);
    const b = dayOf(m[2]!);
    if (a === undefined || b === undefined) continue;
    for (let k = a; k !== b; k = (k + 1) % 7) days |= 1 << k;
    days |= 1 << b;
  }
  if (days === 0) return null;
  return { days, school: /non-?\s*school/.test(lower) ? 2 : /school/.test(lower) ? 1 : 0 };
}

const num = (v: string | number | undefined) => (v === undefined || v === '' ? NaN : Number(v));

const tidy = (s: string | undefined | null) =>
  (s ?? '')
    .replace(/&harr;/g, '↔')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();

export interface BuildStats {
  lines: number;
  stops: number;
  patterns: number;
  shapes: number;
  /** Timetabled routes (origin + stop list) and departures from their origins, all day types. */
  timetableRoutes: number;
  departures: number;
  /** Station entrances stored, and stop-to-stop walks measured along streets (0 without OpenStreetMap). */
  entrances: number;
  walks?: number;
}

interface TtRoute {
  lineId: string;
  direction: string;
  origin: string;
  stops: { stopId: string; minutes: number }[];
  schedules: { days: number; school: 0 | 1 | 2; departures: number[]; frequent: string | null }[];
}

/**
 * Accumulates route sequences and writes them in one go, so stop modes can be
 * derived from every line that serves the stop.
 */
export class SnapshotBuilder {
  private lines = new Map<string, { name: string; mode: string }>();
  private stops = new Map<
    string,
    { name: string; code: string | null; towards: string | null; parent: string | null; lat: number; lon: number; modes: Set<string> }
  >();
  private patterns = new Map<
    string,
    { lineId: string; direction: string; name: string; stopIds: string[] }
  >();
  private shapes = new Map<string, { lineId: string; direction: string; polyline: string }>();
  private ttRoutes = new Map<string, TtRoute>();
  private entrances = new Map<string, { lat: number; lon: number }[]>();
  /** Schedule names parseDays couldn't read, with how often they were seen (for the build log). */
  readonly unknownDays = new Map<string, number>();

  /**
   * Where to ask for timetables: the first stop of every pattern that isn't a
   * short working of a longer one, per line and direction. TfL lists the
   * journeys *starting* at the stop asked for, so these cover each line once.
   */
  timetableOrigins(modes: readonly string[]): { lineId: string; direction: string; stopId: string }[] {
    const groups = groupKeys(this.patterns);
    const out = new Map<string, { lineId: string; direction: string; stopId: string }>();
    for (const [key, p] of this.patterns) {
      if (groups.get(key) !== key) continue;
      if (!modes.includes(this.lines.get(p.lineId)?.mode ?? '')) continue;
      const stopId = p.stopIds[0]!;
      out.set(`${p.lineId}|${p.direction}|${stopId}`, { lineId: p.lineId, direction: p.direction, stopId });
    }
    return [...out.values()];
  }

  /** Stations (not bus stops) the timetables call at, in the given modes: where to ask for entrances. */
  timetabledStations(modes: readonly string[]): string[] {
    const ids = new Set<string>();
    for (const r of this.ttRoutes.values()) for (const x of r.stops) ids.add(x.stopId);
    return [...ids].filter((id) => [...(this.stops.get(id)?.modes ?? [])].some((m) => m !== 'bus' && modes.includes(m))).sort();
  }

  addEntrances(stopId: string, tree: TflStopPointTree): void {
    const list = entrancesOf(tree, stopId);
    if (list.length > 0 && this.stops.has(stopId)) this.entrances.set(stopId, list);
  }

  addTimetable(res: TflTimetable): void {
    const lineId = res.lineId;
    const direction = res.direction;
    const origin = res.timetable?.departureStopId;
    if (!lineId || !direction || !origin) return;
    for (const route of res.timetable?.routes ?? []) {
      const byInterval = new Map<string, TtRoute>();
      for (const si of route.stationIntervals ?? []) {
        const stops = (si.intervals ?? []).flatMap((iv) =>
          iv.stopId && Number.isFinite(iv.timeToArrival) ? [{ stopId: iv.stopId, minutes: iv.timeToArrival! }] : [],
        );
        if (si.id === undefined || stops.length === 0) continue;
        const all = [{ stopId: origin, minutes: 0 }, ...stops];
        const key = `${lineId}|${direction}|${shortHash(all.map((x) => `${x.stopId}@${x.minutes}`).join(','))}`;
        const r = this.ttRoutes.get(key) ?? { lineId, direction, origin, stops: all, schedules: [] };
        this.ttRoutes.set(key, r);
        byInterval.set(String(si.id), r);
      }
      for (const sch of route.schedules ?? []) {
        const parsed = parseDays(sch.name ?? '');
        if (!parsed) {
          this.unknownDays.set(sch.name ?? '', (this.unknownDays.get(sch.name ?? '') ?? 0) + 1);
          continue;
        }
        const frequent = frequentPeriods(sch.periods ?? []);
        const deps = new Map<TtRoute, number[]>();
        for (const j of sch.knownJourneys ?? []) {
          const r = byInterval.get(String(j.intervalId));
          const m = num(j.hour) * 60 + num(j.minute);
          if (!r || !Number.isFinite(m)) continue;
          const list = deps.get(r) ?? [];
          list.push(m);
          deps.set(r, list);
        }
        for (const [r, list] of deps) {
          r.schedules.push({
            days: parsed.days,
            school: parsed.school,
            departures: [...new Set(list)].sort((a, b) => a - b),
            frequent,
          });
        }
      }
    }
  }

  add(seq: TflRouteSequence): void {
    const lineId = seq.lineId;
    const direction = seq.direction;
    if (!lineId || !direction) return;
    const mode = toMode(seq.mode);
    this.lines.set(lineId, { name: tidy(seq.lineName) || lineId, mode });

    for (const sps of seq.stopPointSequences ?? []) {
      for (const sp of sps.stopPoint ?? []) {
        if (!sp.id || sp.lat === undefined || sp.lon === undefined) continue;
        const prev = this.stops.get(sp.id);
        if (prev) {
          prev.modes.add(mode);
          continue;
        }
        this.stops.set(sp.id, {
          name: tidy(sp.name).replace(/ (Underground|DLR|Rail) Station$/, '') || sp.id,
          code: sp.stopLetter && !sp.stopLetter.startsWith('->') ? sp.stopLetter : null,
          towards: tidy(sp.towards) || null,
          parent: sp.topMostParentId && sp.topMostParentId !== sp.id ? sp.topMostParentId : null,
          lat: sp.lat,
          lon: sp.lon,
          modes: new Set([mode]),
        });
      }
    }

    for (const r of seq.orderedLineRoutes ?? []) {
      const ids = (r.naptanIds ?? []).filter(Boolean);
      if (ids.length < 2) continue;
      const key = `${lineId}:${direction}:${shortHash(ids.join(','))}`;
      if (!this.patterns.has(key)) {
        this.patterns.set(key, { lineId, direction, name: tidy(r.name), stopIds: ids });
      }
    }

    for (const raw of seq.lineStrings ?? []) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        continue;
      }
      // Each line string is [[[lon, lat], ...], ...]
      for (const part of Array.isArray(parsed) ? parsed : []) {
        if (!Array.isArray(part)) continue;
        const pts = part
          .filter((p): p is [number, number] => Array.isArray(p) && typeof p[0] === 'number' && typeof p[1] === 'number')
          .map(([lon, lat]) => [lat, lon] as const);
        if (pts.length < 2) continue;
        const polyline = encodePolyline(pts);
        if (!this.shapes.has(polyline)) this.shapes.set(polyline, { lineId, direction, polyline });
      }
    }
  }

  write(db: SnapshotDb, meta: Record<string, string>): BuildStats {
    db.exec(SCHEMA_SQL);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION};`);
    db.exec('BEGIN');
    const m = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
    const bbox = this.bbox();
    for (const [k, v] of Object.entries({ ...meta, schemaVersion: String(SCHEMA_VERSION), bbox })) m.run(k, v);

    const l = db.prepare('INSERT INTO lines (id, name, mode) VALUES (?, ?, ?)');
    for (const [id, x] of this.lines) l.run(id, x.name, x.mode);

    const s = db.prepare(
      'INSERT INTO stops (id, name, code, towards, parent, lat, lon, modes) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    for (const [id, x] of this.stops) {
      s.run(id, x.name, x.code, x.towards, x.parent, round6(x.lat), round6(x.lon), [...x.modes].sort().join(','));
    }

    const p = db.prepare(
      'INSERT INTO patterns (id, key, group_key, line_id, direction, name, destination, last_stop, stop_count) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const groups = groupKeys(this.patterns);
    const ps = db.prepare('INSERT INTO pattern_stops (pattern_id, seq, stop_id) VALUES (?, ?, ?)');
    let pid = 0;
    // Sorted, so ids (and the build's content hash) don't depend on fetch order.
    for (const [key, x] of sortedEntries(this.patterns)) {
      pid++;
      const last = x.stopIds[x.stopIds.length - 1]!;
      p.run(pid, key, groups.get(key) ?? key, x.lineId, x.direction, x.name, this.stops.get(last)?.name ?? null, last, x.stopIds.length);
      x.stopIds.forEach((stopId, i) => ps.run(pid, i, stopId));
    }

    const sh = db.prepare('INSERT INTO shapes (line_id, direction, polyline) VALUES (?, ?, ?)');
    for (const [, x] of sortedEntries(this.shapes)) sh.run(x.lineId, x.direction, x.polyline);

    const tr = db.prepare('INSERT INTO tt_routes (id, line_id, direction, origin, last_stop) VALUES (?, ?, ?, ?, ?)');
    const ts = db.prepare('INSERT INTO tt_stops (route_id, seq, stop_id, minutes) VALUES (?, ?, ?, ?)');
    const tsch = db.prepare('INSERT INTO tt_schedules (route_id, days, school, departures, frequent) VALUES (?, ?, ?, ?, ?)');
    let rid = 0;
    let departures = 0;
    for (const [, r] of sortedEntries(this.ttRoutes)) {
      if (r.schedules.length === 0) continue;
      rid++;
      tr.run(rid, r.lineId, r.direction, r.origin, r.stops[r.stops.length - 1]!.stopId);
      r.stops.forEach((x, i) => ts.run(rid, i, x.stopId, x.minutes));
      const merged = mergeSchedules(r.schedules).sort((a, b) => a.days - b.days || a.departures.join().localeCompare(b.departures.join()));
      for (const s of merged) {
        tsch.run(rid, s.days, s.school, s.departures.join(','), s.frequent);
        departures += s.departures.length;
      }
    }
    const en = db.prepare('INSERT INTO entrances (stop_id, lat, lon) VALUES (?, ?, ?)');
    let entrances = 0;
    for (const [id, list] of sortedEntries(this.entrances)) {
      for (const e of list) en.run(id, e.lat, e.lon);
      entrances += list.length;
    }
    db.exec('COMMIT');

    return {
      entrances,
      lines: this.lines.size,
      stops: this.stops.size,
      patterns: this.patterns.size,
      shapes: this.shapes.size,
      timetableRoutes: rid,
      departures,
    };
  }

  /** "minLat,minLon,maxLat,maxLon" of all stops, so the app knows what the snapshot covers. */
  private bbox(): string {
    let [a, b, c, d] = [90, 180, -90, -180];
    for (const x of this.stops.values()) {
      a = Math.min(a, x.lat);
      b = Math.min(b, x.lon);
      c = Math.max(c, x.lat);
      d = Math.max(d, x.lon);
    }
    return [a, b, c, d].map(round6).join(',');
  }
}

/**
 * A pattern whose stops are all on a longer pattern of the same line and
 * direction (a short working) belongs to that longer pattern's group, so the
 * board doesn't treat "the 12, but only to Oxford Circus" as a different service.
 * Branches (Northern line via Bank vs Charing Cross) are not subsets and stay apart.
 */
export function groupKeys(
  patterns: ReadonlyMap<string, { lineId: string; direction: string; stopIds: string[] }>,
): Map<string, string> {
  const byLineDir = new Map<string, { key: string; stops: Set<string> }[]>();
  for (const [key, x] of patterns) {
    const k = `${x.lineId}|${x.direction}`;
    const list = byLineDir.get(k) ?? [];
    list.push({ key, stops: new Set(x.stopIds) });
    byLineDir.set(k, list);
  }
  const out = new Map<string, string>();
  for (const list of byLineDir.values()) {
    list.sort((a, b) => b.stops.size - a.stops.size || a.key.localeCompare(b.key));
    for (const [i, p] of list.entries()) {
      const parent = list.slice(0, i).find((q) => [...p.stops].every((s) => q.stops.has(s)));
      out.set(p.key, parent ? (out.get(parent.key) ?? parent.key) : p.key);
    }
  }
  return out;
}

/**
 * TfL's "FrequencyMinutes" periods as "from-to:min-max;…", minutes after the
 * service day's midnight (to is exclusive). Period hours before 03:00 belong
 * to the night after (TfL writes both "0" and "24" for after midnight).
 */
export function frequentPeriods(periods: readonly TflPeriod[]): string | null {
  const out: string[] = [];
  for (const p of periods ?? []) {
    if (p.type !== 'FrequencyMinutes' || !p.frequency) continue;
    const at = (t: TflPeriod['fromTime']) => {
      const h = num(t?.hour);
      return (h < 3 ? h + 24 : h) * 60 + num(t?.minute);
    };
    const from = at(p.fromTime);
    const to = at(p.toTime) + 1;
    const a = p.frequency.lowestFrequency ?? NaN;
    const b = p.frequency.highestFrequency ?? NaN;
    if (![from, to, a, b].every(Number.isFinite) || to <= from) continue;
    out.push(`${from}-${to}:${Math.min(a, b)}-${Math.max(a, b)}`);
  }
  return out.length ? out.join(';') : null;
}

/** One row per distinct timetable: the same departures on several day types become one row with their days combined. */
function mergeSchedules(list: TtRoute['schedules']): TtRoute['schedules'] {
  const byContent = new Map<string, TtRoute['schedules'][number]>();
  for (const s of list) {
    const key = `${s.school}|${s.frequent}|${s.departures.join(',')}`;
    const prev = byContent.get(key);
    if (prev) prev.days |= s.days;
    else byContent.set(key, { ...s, departures: [...s.departures] });
  }
  return [...byContent.values()];
}

const sortedEntries = <V,>(m: ReadonlyMap<string, V>) => [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
