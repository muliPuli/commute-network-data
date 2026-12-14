/**
 * A small reader for OpenStreetMap PBF files (https://wiki.openstreetmap.org/wiki/PBF_Format):
 * nodes and ways only, enough to build a walking network. Plain Node (zlib),
 * no dependencies, so the data build needs nothing installed. Blocks are read
 * one at a time, so memory stays at one block plus what the callbacks keep.
 *
 * Numbers are JS doubles: OSM ids and coordinates fit well inside 2^53.
 */
import { closeSync, openSync, readSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

/** Protobuf wire reader over one buffer. */
class Pb {
  pos = 0;
  readonly buf: Uint8Array;
  readonly end: number;
  constructor(buf: Uint8Array) {
    this.buf = buf;
    this.end = buf.length;
  }

  done() {
    return this.pos >= this.end;
  }

  /** Unsigned varint as a double (exact up to 2^53). */
  varint(): number {
    let result = 0;
    let mul = 1;
    for (;;) {
      const b = this.buf[this.pos++]!;
      result += (b & 0x7f) * mul;
      if (b < 0x80) return result;
      mul *= 128;
    }
  }

  /** Zigzag-decoded signed varint. */
  svarint(): number {
    const v = this.varint();
    return v % 2 === 1 ? -(v + 1) / 2 : v / 2;
  }

  /** Field number and wire type of the next field. */
  key(): [number, number] {
    const k = this.varint();
    return [Math.floor(k / 8), k % 8];
  }

  bytes(): Uint8Array {
    const len = this.varint();
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }

  skip(wire: number) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.pos += 8;
    else if (wire === 2) {
      // Read the length first: `this.pos += this.varint()` would add it to the position before the length.
      const len = this.varint();
      this.pos += len;
    }
    else if (wire === 5) this.pos += 4;
    else throw new Error(`Unsupported protobuf wire type ${wire}`);
  }

  /** A packed repeated varint field (or a single unpacked value). */
  packed(wire: number, signed: boolean, out: number[]): void {
    if (wire !== 2) {
      out.push(signed ? this.svarint() : this.varint());
      return;
    }
    const len = this.varint();
    const stop = this.pos + len;
    while (this.pos < stop) out.push(signed ? this.svarint() : this.varint());
  }
}

export type Tags = Record<string, string>;

export interface OsmHandlers {
  /** Every node with its position (degrees). Tags are not decoded: a walking network doesn't need them. */
  node?(id: number, lat: number, lon: number): void;
  way?(id: number, refs: readonly number[], tags: Tags): void;
}

/** Read every node and way in an .osm.pbf file, calling the handlers in file order. */
export function readOsmPbf(path: string, h: OsmHandlers): void {
  const fd = openSync(path, 'r');
  try {
    let offset = 0;
    const lenBuf = Buffer.alloc(4);
    for (;;) {
      if (readSync(fd, lenBuf, 0, 4, offset) < 4) break;
      const headerLen = lenBuf.readUInt32BE(0);
      offset += 4;
      const header = Buffer.alloc(headerLen);
      readSync(fd, header, 0, headerLen, offset);
      offset += headerLen;
      let type = '';
      let dataSize = 0;
      const hp = new Pb(header);
      while (!hp.done()) {
        const [f, w] = hp.key();
        if (f === 1) type = Buffer.from(hp.bytes()).toString('utf8');
        else if (f === 3) dataSize = hp.varint();
        else hp.skip(w);
      }
      const blob = Buffer.alloc(dataSize);
      readSync(fd, blob, 0, dataSize, offset);
      offset += dataSize;
      if (type === 'OSMData') readBlock(unblob(blob), h);
    }
  } finally {
    closeSync(fd);
  }
}

function unblob(blob: Uint8Array): Uint8Array {
  const p = new Pb(blob);
  while (!p.done()) {
    const [f, w] = p.key();
    if (f === 1) return p.bytes();
    if (f === 3) return inflateSync(p.bytes());
    if (f >= 4 && f <= 7) throw new Error('Only raw and zlib PBF blobs are supported');
    p.skip(w);
  }
  throw new Error('Empty PBF blob');
}

/** One PrimitiveBlock: its string table, then its groups. */
function readBlock(buf: Uint8Array, h: OsmHandlers): void {
  const p = new Pb(buf);
  const strings: string[] = [];
  const groups: Uint8Array[] = [];
  let granularity = 100;
  let latOffset = 0;
  let lonOffset = 0;
  while (!p.done()) {
    const [f, w] = p.key();
    if (f === 1) {
      const st = p.bytes();
      const sp = new Pb(st);
      while (!sp.done()) {
        const [sf, sw] = sp.key();
        if (sf === 1) strings.push(Buffer.from(sp.bytes()).toString('utf8'));
        else sp.skip(sw);
      }
    } else if (f === 2) groups.push(p.bytes());
    else if (f === 17) granularity = p.varint();
    else if (f === 19) latOffset = p.svarint();
    else if (f === 20) lonOffset = p.svarint();
    else p.skip(w);
  }
  const lat = (v: number) => 1e-9 * (latOffset + granularity * v);
  const lon = (v: number) => 1e-9 * (lonOffset + granularity * v);

  for (const g of groups) {
    const gp = new Pb(g);
    while (!gp.done()) {
      const [f, w] = gp.key();
      if (f === 1 && h.node) readNode(gp.bytes(), lat, lon, h.node);
      else if (f === 2 && h.node) readDense(gp.bytes(), lat, lon, h.node);
      else if (f === 3 && h.way) readWay(gp.bytes(), strings, h.way);
      else gp.skip(w);
    }
  }
}

function readNode(buf: Uint8Array, lat: (v: number) => number, lon: (v: number) => number, cb: NonNullable<OsmHandlers['node']>) {
  const p = new Pb(buf);
  let id = 0;
  let la = 0;
  let lo = 0;
  while (!p.done()) {
    const [f, w] = p.key();
    if (f === 1) id = p.svarint();
    else if (f === 8) la = p.svarint();
    else if (f === 9) lo = p.svarint();
    else p.skip(w);
  }
  cb(id, lat(la), lon(lo));
}

function readDense(buf: Uint8Array, lat: (v: number) => number, lon: (v: number) => number, cb: NonNullable<OsmHandlers['node']>) {
  const p = new Pb(buf);
  const ids: number[] = [];
  const lats: number[] = [];
  const lons: number[] = [];
  while (!p.done()) {
    const [f, w] = p.key();
    if (f === 1) p.packed(w, true, ids);
    else if (f === 8) p.packed(w, true, lats);
    else if (f === 9) p.packed(w, true, lons);
    else p.skip(w);
  }
  let id = 0;
  let la = 0;
  let lo = 0;
  for (let i = 0; i < ids.length; i++) {
    id += ids[i]!;
    la += lats[i]!;
    lo += lons[i]!;
    cb(id, lat(la), lon(lo));
  }
}

function readWay(buf: Uint8Array, strings: readonly string[], cb: NonNullable<OsmHandlers['way']>) {
  const p = new Pb(buf);
  let id = 0;
  const keys: number[] = [];
  const vals: number[] = [];
  const deltas: number[] = [];
  while (!p.done()) {
    const [f, w] = p.key();
    if (f === 1) id = p.varint();
    else if (f === 2) p.packed(w, false, keys);
    else if (f === 3) p.packed(w, false, vals);
    else if (f === 8) p.packed(w, true, deltas);
    else p.skip(w);
  }
  const tags: Tags = {};
  for (let i = 0; i < keys.length; i++) tags[strings[keys[i]!]!] = strings[vals[i]!]!;
  const refs: number[] = new Array(deltas.length);
  let ref = 0;
  for (let i = 0; i < deltas.length; i++) refs[i] = ref += deltas[i]!;
  cb(id, refs, tags);
}
