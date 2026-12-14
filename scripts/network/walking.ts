/**
 * Walking distances between nearby stops along OpenStreetMap's paths, for
 * the planner's changes. The app used to guess (straight line × 1.25), which
 * is fine on a street grid and badly wrong across a river, a railway or a
 * walled estate. Here every stop (each entrance, for stations that have them)
 * is snapped to the nearest walkable way, and a short Dijkstra from each stop
 * measures the walk to the stops around it.
 *
 * Rules worth knowing:
 *  - A pair with no walk within MAX_WALK_M along the paths gets no row: the
 *    planner won't change there (that's the point: the far bank of the river).
 *  - Two non-bus stops of one station complex (same parent, e.g. Bank Tube and
 *    Bank DLR) keep the old guess: they connect inside the station, which
 *    OpenStreetMap rarely maps end to end.
 *  - A stop that can't be snapped (nothing walkable within SNAP_M) keeps the
 *    guess for all its pairs, so a gap in the map never strands a stop.
 *
 * Plain Node, no app imports (like snapshot.ts). Pure apart from readOsmPbf.
 */
import { readOsmPbf, type Tags } from './osmPbf.ts';

/** Same as the app's GRAPH_TRANSFER_M: pairs further apart than this (straight line) aren't changes. */
export const PAIR_M = 500;
/** Longest walk kept for a change, along the paths. */
export const MAX_WALK_M = 800;
/** Furthest a stop or entrance may be from a walkable way to snap to it. */
export const SNAP_M = 150;
/**
 * Paths in a connected piece smaller than this are islands (a footway mapped
 * inside a bus station, joined to nothing): stops snap to them only when
 * nothing bigger is near, or they'd look cut off from their neighbours.
 */
export const MAIN_MIN_NODES = 1000;
/** The app's straight-line guess, kept where the paths can't be used. */
export const GUESS_DETOUR = 1.25;

const WALK_HIGHWAYS = new Set([
  'footway', 'path', 'pedestrian', 'steps', 'living_street', 'residential', 'service', 'unclassified', 'road',
  'tertiary', 'tertiary_link', 'secondary', 'secondary_link', 'primary', 'primary_link', 'trunk', 'trunk_link',
  'track', 'cycleway', 'bridleway', 'corridor',
]);

/** Can you walk along this way? Motorways and anything marked no-foot or private are out. */
export function walkable(t: Tags): boolean {
  const h = t.highway;
  if (!h || !WALK_HIGHWAYS.has(h)) return false;
  const foot = t.foot;
  if (foot === 'no' || foot === 'private' || foot === 'use_sidepath') return false;
  if (foot === 'yes' || foot === 'designated' || foot === 'permissive') return true;
  const access = t.access;
  return access !== 'no' && access !== 'private';
}

/** The walking network: nodes and an undirected adjacency in CSR form, lengths in metres. */
export interface WalkNet {
  readonly lat: Float64Array;
  readonly lon: Float64Array;
  readonly start: Int32Array; // per node, into to/len; length n + 1
  readonly to: Int32Array;
  readonly len: Float32Array;
  /** Each edge once (u < v), for snapping. */
  readonly edges: Int32Array; // [u, v, u, v, ...]
  /** 1 for nodes in a connected piece of at least MAIN_MIN_NODES. */
  readonly main: Uint8Array;
}

/** Mark the nodes of big connected pieces. */
function mainNodes(n: number, start: Int32Array, to: Int32Array, minNodes: number): Uint8Array {
  const comp = new Int32Array(n).fill(-1);
  const sizes: number[] = [];
  const stack: number[] = [];
  for (let s = 0; s < n; s++) {
    if (comp[s] !== -1) continue;
    const c = sizes.length;
    let size = 0;
    comp[s] = c;
    stack.push(s);
    while (stack.length > 0) {
      const u = stack.pop()!;
      size++;
      for (let k = start[u]!; k < start[u + 1]!; k++) {
        const v = to[k]!;
        if (comp[v] === -1) {
          comp[v] = c;
          stack.push(v);
        }
      }
    }
    sizes.push(size);
  }
  return Uint8Array.from(comp, (c) => (sizes[c]! >= minNodes ? 1 : 0));
}

const R = 6_371_000;
const rad = Math.PI / 180;
/** Metres between two points (equirectangular: exact enough for walking distances). */
export function metresBetween(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const x = (bLon - aLon) * rad * Math.cos(((aLat + bLat) / 2) * rad);
  const y = (bLat - aLat) * rad;
  return Math.sqrt(x * x + y * y) * R;
}

/** Builds a WalkNet from ways then nodes (the order a PBF has them in). */
export class WalkNetBuilder {
  private index = new Map<number, number>();
  private ways: number[][] = [];
  private lats: number[] = [];
  private lons: number[] = [];

  addWay(refs: readonly number[], tags: Tags): void {
    if (refs.length < 2 || !walkable(tags)) return;
    const idx = refs.map((id) => {
      let i = this.index.get(id);
      if (i === undefined) {
        i = this.index.size;
        this.index.set(id, i);
        this.lats.push(Number.NaN);
        this.lons.push(Number.NaN);
      }
      return i;
    });
    this.ways.push(idx);
  }

  addNode(id: number, lat: number, lon: number): void {
    const i = this.index.get(id);
    if (i === undefined) return;
    this.lats[i] = lat;
    this.lons[i] = lon;
  }

  finish(minMain = MAIN_MIN_NODES): WalkNet {
    const n = this.index.size;
    const lat = Float64Array.from(this.lats);
    const lon = Float64Array.from(this.lons);
    const seen = new Set<number>();
    const us: number[] = [];
    const vs: number[] = [];
    const ls: number[] = [];
    for (const w of this.ways) {
      for (let k = 1; k < w.length; k++) {
        const a = w[k - 1]!;
        const b = w[k]!;
        if (a === b || Number.isNaN(lat[a]!) || Number.isNaN(lat[b]!)) continue; // a node outside the extract
        const u = Math.min(a, b);
        const v = Math.max(a, b);
        const key = u * n + v;
        if (seen.has(key)) continue;
        seen.add(key);
        us.push(u);
        vs.push(v);
        ls.push(metresBetween(lat[u]!, lon[u]!, lat[v]!, lon[v]!));
      }
    }
    const deg = new Int32Array(n + 1);
    for (let e = 0; e < us.length; e++) {
      deg[us[e]! + 1]!++;
      deg[vs[e]! + 1]!++;
    }
    for (let i = 0; i < n; i++) deg[i + 1]! += deg[i]!;
    const start = Int32Array.from(deg);
    const fill = Int32Array.from(deg);
    const to = new Int32Array(us.length * 2);
    const len = new Float32Array(us.length * 2);
    const edges = new Int32Array(us.length * 2);
    for (let e = 0; e < us.length; e++) {
      const u = us[e]!;
      const v = vs[e]!;
      to[fill[u]!] = v;
      len[fill[u]!++] = ls[e]!;
      to[fill[v]!] = u;
      len[fill[v]!++] = ls[e]!;
      edges[2 * e] = u;
      edges[2 * e + 1] = v;
    }
    return { lat, lon, start, to, len, edges, main: mainNodes(n, start, to, minMain) };
  }
}

/** Read the walking network from an .osm.pbf extract (two passes: ways, then their nodes). */
export function readWalkNet(pbfPath: string): WalkNet {
  const b = new WalkNetBuilder();
  readOsmPbf(pbfPath, { way: (_id, refs, tags) => b.addWay(refs, tags) });
  readOsmPbf(pbfPath, { node: (id, lat, lon) => b.addNode(id, lat, lon) });
  return b.finish();
}

/** Where a point meets the network: on edge u–v, t of the way from u, d metres off it. */
export interface Snap {
  readonly u: number;
  readonly v: number;
  readonly t: number;
  readonly len: number;
  readonly d: number;
}

const CELL = 0.001; // degrees: ~111 m north–south, ~70 m east–west in London

/** Nearest-edge lookup over a WalkNet. */
export class Snapper {
  private grid = new Map<string, number[]>();
  private readonly net: WalkNet;
  constructor(net: WalkNet) {
    this.net = net;
    const { lat, lon, edges } = net;
    for (let e = 0; e < edges.length; e += 2) {
      const u = edges[e]!;
      const v = edges[e + 1]!;
      const i0 = Math.floor(Math.min(lat[u]!, lat[v]!) / CELL);
      const i1 = Math.floor(Math.max(lat[u]!, lat[v]!) / CELL);
      const j0 = Math.floor(Math.min(lon[u]!, lon[v]!) / CELL);
      const j1 = Math.floor(Math.max(lon[u]!, lon[v]!) / CELL);
      for (let i = i0; i <= i1; i++) {
        for (let j = j0; j <= j1; j++) {
          const k = `${i}:${j}`;
          const l = this.grid.get(k);
          if (l) l.push(e);
          else this.grid.set(k, [e]);
        }
      }
    }
  }

  /** The nearest edge on the main network, else the nearest edge at all, within maxM. */
  snap(pLat: number, pLon: number, maxM = SNAP_M): Snap | null {
    return this.nearest(pLat, pLon, maxM, true) ?? this.nearest(pLat, pLon, maxM, false);
  }

  private nearest(pLat: number, pLon: number, maxM: number, mainOnly: boolean): Snap | null {
    const { lat, lon, edges, main } = this.net;
    const ky = R * rad;
    const kx = R * rad * Math.cos(pLat * rad);
    const di = Math.ceil(maxM / (CELL * ky));
    const dj = Math.ceil(maxM / (CELL * kx));
    const ci = Math.floor(pLat / CELL);
    const cj = Math.floor(pLon / CELL);
    let best: Snap | null = null;
    const seen = new Set<number>();
    for (let i = ci - di; i <= ci + di; i++) {
      for (let j = cj - dj; j <= cj + dj; j++) {
        for (const e of this.grid.get(`${i}:${j}`) ?? []) {
          if (seen.has(e)) continue;
          seen.add(e);
          const u = edges[e]!;
          const v = edges[e + 1]!;
          if (mainOnly && !main[u]) continue;
          // Local metres, origin at the point.
          const ax = (lon[u]! - pLon) * kx;
          const ay = (lat[u]! - pLat) * ky;
          const bx = (lon[v]! - pLon) * kx;
          const by = (lat[v]! - pLat) * ky;
          const dx = bx - ax;
          const dy = by - ay;
          const l2 = dx * dx + dy * dy;
          const t = l2 > 0 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / l2)) : 0;
          const x = ax + t * dx;
          const y = ay + t * dy;
          const d = Math.sqrt(x * x + y * y);
          if (d <= maxM && (!best || d < best.d)) best = { u, v, t, len: Math.sqrt(l2), d };
        }
      }
    }
    return best;
  }
}

/** Bounded multi-source Dijkstra, reusing its arrays between searches. */
export class Walker {
  private dist: Float64Array;
  private touched: number[] = [];
  private heapN: number[] = [];
  private heapD: number[] = [];
  private readonly net: WalkNet;
  constructor(net: WalkNet) {
    this.net = net;
    this.dist = new Float64Array(net.lat.length).fill(Number.POSITIVE_INFINITY);
  }

  /** Shortest distances from the sources, up to maxM. Read with at() until the next search. */
  search(sources: readonly (readonly [number, number])[], maxM: number): void {
    for (const i of this.touched) this.dist[i] = Number.POSITIVE_INFINITY;
    this.touched = [];
    this.heapN = [];
    this.heapD = [];
    for (const [node, cost] of sources) this.relax(node, cost);
    const { start, to, len } = this.net;
    while (this.heapN.length > 0) {
      const [u, du] = this.pop();
      if (du > this.dist[u]! || du > maxM) continue;
      for (let k = start[u]!; k < start[u + 1]!; k++) {
        const nd = du + len[k]!;
        if (nd <= maxM) this.relax(to[k]!, nd);
      }
    }
  }

  at(node: number): number {
    return this.dist[node]!;
  }

  private relax(node: number, d: number) {
    if (d >= this.dist[node]!) return;
    if (this.dist[node] === Number.POSITIVE_INFINITY) this.touched.push(node);
    this.dist[node] = d;
    const hn = this.heapN;
    const hd = this.heapD;
    let i = hn.length;
    hn.push(node);
    hd.push(d);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (hd[p]! <= d) break;
      hn[i] = hn[p]!;
      hd[i] = hd[p]!;
      i = p;
    }
    hn[i] = node;
    hd[i] = d;
  }

  private pop(): [number, number] {
    const hn = this.heapN;
    const hd = this.heapD;
    const top: [number, number] = [hn[0]!, hd[0]!];
    const ln = hn.pop()!;
    const ld = hd.pop()!;
    if (hn.length > 0) {
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        if (l >= hn.length) break;
        const r = l + 1;
        const c = r < hn.length && hd[r]! < hd[l]! ? r : l;
        if (hd[c]! >= ld) break;
        hn[i] = hn[c]!;
        hd[i] = hd[c]!;
        i = c;
      }
      hn[i] = ln;
      hd[i] = ld;
    }
    return top;
  }
}

export interface WalkStop {
  readonly id: string;
  readonly lat: number;
  readonly lon: number;
  /** Station or cluster id; non-bus stops sharing one connect inside the station. */
  readonly parent: string | null;
  readonly bus: boolean;
  /** Where you walk in: the entrances, or just the stop's point. */
  readonly access: readonly { lat: number; lon: number }[];
}

export interface Walk {
  readonly from: string;
  readonly to: string;
  readonly metres: number;
}

export interface WalkStats {
  pairs: number;
  measured: number;
  guessed: number;
  /** Pairs within PAIR_M with no walk within MAX_WALK_M: no change offered there now. */
  cut: number;
  unsnapped: number;
}

/**
 * Walks between every pair of stops within PAIR_M of each other (straight
 * line), each pair once (from < to). Metres are whole.
 */
export function computeWalks(net: WalkNet, stops: readonly WalkStop[]): { walks: Walk[]; stats: WalkStats } {
  const snapper = new Snapper(net);
  const walker = new Walker(net);
  const snaps = stops.map((s) => s.access.map((a) => snapper.snap(a.lat, a.lon)).filter((x): x is Snap => x !== null));

  // Stops by grid cell, for the pairs.
  const SC = 0.005;
  const grid = new Map<string, number[]>();
  stops.forEach((s, i) => {
    const k = `${Math.floor(s.lat / SC)}:${Math.floor(s.lon / SC)}`;
    const l = grid.get(k);
    if (l) l.push(i);
    else grid.set(k, [i]);
  });

  const walks: Walk[] = [];
  const stats: WalkStats = { pairs: 0, measured: 0, guessed: 0, cut: 0, unsnapped: snaps.filter((l) => l.length === 0).length };
  stops.forEach((a, ia) => {
    const ci = Math.floor(a.lat / SC);
    const cj = Math.floor(a.lon / SC);
    const near: [number, number][] = [];
    for (let i = ci - 1; i <= ci + 1; i++) {
      for (let j = cj - 2; j <= cj + 2; j++) {
        for (const ib of grid.get(`${i}:${j}`) ?? []) {
          const b = stops[ib]!;
          if (b.id <= a.id) continue;
          const straight = metresBetween(a.lat, a.lon, b.lat, b.lon);
          if (straight <= PAIR_M) near.push([ib, straight]);
        }
      }
    }
    if (near.length === 0) return;
    const sa = snaps[ia]!;
    if (sa.length > 0) {
      walker.search(
        sa.flatMap((s) => [
          [s.u, s.d + s.t * s.len],
          [s.v, s.d + (1 - s.t) * s.len],
        ] as const),
        MAX_WALK_M,
      );
    }
    for (const [ib, straight] of near) {
      const b = stops[ib]!;
      const sb = snaps[ib]!;
      stats.pairs++;
      const inStation = !a.bus && !b.bus && a.parent !== null && a.parent === b.parent;
      if (inStation || sa.length === 0 || sb.length === 0) {
        walks.push({ from: a.id, to: b.id, metres: Math.round(straight * GUESS_DETOUR) });
        stats.guessed++;
        continue;
      }
      let best = Number.POSITIVE_INFINITY;
      for (const s of sb) {
        const via = Math.min(walker.at(s.u) + s.t * s.len, walker.at(s.v) + (1 - s.t) * s.len) + s.d;
        if (via < best) best = via;
        // Both on one edge: straight along it.
        for (const r of sa) {
          if (r.u === s.u && r.v === s.v) best = Math.min(best, Math.abs(r.t - s.t) * s.len + r.d + s.d);
        }
      }
      if (best <= MAX_WALK_M) {
        walks.push({ from: a.id, to: b.id, metres: Math.round(best) });
        stats.measured++;
      } else stats.cut++;
    }
  });
  return { walks, stats };
}
