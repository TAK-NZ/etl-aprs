# Changelog

All notable changes to this project will be documented in this file.

## [2.0.2] - 2026-12-30
### Changed
- The default `COT_TYPE` is the 2525D/E symbol code `13031000001107000000` instead of `a-f-G-I-U-T-r`. The CoT library turns a numeric symbol code on the `type` property into the CoT type `a-f-G` and adds the symbol code to the `__milsym` and `__milicon` details. A layer that already stores its own `COT_TYPE` keeps it.
- Update the licence notice in the README
## [2.0.1] - 2026-12-30
### Added
- Station list `APRS_STATIONS`. Each entry is one APRS callsign with an optional `CallSign`, `CoTType` and `IconsetPath`, as in etl-inreach. `IconsetPath` has the icon picker of CloudTAK (`@widget: icon`) and accepts the `<iconset uid>/<folder>/<name>` it stores
- Settings `API_URL` (default `https://aprs.me/api/v1`, a self-hosted proxy with the same `/callsign/{call}` answer works), `REFRESH_INTERVAL` (60 seconds, at least 15), `MAX_AGE_MINUTES` (120, 5 to 1440) and `REQUEST_CONCURRENCY` (4, 1 to 10)
- A schedule of 15 seconds. The last position of each station is kept in memory and submitted on every run, and aprs.me is requested for a station every `REFRESH_INTERVAL` seconds. The refresh interval is raised to the number of stations, which keeps the requests at 60 per minute or fewer (aprs.me allows 100 per IP address)
- Handling of aprs.me limits and failures: `429` with `Retry-After` pauses all requests, a failing station keeps its held position and is retried after a minute, a `400` skips the callsign, a position-less newest packet (telemetry, status) never replaces the last position
- A descriptive `User-Agent` on every request
- Altitude from the `/A=` value in the raw packet when aprs.me did not read it (OpenTracker), and removal of that value from the comment
- Cleaning of Mic-E comments: the type character and `|...` telemetry are cut and leftovers such as `_%` are hidden, while text such as `MOBILE ON 2M` is kept
- The no-GPS-fix positions (0, 0) and (50, -3) are ignored
- The symbol in the remarks has a name: `Symbol: Car (/>)` instead of `Symbol: />`. The names come from a static table of the APRS primary and alternate symbol tables (`symbols.ts`). An overlay character is read as the alternate table and shown as received (`Car (A>)`). A reserved or unknown symbol shows only the table id and code. The metadata fields `symbol` and `symbol_table` are unchanged
- A link to the station on aprs.me, and the age of the position and the last packet heard in the remarks
- Test fixtures of seven real stations (latitude and longitude rounded to 2 decimals) with tests for the helpers, the run flow (18 cases), the settings schema and the manifest
### Changed
- **Breaking:** stations come from `APRS_STATIONS` and no longer from an APRS-IS area filter. The task looks up the newest packet of each listed station on aprs.me instead of reading the APRS-IS stream
- Manifest (`capabilities.json`): name `APRS Stations`, default schedule `rate(15 seconds)`, timeout 30 seconds, memory 512 MB. These only seed new layers
- `time` and `start` are the time aprs.me received the packet (never later than now). `stale` is the earlier of that time plus `MAX_AGE_MINUTES` and the submission time plus 5 minutes, so a removed station or a stopped task is off the map within 5 minutes
- `marti_archive` is `false`, so TAK Server does not archive every resubmission
- An unknown altitude is sent as 9999999 (unknown) instead of 0
- `course` is only sent for a speed of 1 knot or more
- A station without `CallSign` keeps the name `<Station> (APRS)` and a station without `IconsetPath` the icon `Lifelines/communications_responder-communications` (iconset `de450cbf-2ffc-47fb-bd2b-ba2db89b035e`, Responder Icons) instead of the triangle of 1.x
- Dependencies: `npm outdated` shows no newer release of any runtime or dev dependency than the ones installed (`@tak-ps/etl` 11.6.0 is the latest). TypeScript stays on 6.0.3 although 7.1.2 is out, because the latest `typescript-eslint` 8.79.0 only supports TypeScript below 6.1. `npm audit` and `npm audit --production` report 0 vulnerabilities
- Major version bumps in this release: Node.js 24 to 26 (Docker base image `public.ecr.aws/lambda/nodejs:26` and `node-version` 26 in the GitHub workflows, `engines` still `>= 24`). No dependency changed its major version. GitHub Actions were already at their latest major versions
### Removed
- The APRS-IS socket and the hand-written packet parser, and the settings `APRS_HOST`, `APRS_PORT`, `CALLSIGN`, `PASSCODE`, `FILTER`, `IGNORE_SOURCES` and `RESEND_INTERVAL`
### Fixed
- The cache of version 1.x was lost at the end of every run, so a station was only shown when it was heard during the five minutes of a run
- Slow beacons (hourly trackers) no longer flicker: stations stay for `MAX_AGE_MINUTES`
- README listed the settings `COT_STALE` and `m/50` that never existed
### Upgrade
A layer that was made with 1.x keeps its old settings and has to be edited by hand:
- Fill in `APRS_STATIONS`. The old settings are dropped, and until the list is filled the task logs `no stations configured` and shows nothing
- Set the schedule to `rate(15 seconds)`, the timeout to 30 seconds and the memory to 512 MB (the old values were `rate(6 minutes)`, 360 seconds and 1024 MB)
- Field Mappings and Styles of the Output schema keep working, its fields are unchanged
## [1.1.2] - 2026-12-29
### Fixed
- Leave `course` and `speed` out of stations that do not report them. Both were sent as 0. Newer versions of `@tak-ps/node-cot` in CloudTAK write a 0 to the CoT, so every station would have shown as stopped and heading north
### Changed
- Update dependencies: `@tak-ps/etl` 11.6.0, `eslint` 10.17.0, `typescript-eslint` 8.79.0 and `tsx` 4.23.18. `npm audit` reports 0 vulnerabilities

## [1.1.1] - 2026-11-24
### Changed
- Update `@tak-ps/etl` to `^11.4.0`. CloudTAK v14 requires ETLs to be on ETL-Base v11 or higher. v11 publishes Output schemas as named schemas, so this task needed no change for that, and the release also works with CloudTAK v13
- Update the other dependencies within their existing ranges, which clears the `npm audit --production` findings that the deploy workflow checks
## [1.1.0] - 2026-10-07
### Added
- capabilities.json manifest (validated against StaticCapabilitiesSchema from @tak-ps/etl) declaring the feature:submit permission, a 360 second compute timeout and a default schedule of rate(6 minutes)
- CI embeds capabilities.json as the com.cloudtak.capabilities OCI annotation using docker buildx; the CloudFormation-export ECR lookup is unchanged
- GitHub Actions workflows etl-deploy.yml and lint.yml
- Basic node:test suite (run with tsx) wired into npm test
- Declare @eslint/js as a devDependency
### Changed
- Update @tak-ps/etl from 9.22.0 to 10.x
- Use Task.init() in the local and Lambda handler entry points
- Require Node 24 in CI, package.json engines and the Dockerfile base image
- Update dependencies including TypeScript 6 and ESLint 10, and move tsconfig.json to bundler module resolution
- Resolve npm audit advisories (49 to 0)
- Lint now covers the test directory

## [1.0.0] - 2024-01-XX

### Added
- Initial implementation of APRS ETL for TAK
- Basic APRS frame parsing
- Integration with APRS-IS servers
- Configurable filters and parameters
- Support for position reports and comments
- TAK-compatible CoT output format
- Add a .dockerignore so .git, .github, node_modules, dist, test, docs, .agents, .env*, and markdown files are kept out of the image build context
