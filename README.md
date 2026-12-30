# ETL-APRS
<p align='center'>Current position of listed APRS (Automatic Packet Reporting System) stations</p>

## Overview
This ETL plots the newest position of each APRS station on a list that you maintain, for example the callsigns of your team's radios and trackers. It looks up each station on the [aprs.me](https://aprs.me) API and sends it to TAK as a Cursor-on-Target (CoT) marker.

Version 2.0 replaces the APRS-IS stream with an area filter of versions 1.x. See the [CHANGELOG](CHANGELOG.md) for how to upgrade a layer.

## How it works
- CloudTAK runs the task every 15 seconds.
- aprs.me is requested for a station every `REFRESH_INTERVAL` seconds (60 by default), one request per station. The newest position of each station is kept in memory.
- Every run submits all kept stations again, with a stale time 5 minutes after the submission. A station you remove from the list, a disabled layer or a stopped task is therefore gone from the map within 5 minutes.
- The memory lasts as long as the Lambda environment does. After a restart every station is requested again.

## Data Source
[aprs.me](https://aprs.me) shows packets that amateur radio operators send over APRS and that reach the APRS-IS network. The data is amateur radio data, published by the stations themselves. Please keep the polling light: the default is one request per station per minute, and the task sends a `User-Agent` that names this project.

## Configuration
### Stations
Add the stations to `APRS_STATIONS`:

```json
{
  "APRS_STATIONS": [
    {
      "Station": "ZL1BW-10"
    },
    {
      "Station": "ZL3GA-9",
      "CallSign": "Rescue 1",
      "CoTType": "a-f-G-E-V",
      "IconsetPath": "de450cbf-2ffc-47fb-bd2b-ba2db89b035e/Lifelines/communications_infrastructure-gray-halo.png"
    },
    { "Station": "ZL3SV-7" },
    { "Station": "ZL1BFG-7" },
    { "Station": "ZL2PO-8" },
    { "Station": "ZL2TGC-12" },
    { "Station": "ZL3TOY-12" }
  ]
}
```

| Field | Description |
|-------|-------------|
| `Station` | APRS callsign with SSID, for example `ZL1BW-10`. `ZL1BW` and `ZL1BW-10` are different stations. Lower case is accepted. Entries that cannot be a callsign (empty, or containing `/ ? # %` or spaces) are ignored, and the first of a duplicate is used |
| `CallSign` | Optional. Callsign shown in TAK. Without it the marker is called `<Station> (APRS)` |
| `CoTType` | Optional. CoT type of this station. Without it `COT_TYPE` is used |
| `IconsetPath` | Optional. Icon of this station. CloudTAK shows an icon picker for this field, which stores `<iconset uid>/<folder>/<name>`. A path without an iconset uid (`Lifelines/communications_infrastructure-gray-halo.png`, as used by etl-inreach) is taken from the iconset `de450cbf-2ffc-47fb-bd2b-ba2db89b035e`. Without it the icon `Lifelines/communications_responder-communications` of that iconset is used |

### Settings
| Setting | Description | Default |
|---------|-------------|---------|
| `APRS_STATIONS` | Stations to plot, see above | `[]` |
| `API_URL` | aprs.me API. The task requests `<API_URL>/callsign/<callsign>`. A self-hosted proxy with the same response can be used, but it has to be reachable on a public host name, because the task refuses private addresses | `https://aprs.me/api/v1` |
| `REFRESH_INTERVAL` | Seconds between requests for the same station. At least 15. Raised to the number of stations if that is higher | `60` |
| `MAX_AGE_MINUTES` | A station that was last heard with a position longer ago than this is not shown. 5 to 1440 | `120` |
| `REQUEST_CONCURRENCY` | Requests to aprs.me at the same time, 1 to 10 | `4` |
| `COT_TYPE` | CoT type, or a 20 digit 2525D/E symbol code (SIDC), for stations without a `CoTType` | `13031000001107000000` |
| `DEBUG` | Log every request and the plan of each run | `false` |

### Layer settings
Set these on the layer in CloudTAK. A layer you create from this image gets them from the manifest. **A layer that already exists keeps its old values and has to be edited by hand.**

| Layer setting | Value | Why |
|---------------|-------|-----|
| Schedule | `rate(15 seconds)` | The markers expire 5 minutes after a submission. The task logs an error when the schedule is longer than that |
| Timeout | 30 seconds | A run takes at most about 13 seconds (8 seconds to start requests, 5 seconds request timeout) |
| Memory | 512 MB | |

## What is sent to TAK
| CoT property | Value |
|--------------|-------|
| `uid` | `APRS.<Station>`, the same as in version 1.x |
| `callsign` | `CallSign`, else `<Station> (APRS)` |
| `time`, `start` | When aprs.me received the packet (never later than now). The age of a position is information, so it is not reset on every submission |
| `stale` | The earlier of the packet time plus `MAX_AGE_MINUTES` and the submission time plus 5 minutes |
| Position | Latitude and longitude of the newest packet that has a position. The no-fix positions (0, 0) and (50, -3) are ignored |
| Altitude | In metres (aprs.me gives feet). When aprs.me has none, the `/A=` value in the raw packet is used. Without either, 9999999 (shown as unknown) |
| `speed` | In m/s (aprs.me gives knots). Left out when unknown |
| `course` | Degrees. Left out when the speed is unknown or below 1 knot, and when it is 0 (unknown in APRS), because trackers keep sending the last course while they stand still |
| Remarks | Callsign, when and how long ago the position was received, speed, course, altitude, comment, symbol (as `Car (/>)`: the name, then the table id and code as received; only the table id and code when the symbol has no name), device, packet type and the raw packet. `Last heard` appears when a newer packet without a position (telemetry, status) came after the position |
| Comment | The comment of the packet without control characters, at most 200 characters. For Mic-E packets the leading type character and trailing `\|...` telemetry are removed, and the text is only shown when it holds at least 3 letters or digits in a row |
| `marti_archive` | `false`, so TAK Server does not store every resubmission. It keeps no position history of these stations |
| Link | `https://aprs.me/info/<Station>` |

## Behavior
- **Stations without a position.** aprs.me answers with the newest packet of any type. When it is telemetry or status, the station stays at its last known position. After a restart of the task, such a station is plotted only once its next position packet arrives. A station that aprs.me does not know is not plotted.
- **Max age.** A station whose newest position is `MAX_AGE_MINUTES` old or older is not submitted, and it leaves the map at the stale time of its last submission. The default of 120 minutes covers hourly beacons with one lost packet. The API itself holds packets for only about one day.
- **Rate limit.** aprs.me allows 100 requests per minute per IP address. The task keeps to 60: with `REFRESH_INTERVAL` 60, up to 60 stations are requested once a minute, and a longer list raises the interval to the number of stations in seconds. On a `429` answer no request is made until the time in the `Retry-After` header has passed (60 seconds if absent, at most 15 minutes), and the stations that are held keep being submitted. The IP address is shared with other users of the same Lambda network.
- **Errors.** A station that cannot be requested (network, timeout, server error, bad answer) keeps its held position and is tried again after a minute. A callsign that aprs.me rejects with `400` is logged and skipped until the list changes. The run fails, so that the layer shows the error, only when no station can be shown and at least one request failed or was blocked. A list that is empty, or stations that are all unknown or too old, is not an error.

## Development
```bash
npm install
npm run build
npm run lint
npm test
```

The tests in `test/` use captured aprs.me responses of seven stations (`test/fixtures`). Their latitude and longitude are rounded to 2 decimals, and so is the position inside the raw packets.

## License
TAK.NZ is distributed under [AGPL-3.0-only](LICENSE)

Copyright (C) 2025 - Christian Elsen, Team Awareness Kit New Zealand (TAK.NZ)
