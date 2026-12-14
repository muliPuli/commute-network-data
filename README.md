# commute-network-data

A weekly snapshot of London's public transport network (stops, lines, route
patterns, line shapes, and bus, Tube, DLR and tram timetables) as one SQLite file, for an app to download and use
offline. The same public file is served to everyone; downloading it reveals
nothing about the person using the app.

Latest snapshot: [`releases/latest/download/manifest.json`](../../releases/latest/download/manifest.json)
(describes the `.db` file: version, size, SHA-256 and content fingerprint).

## Data licence and attribution

Built from TfL's free transport data service, under TfL's
[transport data licence](https://tfl.gov.uk/corporate/terms-and-conditions/transport-data-service)
(based on the Open Government Licence v2.0). Anyone using this data must show:

> Powered by TfL Open Data. Contains OS data © Crown copyright and database rights
> 2016 and Geomni UK Map data © and database rights [2019].

This project is not affiliated with or endorsed by Transport for London.

## How it's built

`.github/workflows/build.yml` runs every Monday (or on demand): it calls the TfL
Unified API with a registered key (within TfL's 500 requests/minute limit), runs
`scripts/network/build.ts`, refuses to publish an incomplete result, and publishes a
release only when the network content changed. The six newest releases are kept.

The scripts here are copied from the app's repository (`scripts/network`), which is
where they are edited.
