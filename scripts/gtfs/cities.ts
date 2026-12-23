/**
 * The cities whose offline pack is built from a GTFS timetable. To add one:
 * describe it here, and add the matching region to src/domain/regions.ts
 * (same id, source and idPrefix). Nothing else in the builder is per city.
 */
export interface GtfsCity {
  /** Output folder, release tag and the app's region id. */
  readonly id: string;
  readonly name: string;
  readonly url: string;
  /** Provider id stored in the pack (the app's TransitProvider for live data). */
  readonly source: string;
  /** Put before every stop and line id, so ids never clash between cities. */
  readonly idPrefix: string;
  readonly timezone: string;
  readonly attribution: string;
  /** Below these the feed is taken to be broken, and nothing is written. */
  readonly atLeast: { readonly lines: number; readonly stops: number; readonly trips: number };
}

export const CITIES: readonly GtfsCity[] = [
  {
    id: 'budapest',
    name: 'Budapest',
    url: 'https://go.bkk.hu/api/static/v1/public-gtfs/budapest_gtfs.zip',
    source: 'bkk',
    idPrefix: 'BKK_',
    timezone: 'Europe/Budapest',
    // The exact credit BKK's licence asks for (opendata.bkk.hu/data-sources, checked Dec 2026).
    attribution: 'Data source: BKK Zrt., CC BY 4.0.',
    atLeast: { lines: 250, stops: 4000, trips: 100_000 },
  },
];
