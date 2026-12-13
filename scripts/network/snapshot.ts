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
`;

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
    for (const [key, x] of this.patterns) {
      pid++;
      const last = x.stopIds[x.stopIds.length - 1]!;
      p.run(pid, key, groups.get(key) ?? key, x.lineId, x.direction, x.name, this.stops.get(last)?.name ?? null, last, x.stopIds.length);
      x.stopIds.forEach((stopId, i) => ps.run(pid, i, stopId));
    }

    const sh = db.prepare('INSERT INTO shapes (line_id, direction, polyline) VALUES (?, ?, ?)');
    for (const x of this.shapes.values()) sh.run(x.lineId, x.direction, x.polyline);
    db.exec('COMMIT');

    return { lines: this.lines.size, stops: this.stops.size, patterns: this.patterns.size, shapes: this.shapes.size };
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

const round6 = (n: number) => Math.round(n * 1e6) / 1e6;
