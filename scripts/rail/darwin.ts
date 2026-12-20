/**
 * The GB rail pack, from Darwin's daily timetable files (Rail Data Marketplace,
 * NRE licence: format may change, content may not; "Powered by National Rail
 * Enquiries"). A Darwin timetable covers about two service days, so the pack is
 * rebuilt daily and its schedules carry their dates.
 *
 * The pack has the same tables as the TfL snapshot (meta, lines, stops,
 * tt_routes, tt_stops, tt_schedules), so the app reads it with the same code
 * and joins it to the TfL network by stop id: TfL calls a rail station
 * 910G + its TIPLOC (Farringdon's Elizabeth line platforms are 910GFRNDXR),
 * exactly what this pack uses.
 *
 * Plain Node, no app imports. Pure apart from the readers at the bottom.
 */

// ---------------------------------------------------------------- tiny XML line reader

/** Attributes of one XML tag, e.g. `<IP tpl="X" pta="10:00" />`. Darwin's files put one element per line. */
export function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  const re = /([A-Za-z_:]+)="([^"]*)"/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(tag))) out[m[1]!] = m[2]!.replace(/&amp;/g, '&').replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>');
  return out;
}

/** Element name of a line like `  <IP tpl=…/>`, or '' (closing tags and text). */
export function elementName(line: string): string {
  const m = /^\s*<([A-Za-z]+)[\s/>]/.exec(line);
  return m ? m[1]! : '';
}

// ---------------------------------------------------------------- journeys

export interface DarwinCall {
  readonly tpl: string;
  /** Minutes after the service day's midnight (may pass 1440). Public times only. */
  readonly arr: number | null;
  readonly dep: number | null;
  readonly plat: string | null;
}

export interface DarwinJourney {
  readonly rid: string;
  readonly uid: string;
  readonly trainId: string;
  /** Service start date, YYYY-MM-DD. */
  readonly ssd: string;
  readonly toc: string;
  /** Public calls in order (operational-only and passing points dropped, cancelled calls dropped). */
  readonly calls: readonly DarwinCall[];
}

/** "HH:MM" or "HH:MM:SS" to minutes. */
export function hhmm(s: string | undefined): number | null {
  if (!s) return null;
  const m = /^(\d\d):(\d\d)(?::(\d\d))?$/.exec(s);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(m[3]) / 60 : 0);
}

/** Public calling points: origin, intermediate and destination. OP* are operational only, PP are passes. */
const PUBLIC = new Set(['OR', 'IP', 'DT']);

/**
 * Builds journeys from the timetable file's lines. Skips non-passenger,
 * deleted and charter services, and calls without public times.
 */
export class JourneyReader {
  readonly journeys: DarwinJourney[] = [];
  readonly skipped = { nonPassenger: 0, deleted: 0, charter: 0, tooShort: 0 };
  private cur: { a: Record<string, string>; calls: { tpl: string; arr: number | null; dep: number | null; plat: string | null }[] } | null = null;

  line(line: string): void {
    const name = elementName(line);
    if (name === 'Journey') {
      this.cur = { a: attrs(line), calls: [] };
      if (/\/>\s*$/.test(line)) this.end(); // a journey with no calls
      return;
    }
    if (!this.cur) return;
    if (PUBLIC.has(name)) {
      const a = attrs(line);
      if (a.can === 'true') return;
      const arr = hhmm(a.pta);
      const dep = hhmm(a.ptd);
      if (arr === null && dep === null) return; // no public time: not a call passengers can use
      this.cur.calls.push({ tpl: a.tpl ?? '', arr, dep, plat: a.plat ?? null });
      return;
    }
    if (/^\s*<\/Journey>/.test(line)) this.end();
  }

  private end(): void {
    const c = this.cur;
    this.cur = null;
    if (!c) return;
    const a = c.a;
    if (a.isPassengerSvc === 'false') return void this.skipped.nonPassenger++;
    if (a.deleted === 'true' || a.isDeleted === 'true') return void this.skipped.deleted++;
    if (a.isCharter === 'true') return void this.skipped.charter++;
    if (c.calls.length < 2) return void this.skipped.tooShort++;
    // Times are clock times on the service day: roll past midnight when they go backwards.
    let last = -1;
    let add = 0;
    const calls = c.calls.map((x) => {
      const roll = (t: number | null) => {
        if (t === null) return null;
        if (t + add < last - 6 * 60) add += 1440;
        const v = t + add;
        last = Math.max(last, v);
        return v;
      };
      const arr = roll(x.arr);
      const dep = roll(x.dep);
      return { tpl: x.tpl, arr, dep, plat: x.plat };
    });
    this.journeys.push({ rid: a.rid ?? '', uid: a.uid ?? '', trainId: a.trainId ?? '', ssd: a.ssd ?? '', toc: a.toc ?? '', calls });
  }
}

// ---------------------------------------------------------------- reference data

export interface DarwinRef {
  /** TIPLOC → CRS (station code), when it is a station. */
  readonly crs: Map<string, string>;
  /** TIPLOC → name ("Farringdon"); junctions are named by their TIPLOC. */
  readonly names: Map<string, string>;
  /** TOC code → operator name. */
  readonly tocs: Map<string, string>;
}

export function readRefLines(lines: Iterable<string>): DarwinRef {
  const crs = new Map<string, string>();
  const names = new Map<string, string>();
  const tocs = new Map<string, string>();
  for (const line of lines) {
    const n = elementName(line);
    if (n === 'LocationRef') {
      const a = attrs(line);
      if (!a.tpl) continue;
      if (a.crs) crs.set(a.tpl, a.crs);
      if (a.locname) names.set(a.tpl, a.locname);
    } else if (n === 'TocRef') {
      const a = attrs(line);
      if (a.toc && a.tocname) tocs.set(a.toc, a.tocname);
    }
  }
  return { crs, names, tocs };
}

// ---------------------------------------------------------------- stations

export interface StationInfo {
  readonly id: string;
  readonly name: string;
  readonly lat: number;
  readonly lon: number;
  readonly parent: string | null;
}

/** NaPTAN rail stations (ATCO 9100 + TIPLOC), from its CSV export, only the columns we read. */
export function readNaptanCsv(text: string): Map<string, { name: string; lat: number; lon: number }> {
  const rows = text.split(/\r?\n/);
  const head = splitCsv(rows[0] ?? '');
  const col = (n: string) => head.indexOf(n);
  const [iAtco, iName, iE, iN, iLon, iLat, iStatus] = ['ATCOCode', 'CommonName', 'Easting', 'Northing', 'Longitude', 'Latitude', 'Status'].map(col);
  const out = new Map<string, { name: string; lat: number; lon: number }>();
  for (let r = 1; r < rows.length; r++) {
    if (!rows[r]) continue;
    const f = splitCsv(rows[r]!);
    const atco = f[iAtco!] ?? '';
    if (!atco.startsWith('9100')) continue;
    if (iStatus! >= 0 && f[iStatus!] && f[iStatus!] !== 'active') continue;
    let lat = Number(f[iLat!]);
    let lon = Number(f[iLon!]);
    if (!f[iLat!] || !f[iLon!] || !Number.isFinite(lat) || !Number.isFinite(lon)) {
      const e = Number(f[iE!]);
      const n = Number(f[iN!]);
      if (!f[iE!] || !f[iN!] || !Number.isFinite(e) || !Number.isFinite(n)) continue;
      [lat, lon] = osgbToWgs84(e, n);
    }
    const name = (f[iName!] ?? '').replace(/\s+Rail Station$/i, '').trim();
    out.set(atco.slice(4), { name, lat, lon });
  }
  return out;
}

function splitCsv(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') {
      out.push(cur);
      cur = '';
    } else cur += ch;
  }
  out.push(cur);
  return out;
}

/**
 * British National Grid (OSGB36 easting/northing) to WGS84 latitude/longitude,
 * via the inverse Transverse Mercator on the Airy 1830 ellipsoid and a Helmert
 * shift. Good to about 5 m: plenty for a station.
 */
export function osgbToWgs84(E: number, N: number): [number, number] {
  const a = 6377563.396;
  const b = 6356256.909;
  const F0 = 0.9996012717;
  const lat0 = (49 * Math.PI) / 180;
  const lon0 = (-2 * Math.PI) / 180;
  const N0 = -100000;
  const E0 = 400000;
  const e2 = 1 - (b * b) / (a * a);
  const n = (a - b) / (a + b);
  const n2 = n * n;
  const n3 = n2 * n;
  let lat = lat0;
  let M = 0;
  do {
    lat = (N - N0 - M) / (a * F0) + lat;
    const Ma = (1 + n + (5 / 4) * n2 + (5 / 4) * n3) * (lat - lat0);
    const Mb = (3 * n + 3 * n2 + (21 / 8) * n3) * Math.sin(lat - lat0) * Math.cos(lat + lat0);
    const Mc = ((15 / 8) * n2 + (15 / 8) * n3) * Math.sin(2 * (lat - lat0)) * Math.cos(2 * (lat + lat0));
    const Md = (35 / 24) * n3 * Math.sin(3 * (lat - lat0)) * Math.cos(3 * (lat + lat0));
    M = b * F0 * (Ma - Mb + Mc - Md);
  } while (Math.abs(N - N0 - M) >= 0.00001);
  const sin = Math.sin(lat);
  const cos = Math.cos(lat);
  const nu = (a * F0) / Math.sqrt(1 - e2 * sin * sin);
  const rho = (a * F0 * (1 - e2)) / Math.pow(1 - e2 * sin * sin, 1.5);
  const eta2 = nu / rho - 1;
  const tan = Math.tan(lat);
  const tan2 = tan * tan;
  const tan4 = tan2 * tan2;
  const tan6 = tan4 * tan2;
  const sec = 1 / cos;
  const VII = tan / (2 * rho * nu);
  const VIII = (tan / (24 * rho * nu ** 3)) * (5 + 3 * tan2 + eta2 - 9 * tan2 * eta2);
  const IX = (tan / (720 * rho * nu ** 5)) * (61 + 90 * tan2 + 45 * tan4);
  const X = sec / nu;
  const XI = (sec / (6 * nu ** 3)) * (nu / rho + 2 * tan2);
  const XII = (sec / (120 * nu ** 5)) * (5 + 28 * tan2 + 24 * tan4);
  const XIIA = (sec / (5040 * nu ** 7)) * (61 + 662 * tan2 + 1320 * tan4 + 720 * tan6);
  const dE = E - E0;
  const phi = lat - VII * dE ** 2 + VIII * dE ** 4 - IX * dE ** 6;
  const lambda = lon0 + X * dE - XI * dE ** 3 + XII * dE ** 5 - XIIA * dE ** 7;
  // OSGB36 → WGS84 (Helmert).
  const toCart = (p: number, l: number, A: number, B: number) => {
    const ee = 1 - (B * B) / (A * A);
    const v = A / Math.sqrt(1 - ee * Math.sin(p) ** 2);
    return [v * Math.cos(p) * Math.cos(l), v * Math.cos(p) * Math.sin(l), (1 - ee) * v * Math.sin(p)] as const;
  };
  const [x1, y1, z1] = toCart(phi, lambda, a, b);
  const tx = 446.448;
  const ty = -125.157;
  const tz = 542.06;
  const s = 20.4894e-6;
  const rx = ((0.1502 / 3600) * Math.PI) / 180;
  const ry = ((0.247 / 3600) * Math.PI) / 180;
  const rz = ((0.8421 / 3600) * Math.PI) / 180;
  const x2 = tx + (1 + s) * x1 - rz * y1 + ry * z1;
  const y2 = ty + rz * x1 + (1 + s) * y1 - rx * z1;
  const z2 = tz - ry * x1 + rx * y1 + (1 + s) * z1;
  const A2 = 6378137;
  const B2 = 6356752.3142;
  const ee2 = 1 - (B2 * B2) / (A2 * A2);
  const p = Math.sqrt(x2 * x2 + y2 * y2);
  let la = Math.atan2(z2, p * (1 - ee2));
  for (let i = 0; i < 10; i++) {
    const v = A2 / Math.sqrt(1 - ee2 * Math.sin(la) ** 2);
    la = Math.atan2(z2 + ee2 * v * Math.sin(la), p);
  }
  return [(la * 180) / Math.PI, (Math.atan2(y2, x2) * 180) / Math.PI];
}

// ---------------------------------------------------------------- lines

/** Darwin TOC codes → the TfL snapshot's line ids, so rail shares its lines (names, colours) with TfL's. */
export const TOC_LINES: Readonly<Record<string, string>> = {
  XR: 'elizabeth',
  LO: 'overground', // refined to the named Overground line (Mildmay, Windrush…) by its stops
  TL: 'thameslink',
  SN: 'southern',
  GX: 'gatwick-express',
  SE: 'southeastern',
  SW: 'south-western-railway',
  GW: 'great-western-railway',
  HX: 'heathrow-express',
  LE: 'greater-anglia',
  GN: 'great-northern',
  CC: 'c2c',
  CH: 'chiltern-railways',
  LM: 'west-midlands-trains',
  VT: 'avanti-west-coast',
  XC: 'crosscountry',
  GR: 'london-north-eastern-railway',
  EM: 'east-midlands-railway',
  TP: 'transpennine-express',
  NT: 'northern-rail',
  AW: 'transport-for-wales',
  SR: 'scotrail',
  ME: 'merseyrail',
  GC: 'grand-central',
  HT: 'hull-trains',
  LD: 'lumo',
  IL: 'island-line',
};

/**
 * Operators skipped: London Underground trains running over Network Rail
 * (Bakerloo, District: TfL's own timetables already have them).
 */
export const SKIP_TOCS = new Set(['LT']);

/** The app mode for a rail line. */
export const lineMode = (lineId: string, overgroundLines: ReadonlySet<string>) =>
  lineId === 'elizabeth' ? 'elizabeth' : lineId === 'overground' || overgroundLines.has(lineId) ? 'overground' : 'rail';

// ---------------------------------------------------------------- the pack

export interface RailPackInput {
  readonly journeys: readonly DarwinJourney[];
  readonly ref: DarwinRef;
  readonly naptan: ReadonlyMap<string, { name: string; lat: number; lon: number }>;
  /** Rail stations already in the TfL snapshot, by id (910G…). */
  readonly tflStations: ReadonlyMap<string, StationInfo>;
  /** TfL line ids and names (to reuse them). */
  readonly tflLines: ReadonlyMap<string, { name: string; mode: string }>;
  /** Stops of each named Overground line (from the TfL snapshot's patterns), to tell them apart. */
  readonly overgroundStops: ReadonlyMap<string, ReadonlySet<string>>;
}

export interface RailPack {
  readonly lines: { id: string; name: string; mode: string }[];
  readonly stops: { id: string; name: string; parent: string | null; lat: number; lon: number; modes: string }[];
  readonly routes: { id: number; lineId: string; direction: string; origin: string; lastStop: string; stops: { stopId: string; minutes: number }[] }[];
  /** One row per route and service date. */
  readonly schedules: { routeId: number; days: number; date: string; departures: number[] }[];
  readonly dates: string[];
  readonly stats: Record<string, number>;
  /** TIPLOCs with public calls but no known position (their calls are dropped). */
  readonly unplaced: Map<string, number>;
}

export const stopIdOf = (tpl: string) => `910G${tpl}`;

/** A station's codes closer than this (each way) are one stop. */
const SAME_STATION_M = 50;

/** Builds the pack's rows from journeys. Pure. */
export function buildRailPack(input: RailPackInput): RailPack {
  const { journeys, ref, naptan, tflStations, tflLines, overgroundStops } = input;
  const overgroundLines = new Set(overgroundStops.keys());

  // Where is a TIPLOC? TfL's station, else NaPTAN's, else another TIPLOC of the same station (CRS).
  const byCrs = new Map<string, string[]>();
  for (const [tpl, crs] of ref.crs) {
    const l = byCrs.get(crs);
    if (l) l.push(tpl);
    else byCrs.set(crs, [tpl]);
  }
  const known = (tpl: string) => tflStations.has(stopIdOf(tpl)) || naptan.has(tpl);
  const posOf = (tpl: string) => tflStations.get(stopIdOf(tpl)) ?? naptan.get(tpl) ?? null;
  // How often each TIPLOC is called at: the busiest of a station's codes names it.
  const uses = new Map<string, number>();
  for (const j of journeys) for (const c of j.calls) uses.set(c.tpl, (uses.get(c.tpl) ?? 0) + 1);
  const resolved = new Map<string, string | null>();
  const resolve = (tpl: string): string | null => {
    if (resolved.has(tpl)) return resolved.get(tpl)!;
    const crs = ref.crs.get(tpl);
    const sibs = crs ? (byCrs.get(crs) ?? []).filter((t) => t !== tpl && known(t)) : [];
    let r: string | null = known(tpl) ? tpl : (sibs[0] ?? null);
    if (r) {
      // Codes of one station at the same place (Reading's main TIPLOC and its platforms
      // 4A/B) are one stop; codes apart are kept (Farringdon's Elizabeth line, 200 m on).
      const p = posOf(r)!;
      const same = [r, ...sibs.filter((t) => t !== r)].filter((t) => {
        const q = posOf(t)!;
        return Math.abs(q.lat - p.lat) * 111_320 < SAME_STATION_M && Math.abs(q.lon - p.lon) * 69_000 < SAME_STATION_M;
      });
      same.sort((a, b) => (uses.get(b) ?? 0) - (uses.get(a) ?? 0) || a.localeCompare(b));
      r = same[0]!;
    }
    resolved.set(tpl, r);
    return r;
  };

  const stops = new Map<string, { id: string; name: string; parent: string | null; lat: number; lon: number; modes: Set<string> }>();
  const stopOf = (tpl: string, mode: string) => {
    const id = stopIdOf(tpl);
    let s = stops.get(id);
    if (!s) {
      const t = tflStations.get(id);
      const n = naptan.get(tpl);
      const name = t?.name ?? n?.name ?? ref.names.get(tpl) ?? tpl;
      s = { id, name, parent: t?.parent ?? null, lat: t?.lat ?? n!.lat, lon: t?.lon ?? n!.lon, modes: new Set() };
      stops.set(id, s);
    }
    s.modes.add(mode);
    return id;
  };

  const lineName = new Map<string, string>();
  const lineIdFor = (j: DarwinJourney, stopIds: readonly string[]): string => {
    let id = TOC_LINES[j.toc];
    if (id === 'overground') {
      // The named line whose stops cover this journey best.
      let best = '';
      let bestHits = 0;
      for (const [line, set] of overgroundStops) {
        let hits = 0;
        for (const s of stopIds) if (set.has(s)) hits++;
        if (hits > bestHits) {
          bestHits = hits;
          best = line;
        }
      }
      if (best) id = best;
    }
    if (!id) id = `rail-${j.toc.toLowerCase()}`;
    if (!lineName.has(id)) {
      const og = id === 'overground' || overgroundLines.has(id);
      lineName.set(id, tflLines.get(id)?.name ?? (og ? 'London Overground' : (ref.tocs.get(j.toc) ?? j.toc)));
    }
    return id;
  };

  const unplaced = new Map<string, number>();
  const routeIndex = new Map<string, number>();
  const routes: RailPack['routes'] = [];
  const sched = new Map<string, { routeId: number; days: number; date: string; departures: number[] }>();
  const stats = { journeys: 0, skippedToc: 0, tooFewPlaced: 0, calls: 0 };

  for (const j of journeys) {
    if (SKIP_TOCS.has(j.toc)) {
      stats.skippedToc++;
      continue;
    }
    const placed: { tpl: string; t: number }[] = [];
    for (const c of j.calls) {
      const tpl = resolve(c.tpl);
      if (!tpl) {
        unplaced.set(c.tpl, (unplaced.get(c.tpl) ?? 0) + 1);
        continue;
      }
      // One time per call: departure where you can board, else arrival (the last call).
      const t = c.dep ?? c.arr!;
      if (placed.length && placed[placed.length - 1]!.tpl === tpl) continue; // two TIPLOCs of one station in a row
      placed.push({ tpl, t });
    }
    if (placed.length < 2) {
      stats.tooFewPlaced++;
      continue;
    }
    const stopIdsRaw = placed.map((p) => stopIdOf(p.tpl));
    const lineId = lineIdFor(j, stopIdsRaw);
    const mode = lineMode(lineId, overgroundLines);
    const stopIds = placed.map((p) => stopOf(p.tpl, mode));
    const t0 = placed[0]!.t;
    const offsets = placed.map((p) => Math.round((p.t - t0) * 2) / 2);
    const last = stopIds[stopIds.length - 1]!;
    const key = `${lineId}|${stopIds.join(',')}|${offsets.join(',')}`;
    let rid = routeIndex.get(key);
    if (rid === undefined) {
      rid = routes.length + 1;
      routeIndex.set(key, rid);
      routes.push({
        id: rid,
        lineId,
        direction: last,
        origin: stopIds[0]!,
        lastStop: last,
        stops: stopIds.map((stopId, i) => ({ stopId, minutes: offsets[i]! })),
      });
    }
    const [y, m, d] = j.ssd.split('-').map(Number);
    const days = 1 << new Date(Date.UTC(y!, m! - 1, d!)).getUTCDay();
    const sk = `${rid}|${j.ssd}`;
    let s = sched.get(sk);
    if (!s) {
      s = { routeId: rid, days, date: j.ssd, departures: [] };
      sched.set(sk, s);
    }
    s.departures.push(Math.round(t0 * 2) / 2);
    stats.journeys++;
    stats.calls += stopIds.length;
  }

  const schedules = [...sched.values()].map((s) => ({ ...s, departures: [...new Set(s.departures)].sort((a, b) => a - b) }));
  schedules.sort((a, b) => a.routeId - b.routeId || a.date.localeCompare(b.date));
  const dates = [...new Set(schedules.map((s) => s.date))].sort();
  return {
    lines: [...lineName].map(([id, name]) => ({ id, name, mode: lineMode(id, overgroundLines) })).sort((a, b) => a.id.localeCompare(b.id)),
    stops: [...stops.values()].map((s) => ({ ...s, modes: [...s.modes].sort().join(',') })).sort((a, b) => a.id.localeCompare(b.id)),
    routes,
    schedules,
    dates,
    stats: { ...stats, routes: routes.length, schedules: schedules.length, stops: stops.size, unplacedTiplocs: unplaced.size },
    unplaced,
  };
}

/** The subset of node:sqlite's DatabaseSync used here. */
export interface PackDb {
  exec(sql: string): void;
  prepare(sql: string): { run(...params: (string | number | null)[]): unknown };
}

/**
 * Writes the pack in the snapshot's schema (version 1). tt_schedules gains a
 * `dates` column (YYYY-MM-DD, comma-separated): a schedule with dates runs only
 * on those service days. Older readers ignore the column.
 */
export function writeRailPack(db: PackDb, pack: RailPack, meta: Record<string, string>): void {
  db.exec(`
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE lines (id TEXT PRIMARY KEY, name TEXT NOT NULL, mode TEXT NOT NULL);
CREATE TABLE stops (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, code TEXT, towards TEXT, parent TEXT,
  lat REAL NOT NULL, lon REAL NOT NULL, modes TEXT NOT NULL
);
CREATE INDEX stops_lat_lon ON stops(lat, lon);
CREATE TABLE tt_routes (id INTEGER PRIMARY KEY, line_id TEXT NOT NULL, direction TEXT NOT NULL, origin TEXT NOT NULL, last_stop TEXT NOT NULL);
CREATE TABLE tt_stops (route_id INTEGER NOT NULL, seq INTEGER NOT NULL, stop_id TEXT NOT NULL, minutes REAL NOT NULL, PRIMARY KEY (route_id, seq)) WITHOUT ROWID;
CREATE INDEX tt_stops_stop ON tt_stops(stop_id);
CREATE TABLE tt_schedules (
  route_id INTEGER NOT NULL, days INTEGER NOT NULL, school INTEGER NOT NULL,
  departures TEXT NOT NULL, frequent TEXT, dates TEXT
);
CREATE INDEX tt_schedules_route ON tt_schedules(route_id);
CREATE TABLE walks (from_stop TEXT NOT NULL, to_stop TEXT NOT NULL, metres INTEGER NOT NULL, PRIMARY KEY (from_stop, to_stop)) WITHOUT ROWID;
`);
  db.exec('BEGIN');
  const lat = pack.stops.map((s) => s.lat);
  const lon = pack.stops.map((s) => s.lon);
  const bbox = [Math.min(...lon), Math.min(...lat), Math.max(...lon), Math.max(...lat)].map((v) => v.toFixed(5)).join(',');
  const m = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)');
  for (const [k, v] of Object.entries({ ...meta, schemaVersion: '1', bbox, dates: pack.dates.join(',') })) m.run(k, v);
  const l = db.prepare('INSERT INTO lines (id, name, mode) VALUES (?, ?, ?)');
  for (const x of pack.lines) l.run(x.id, x.name, x.mode);
  const s = db.prepare('INSERT INTO stops (id, name, code, towards, parent, lat, lon, modes) VALUES (?, ?, NULL, NULL, ?, ?, ?, ?)');
  for (const x of pack.stops) s.run(x.id, x.name, x.parent, x.lat, x.lon, x.modes);
  const r = db.prepare('INSERT INTO tt_routes (id, line_id, direction, origin, last_stop) VALUES (?, ?, ?, ?, ?)');
  const ts = db.prepare('INSERT INTO tt_stops (route_id, seq, stop_id, minutes) VALUES (?, ?, ?, ?)');
  for (const x of pack.routes) {
    r.run(x.id, x.lineId, x.direction, x.origin, x.lastStop);
    x.stops.forEach((st, i) => ts.run(x.id, i, st.stopId, st.minutes));
  }
  const sc = db.prepare('INSERT INTO tt_schedules (route_id, days, school, departures, frequent, dates) VALUES (?, ?, 0, ?, NULL, ?)');
  for (const x of pack.schedules) sc.run(x.routeId, x.days, x.departures.join(','), x.date);
  db.exec('COMMIT');
}
