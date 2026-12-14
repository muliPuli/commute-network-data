/**
 * Adds an offline street basemap to the snapshot: a London extract of the
 * Protomaps planet build (OpenStreetMap data, Protomaps basemap schema v4) as
 * one PMTiles file next to the network database, listed in manifest.json.
 * The phone downloads it only if asked (Settings → Offline network → Street
 * map) and verifies it like the network file. Reading a PMTiles file locally
 * means no tile server ever learns where you look.
 *
 *   node scripts/network/basemap.ts            # after build.ts
 *
 * Needs the `pmtiles` CLI (github.com/protomaps/go-pmtiles) on PATH. It reads
 * only the byte ranges for the box, not the whole planet.
 * BASEMAP_SOURCE overrides the planet URL (a local file works too).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = join(process.cwd(), 'dist', 'network');
/** Greater London with a margin (west, south, east, north). */
const BBOX = '-0.56,51.26,0.34,51.72';
const MAX_ZOOM = 15;
const ATTRIBUTION = 'Streets: © OpenStreetMap contributors (ODbL), Protomaps';

async function latestPlanet(): Promise<string> {
  for (let d = 0; d < 10; d++) {
    const day = new Date(Date.now() - d * 86_400_000).toISOString().slice(0, 10).replace(/-/g, '');
    const url = `https://build.protomaps.com/${day}.pmtiles`;
    const res = await fetch(url, { method: 'HEAD' });
    if (res.ok) return url;
  }
  throw new Error('No Protomaps planet build found in the last 10 days');
}

async function main() {
  const manifestPath = join(OUT, 'manifest.json');
  if (!existsSync(manifestPath)) throw new Error('Run build.ts first: dist/network/manifest.json is missing');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const source = process.env.BASEMAP_SOURCE || (await latestPlanet());
  const stamp = String(manifest.version).slice(0, 8);
  const file = `basemap-${stamp}.pmtiles`;
  const path = join(OUT, file);
  rmSync(path, { force: true });
  console.log(`Extracting ${BBOX} up to z${MAX_ZOOM} from ${source}`);
  execFileSync('pmtiles', ['extract', source, path, `--bbox=${BBOX}`, `--maxzoom=${MAX_ZOOM}`], { stdio: 'inherit' });
  const bytes = readFileSync(path);
  manifest.basemap = {
    file,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    attribution: ATTRIBUTION,
    source,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`${file}: ${(bytes.length / 1e6).toFixed(1)} MB`);
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
