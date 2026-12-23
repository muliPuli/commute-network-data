# commute-network-data

A weekly snapshot of London's public transport network (stops, lines, route
patterns, line shapes, bus, Tube, DLR and tram timetables, station entrances, and
walking distances between nearby stops along the streets) as one SQLite file, for an
app to download and use offline. A London street map (`basemap-*.pmtiles`) is attached
to each release too. The same public file is served to everyone; downloading it reveals
nothing about the person using the app.

Latest snapshot: [`releases/latest/download/manifest.json`](../../releases/latest/download/manifest.json)
(describes the `.db` file: version, size, SHA-256 and content fingerprint).

## Data licence and attribution

Built from TfL's free transport data service, under TfL's
[transport data licence](https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service)
(based on the Open Government Licence v2.0). Anyone using this data must show:

> Powered by TfL Open Data. Contains OS data © Crown copyright and database rights
> 2016 and Geomni UK Map data © and database rights [2019].

Walking distances and the street map are built from OpenStreetMap
([Geofabrik's Greater London extract](https://download.geofabrik.de/europe/united-kingdom/england/greater-london.html)
and the [Protomaps](https://protomaps.com) planet build), under the
[Open Database Licence](https://www.openstreetmap.org/copyright):

> © OpenStreetMap contributors

National Rail timetables (`rail-*.db`, when a release carries one) are built from
National Rail Enquiries' Darwin timetable files, received through the
[Rail Data Marketplace](https://raildata.org.uk), under NRE's terms (based on the Open
Government Licence v2.0). Station positions come from
[NaPTAN](https://www.gov.uk/government/publications/national-public-transport-access-node-schema),
Department for Transport, under the
[Open Government Licence v3.0](https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3/).
Anyone using this data must show:

> Powered by [National Rail Enquiries](https://www.nationalrail.co.uk).
> Contains public sector information licensed under the Open Government Licence v3.0.

Budapest's network (release `budapest`) is built from the public GTFS timetable of
[BKK](https://opendata.bkk.hu/data-sources), under the
[Creative Commons Attribution 4.0 licence](https://creativecommons.org/licenses/by/4.0/).
It is changed from the original: converted to SQLite, with times rounded to half a minute
and rare diversions grouped with their main route. Anyone using this data must show:

> Data source: BKK Zrt., CC BY 4.0

This project is not affiliated with or endorsed by Transport for London, National Rail
Enquiries or BKK.

## How it's built

`.github/workflows/build.yml` runs every Monday (or on demand): it calls the TfL
Unified API with a registered key (within TfL's 500 requests/minute limit), runs
`scripts/network/build.ts` (which also downloads the OpenStreetMap extract and measures
walks with `walking.ts`), cuts the street map with `basemap.ts`, refuses to publish an incomplete result, and publishes a
release only when the network content changed. The six newest releases are kept.

`.github/workflows/rail.yml` runs every morning and after each network build: it reads
the newest Darwin timetable files that the Rail Data Marketplace delivers to a private
Cloud Storage bucket (signing in with GitHub's identity token, so no key is stored),
builds `rail-*.db` with `scripts/rail/build.ts` against the latest network release,
refuses to publish an incomplete or out-of-date pack, and attaches it to that release.

`.github/workflows/cities.yml` runs every morning: for each city in
`scripts/gtfs/cities.ts` it builds the city's network from its GTFS timetable, refuses an
incomplete one, and updates the release named after the city only when its content changed.

The scripts here are copied from the app's repository (`scripts/network`), which is
where they are edited.
