import { Static, Type, TSchema } from '@sinclair/typebox';
import ETL, { Event, Feature, SchemaType, handler as internal, local, InvocationType, DataFlowType, fetch } from '@tak-ps/etl';
import { readFileSync } from 'node:fs';
import { symbolName } from './symbols.js';

type InputFeature = Static<typeof Feature.InputFeature>;

/** Base URL of the aprs.me API. The task requests `<API_URL>/callsign/<callsign>` */
export const DEFAULT_API_URL = 'https://aprs.me/api/v1';
export const KNOTS_TO_MS = 0.514444;
export const FEET_TO_M = 0.3048;
/** Below this speed (knots) the course of a station is noise and is left out */
export const MIN_COURSE_SPEED_KN = 1;
/**
 * Markers expire this long after a submission. The task submits every run, so a removed station or a
 * stopped task disappears within this time and a missed run does not make the markers flicker
 */
export const LIVE_STALE_MS = 5 * 60 * 1000;
/** A station that failed is not requested again before this delay */
export const FETCH_RETRY_MS = 60 * 1000;
/** No new request starts later than this into a run, so a run ends well before the next cold start would overlap */
export const FETCH_BUDGET_MS = 8000;
export const REQUEST_TIMEOUT_MS = 5000;
export const MAX_RESPONSE_BYTES = 65536;
/** aprs.me allows 100 requests per minute and IP. The refresh interval is raised so that this share is not exceeded */
export const RATE_BUDGET_PER_MINUTE = 60;
export const DEFAULT_RETRY_AFTER_MS = 60000;
export const MAX_RETRY_AFTER_MS = 900000;
/** Iconset that the `IconsetPath` of a station is relative to when it carries no iconset of its own (same as etl-inreach) */
export const ICONSET_UUID = 'de450cbf-2ffc-47fb-bd2b-ba2db89b035e';
/** Icon of a station without `IconsetPath`: `Lifelines/communications_responder-communications.png` of the iconset `ICONSET_UUID` (Responder Icons) */
export const DEFAULT_ICON = `${ICONSET_UUID}:Lifelines/communications_responder-communications`;
/** Altitude that clients show as unknown (`--`), the same value etl-metservice-weatherstations uses */
export const UNKNOWN_ALTITUDE = 9999999;
/** Positions that trackers send without a GPS fix. aprs.me hides them on its map too */
export const BOGUS_POSITIONS: Array<[number, number]> = [[50, -3], [0, 0]];

const StationItem = Type.Object({
    Station: Type.String({ description: 'APRS callsign with SSID, e.g. ZL1BW-10' }),
    CallSign: Type.Optional(Type.String({ description: 'Callsign shown in TAK. Leave blank to use the APRS callsign' })),
    CoTType: Type.Optional(Type.String({ description: 'CoT type override. Leave blank to use COT_TYPE' })),
    IconsetPath: Type.Optional(Type.String({ description: 'Custom icon, chosen with the icon picker. Leave blank for the communications responder icon', '@widget': 'icon' }))
}, {
    description: 'APRS stations to plot',
    display: 'table'
});

const Env = Type.Object({
    'APRS_STATIONS': Type.Array(StationItem, {
        description: 'APRS stations to plot. The newest position of each station is shown',
        default: []
    }),
    'API_URL': Type.String({
        description: 'aprs.me API. The task requests <API_URL>/callsign/<callsign>. A self-hosted proxy with the same response can be used',
        default: DEFAULT_API_URL
    }),
    'REFRESH_INTERVAL': Type.Number({
        description: 'Seconds between requests for the same station. Raised to the number of stations if that is higher, to stay within the aprs.me rate limit',
        default: 60,
        minimum: 15
    }),
    'MAX_AGE_MINUTES': Type.Number({
        description: 'Stations that were not heard with a position for this long are not shown',
        default: 120,
        minimum: 5,
        maximum: 1440
    }),
    'REQUEST_CONCURRENCY': Type.Integer({
        description: 'Number of requests to aprs.me at the same time',
        default: 4,
        minimum: 1,
        maximum: 10
    }),
    'COT_TYPE': Type.String({
        description: 'Default CoT type or numeric 2525D/E symbol code (SIDC) for APRS stations',
        default: '13031000001107000000'
    }),
    'DEBUG': Type.Boolean({
        description: 'Enable debug logging',
        default: false
    })
});

const APRSFrame = Type.Object({
    from: Type.String(),
    destination: Type.Optional(Type.String()),
    latitude: Type.Number(),
    longitude: Type.Number(),
    comment: Type.Optional(Type.String()),
    symbol: Type.Optional(Type.String()),
    symbol_table: Type.Optional(Type.String()),
    course: Type.Optional(Type.Number()),
    speed: Type.Optional(Type.Number()),
    altitude: Type.Optional(Type.Number()),
    timestamp: Type.Optional(Type.Number()),
    raw: Type.Optional(Type.String())
});


export type StationEntry = Static<typeof StationItem>;

/** Newest packet of a station as aprs.me reports it, reduced to the fields this task uses */
export interface Packet {
    callsign: string;
    dataType: string;
    /** When aprs.me received the packet, epoch ms */
    receivedAt: number;
    lat?: number;
    lon?: number;
    speedKn?: number;
    course?: number;
    altitudeFt?: number;
    symbol?: string;
    symbolTable?: string;
    comment: string;
    raw?: string;
    destination?: string;
    device?: string;
}

/** Newest packet of any type that was heard from a station, which can be newer than its position */
export interface Heard {
    receivedAt: number;
    dataType: string;
}

/** What is known about one listed station */
export interface StationState {
    /** Newest packet that carries a position */
    packet?: Packet;
    heard?: Heard;
    /** Last successful response */
    fetchedAt?: number;
    /** Last request, successful or not */
    lastAttempt: number;
    /** The last request failed (network, timeout, server error, bad body) */
    failed: boolean;
    /** The API rejected the callsign, so it is not requested again */
    invalid: boolean;
}

/** The part of a response that the task reads. Tests replace `Task.request` with a function returning this */
export interface ApiResponse {
    status: number;
    headers: { get(name: string): string | null };
    json(): Promise<unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finite(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function text(value: unknown): string | undefined {
    return typeof value === 'string' && value !== '' ? value : undefined;
}

/**
 * `course` (degrees) and `speed` (m/s) of a station.
 * An unknown value is left out. CloudTAK reads `null` (which is how `NaN` is sent) as 0,
 * and a 0 is drawn as due north or stopped.
 * In APRS a course of 000 means unknown, due north is 360. Trackers also keep sending the last course
 * while they stand still, so a course is only kept for a station that moves at `MIN_COURSE_SPEED_KN` or more.
 */
export function trackProperties(course?: number, speedKn?: number): { course?: number; speed?: number } {
    const moving = Number.isFinite(speedKn) && Number(speedKn) >= MIN_COURSE_SPEED_KN;
    return {
        ...(moving && Number.isFinite(course) && course !== 0 ? { course } : {}),
        ...(Number.isFinite(speedKn) ? { speed: Number(speedKn) * KNOTS_TO_MS } : {})
    };
}

/**
 * Callsign as listed by the admin: trimmed and upper case. Empty values and values that would change
 * the request URL (`/ ? # %`, whitespace) give `undefined`. The format is not checked further, aprs.me
 * decides what a valid name is (it also accepts tactical and CWOP names).
 */
export function normalizeStation(raw: string): string | undefined {
    const station = String(raw ?? '').trim().toUpperCase();
    if (station === '' || /[/\\?#%\s]/.test(station)) return undefined;
    return station;
}

/**
 * Packet of a `GET /callsign/<call>` response. `data: null` (unknown station) gives `null`.
 * A body that is not an aprs.me answer, or a packet without a usable time, throws.
 * A position that is missing, out of range or a known no-GPS-fix value leaves `lat` and `lon` unset, and
 * the speed, course and altitude of such a packet are dropped with it.
 */
export function parsePacket(body: unknown): Packet | null {
    if (!isRecord(body) || !('data' in body)) throw new Error('Response has no data field');
    const data = body.data;
    if (data === null) return null;
    if (!isRecord(data)) throw new Error('Response data is not an object');

    const receivedAt = typeof data.received_at === 'string' ? Date.parse(data.received_at) : NaN;
    if (!Number.isFinite(receivedAt)) throw new Error('Packet has no valid received_at');

    const packet: Packet = {
        callsign: text(data.callsign) ?? text(data.sender) ?? '',
        dataType: text(data.data_type) ?? 'unknown',
        receivedAt,
        comment: typeof data.comment === 'string' ? data.comment : '',
        raw: text(data.raw_packet),
        destination: text(data.destination)
    };

    if (isRecord(data.symbol)) {
        packet.symbol = text(data.symbol.code);
        packet.symbolTable = text(data.symbol.table_id);
    }

    if (isRecord(data.equipment)) {
        const model = text(data.equipment.device_model);
        const vendor = text(data.equipment.device_vendor);
        if (model) packet.device = vendor && vendor !== 'Unknown' ? `${model} (${vendor})` : model;
    }

    const position = isRecord(data.position) ? data.position : undefined;
    const lat = finite(position?.latitude);
    const lon = finite(position?.longitude);
    if (
        data.has_position !== false
        && position
        && lat !== undefined && lon !== undefined
        && Math.abs(lat) <= 90 && Math.abs(lon) <= 180
        && !BOGUS_POSITIONS.some(([bogusLat, bogusLon]) => lat === bogusLat && lon === bogusLon)
    ) {
        packet.lat = lat;
        packet.lon = lon;
        packet.speedKn = finite(position.speed);
        packet.course = finite(position.course);
        packet.altitudeFt = finite(position.altitude);
    }

    return packet;
}

export function hasPosition(packet: Packet): boolean {
    return packet.lat !== undefined && packet.lon !== undefined;
}

/**
 * Altitude in feet that some trackers (OpenTracker) leave in the packet as `/A=001109` without aprs.me reading it.
 * The field is 6 characters wide, a negative altitude is `/A=-00007`
 */
function rawAltitudeFeet(packet: Packet): number | undefined {
    const match = packet.raw?.match(/\/A=(-\d{5}|\d{6})/);
    return match ? parseInt(match[1], 10) : undefined;
}

/** Altitude in feet, from the position or else from the `/A=` value in the raw packet */
export function altitudeFeet(packet: Packet): number | undefined {
    return packet.altitudeFt ?? rawAltitudeFeet(packet);
}

/** Altitude in metres, or `undefined` if the packet has none */
export function altitudeMeters(packet: Packet): number | undefined {
    const feet = altitudeFeet(packet);
    return feet === undefined ? undefined : feet * FEET_TO_M;
}

/**
 * Comment of a packet as it is shown, or an empty string.
 * - The `/A=` altitude that aprs.me did not read is removed from the start of the comment
 * - Mic-E packets carry the status text after a type byte (`` ` `` or `'`) and sometimes `|...` telemetry.
 *   Both are cut, and the rest is only kept when it holds 3 letters or digits in a row, which hides
 *   leftovers like `_%` but keeps `MOBILE ON 2M`
 * - Control characters are removed and the text is cut at 200 characters
 */
export function cleanComment(packet: Packet): string {
    let comment = packet.comment ?? '';

    if (packet.altitudeFt === undefined && rawAltitudeFeet(packet) !== undefined) {
        comment = comment.replace(/^A=(?:-\d{5}|\d{6})/, '');
    }

    if (packet.dataType === 'mic_e') {
        if (comment.startsWith('`') || comment.startsWith('\'')) comment = comment.slice(1);
        comment = comment.replace(/\|.*$/s, '');
        if (!/[A-Za-z0-9]{3}/.test(comment)) return '';
    }

    comment = Array.from(comment).filter((char) => {
        const code = char.codePointAt(0) ?? 0;
        return code >= 32 && code !== 127;
    }).join('').trim();

    return comment.slice(0, 200);
}

/** Milliseconds between two requests for one station: the refresh interval, raised to stay within the rate budget */
export function refreshIntervalMs(refreshSeconds: number, stationCount: number): number {
    return Math.max(refreshSeconds, Math.ceil(stationCount * 60 / RATE_BUDGET_PER_MINUTE), 15) * 1000;
}

/**
 * Whether a station has to be requested: there is no data, or it is older than the refresh interval,
 * and, if the previous request failed, the retry delay has passed. A successful request does not delay
 * the next one, so a refresh interval below the retry delay is honored.
 */
export function needsFetch(state: { fetchedAt?: number; lastAttempt: number; failed?: boolean }, now: number, refreshMs: number): boolean {
    const due = state.fetchedAt === undefined || now - state.fetchedAt >= refreshMs;
    return due && (!state.failed || now - state.lastAttempt >= FETCH_RETRY_MS);
}

/**
 * Length of a schedule such as `rate(15 seconds)` or `rate(1 hour)` in seconds. Cron expressions and
 * anything else give `undefined`.
 */
export function parseScheduleSeconds(schedule: string | null | undefined): number | undefined {
    const match = schedule?.trim().match(/^rate\(\s*(\d+)\s+(second|minute|hour|day)s?\s*\)$/i);
    if (!match) return undefined;
    const value = parseInt(match[1], 10);
    const unit = { second: 1, minute: 60, hour: 3600, day: 86400 }[match[2].toLowerCase() as 'second'];
    return value > 0 ? value * unit : undefined;
}

/**
 * Age in words, e.g. `6 minutes ago`. A time slightly in the future (clock difference) counts as just now.
 */
export function formatRelativeAgo(diffMs: number): string {
    const ms = Math.max(0, diffMs);
    const minutes = Math.floor(ms / 60000);
    const hours = Math.floor(ms / 3600000);
    const days = Math.floor(ms / 86400000);

    if (ms < 60000) return 'less than a minute ago';
    if (ms < 3600000) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
    if (ms < 86400000) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
    return `${days} day${days === 1 ? '' : 's'} ago`;
}

/**
 * Packet to keep for a station. A fresh packet without a position never replaces a held position, and a
 * fresh position never replaces a newer one (aprs.me can answer from an older copy).
 */
export function mergePacket(held: Packet | undefined, fresh: Packet | null | undefined): Packet | undefined {
    if (!fresh || !hasPosition(fresh)) return held;
    if (held && held.receivedAt > fresh.receivedAt) return held;
    return fresh;
}

/**
 * Delay in ms from a `Retry-After` header, which is a number of seconds or an HTTP date.
 * The result is between 1 second and `MAX_RETRY_AFTER_MS`, and `DEFAULT_RETRY_AFTER_MS` if there is no usable value.
 */
export function parseRetryAfter(value: string | null | undefined, now: number): number {
    const trimmed = value?.trim();
    if (!trimmed) return DEFAULT_RETRY_AFTER_MS;

    let ms: number;
    if (/^\d+$/.test(trimmed)) {
        ms = parseInt(trimmed, 10) * 1000;
    } else {
        // An HTTP date has letters, which keeps text like `-5` from being read as a year
        const date = /[A-Za-z]/.test(trimmed) ? Date.parse(trimmed) : NaN;
        if (Number.isNaN(date)) return DEFAULT_RETRY_AFTER_MS;
        ms = date - now;
    }

    return Math.min(MAX_RETRY_AFTER_MS, Math.max(1000, ms));
}

/**
 * When a marker expires: when the packet reaches the maximum age, but never later than `LIVE_STALE_MS`
 * after this submission. The first limit makes a station expire in every client at the same moment, the
 * second makes a station that is removed from the list, or a stopped task, disappear soon.
 */
export function staleFor(receivedAt: number, now: number, maxAgeMs: number): number {
    return Math.min(receivedAt + maxAgeMs, now + LIVE_STALE_MS);
}

/**
 * Icon reference of a station.
 * The icon picker of CloudTAK stores `<iconset uid>/<folder>/<name>`, which is used as it is (the CoT
 * code turns `uid:path` into the same form and adds `.png`). A path without an iconset uid, such as
 * `Lifelines/communications_infrastructure-gray-halo.png` as used for etl-inreach, is taken from `ICONSET_UUID`.
 */
export function iconFor(iconsetPath: string | undefined): string {
    const path = iconsetPath?.trim();
    if (!path) return DEFAULT_ICON;
    if (path.includes(':') || path.startsWith('COT_MAPPING_') || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//i.test(path)) return path;
    return `${ICONSET_UUID}:${path}`;
}

function rounded(value: number, digits = 1): number {
    return Number(value.toFixed(digits));
}

/**
 * Remarks of a station. The ages are relative to `now`, so the remarks are built on every submission.
 */
export function remarks(station: string, packet: Packet, heard: Heard | undefined, now: number): string {
    const lines = [
        `Callsign: ${station}`,
        `Position received: ${new Date(packet.receivedAt).toISOString()} (${formatRelativeAgo(now - packet.receivedAt)})`
    ];

    if (heard && heard.receivedAt > packet.receivedAt) {
        lines.push(`Last heard: ${formatRelativeAgo(now - heard.receivedAt)} (${heard.dataType})`);
    }

    const track = trackProperties(packet.course, packet.speedKn);
    if (packet.speedKn !== undefined) {
        lines.push(`Speed: ${rounded(packet.speedKn * 1.852)} km/h (${rounded(packet.speedKn)} kn)`);
    }
    if (track.course !== undefined) lines.push(`Course: ${track.course}°`);

    const feet = altitudeFeet(packet);
    const meters = altitudeMeters(packet);
    if (feet !== undefined && meters !== undefined) lines.push(`Altitude: ${rounded(meters)} m (${rounded(feet, 0)} ft)`);

    const comment = cleanComment(packet);
    if (comment) lines.push(`Comment: ${comment}`);
    if (packet.symbol) {
        const id = `${packet.symbolTable ?? ''}${packet.symbol}`;
        const name = symbolName(packet.symbolTable, packet.symbol);
        lines.push(`Symbol: ${name ? `${name} (${id})` : id}`);
    }
    if (packet.device) lines.push(`Device: ${packet.device}`);
    lines.push(`Packet type: ${packet.dataType}`);
    if (packet.raw) lines.push(`Raw: ${packet.raw}`);

    return lines.join('\n');
}

/**
 * CoT feature of a station with a position.
 * `time` and `start` are when aprs.me received the packet (never in the future), `stale` follows `staleFor()`.
 */
export function stationFeature(
    entry: StationEntry,
    packet: Packet,
    heard: Heard | undefined,
    opts: { cotType: string; maxAgeMs: number },
    now: number
): InputFeature {
    if (packet.lat === undefined || packet.lon === undefined) throw new Error(`Packet of ${entry.Station} has no position`);

    const station = entry.Station;
    const time = new Date(Math.min(packet.receivedAt, now)).toISOString();
    const track = trackProperties(packet.course, packet.speedKn);
    const altitude = altitudeMeters(packet);
    const comment = cleanComment(packet);
    const id = `APRS.${station}`;

    const metadata: Record<string, unknown> = {
        from: station,
        latitude: packet.lat,
        longitude: packet.lon,
        timestamp: packet.receivedAt
    };
    if (packet.destination) metadata.destination = packet.destination;
    if (comment) metadata.comment = comment;
    if (packet.symbol) metadata.symbol = packet.symbol;
    if (packet.symbolTable) metadata.symbol_table = packet.symbolTable;
    if (track.course !== undefined) metadata.course = track.course;
    if (track.speed !== undefined) metadata.speed = track.speed;
    if (altitude !== undefined) metadata.altitude = altitude;
    if (packet.raw) metadata.raw = packet.raw;

    return {
        id,
        type: 'Feature',
        properties: {
            // Emitted as <marti archive="false"> so TAK Server does not archive these stations,
            // which are submitted every few seconds
            marti_archive: false,
            type: entry.CoTType?.trim() || opts.cotType,
            callsign: entry.CallSign?.trim() || `${station} (APRS)`,
            time,
            start: time,
            stale: new Date(staleFor(packet.receivedAt, now, opts.maxAgeMs)).toISOString(),
            ...track,
            icon: iconFor(entry.IconsetPath),
            remarks: remarks(station, packet, heard, now),
            links: [{
                uid: id,
                relation: 'r-u',
                mime: 'text/html',
                url: `https://aprs.me/info/${encodeURIComponent(station)}`,
                remarks: 'aprs.me'
            }],
            metadata
        },
        geometry: {
            type: 'Point',
            coordinates: [packet.lon, packet.lat, altitude ?? UNKNOWN_ALTITUDE]
        }
    };
}

function userAgent(): string {
    let version = 'unknown';
    try {
        const pkg: unknown = JSON.parse(readFileSync('package.json', 'utf-8'));
        if (isRecord(pkg) && typeof pkg.version === 'string') version = pkg.version;
    } catch {
        // The version is only informational
    }
    return `TAK-NZ etl-aprs/${version} (+https://github.com/TAK-NZ/etl-aprs)`;
}

// The last positions are kept at module level so a warm Lambda container keeps them between runs. With a
// schedule of 15 seconds, nearly every run reuses the cache and aprs.me is only requested every REFRESH_INTERVAL.
const cache = new Map<string, StationState>();
let cacheSource: string | undefined;
/** After a 429 from aprs.me no request is made before this time. All stations share one IP address and one limit */
let blockedUntil = 0;
let planLogged = false;

/** Forget everything kept between runs. For tests */
export function resetState(): void {
    cache.clear();
    cacheSource = undefined;
    blockedUntil = 0;
    planLogged = false;
}

export default class Task extends ETL {
    static name = 'etl-aprs';
    static flow = [DataFlowType.Incoming];
    static invocation = [InvocationType.Schedule];

    async schema(
        type: SchemaType = SchemaType.Input,
        flow: DataFlowType = DataFlowType.Incoming
    ): Promise<TSchema> {
        if (flow === DataFlowType.Incoming) {
            if (type === SchemaType.Input) {
                return Env;
            } else {
                return APRSFrame;
            }
        } else {
            return Type.Object({});
        }
    }

    /**
     * One GET to the aprs.me API. Everything that leaves the task goes through here, so tests replace this method.
     * The fetch of `@tak-ps/etl` refuses private addresses, so a proxy has to be reachable on a public host name.
     */
    async request(url: string): Promise<ApiResponse> {
        return await fetch(url, {
            timeout: REQUEST_TIMEOUT_MS,
            maxBytes: MAX_RESPONSE_BYTES,
            headers: {
                'Accept': 'application/json',
                'User-Agent': userAgent()
            }
        });
    }

    /**
     * Request the newest packet of one station and update its state. Never throws: a failure is recorded
     * on the state, so one bad station does not stop the others.
     */
    private async refresh(base: string, station: string, state: StationState, debug: boolean): Promise<void> {
        const previousAttempt = state.lastAttempt;
        state.lastAttempt = Date.now();

        try {
            const res = await this.request(`${base}/callsign/${encodeURIComponent(station)}`);
            if (debug) console.log(`ok - GET ${base}/callsign/${station} ${res.status}`);

            if (res.status === 429) {
                const delay = parseRetryAfter(res.headers.get('retry-after'), Date.now());
                blockedUntil = Math.max(blockedUntil, Date.now() + delay);
                // The station was not looked up, so it is due again as soon as the block ends
                state.lastAttempt = previousAttempt;
                state.failed = true;
                console.error(`not ok - ${station}: aprs.me rate limit reached, no requests for ${Math.round(delay / 1000)}s`);
                return;
            }

            if (res.status === 400) {
                state.invalid = true;
                state.failed = false;
                console.error(`not ok - ${station}: rejected as an invalid callsign by ${base}, skipping it until the list changes`);
                return;
            }

            if (res.status < 200 || res.status > 299) throw new Error(`HTTP ${res.status}`);

            const packet = parsePacket(await res.json());
            state.fetchedAt = Date.now();
            state.failed = false;

            if (!packet) {
                if (debug) console.log(`ok - ${station}: not known to aprs.me`);
                return;
            }

            if (!state.heard || packet.receivedAt >= state.heard.receivedAt) {
                state.heard = { receivedAt: packet.receivedAt, dataType: packet.dataType };
            }
            state.packet = mergePacket(state.packet, packet);
            if (debug && !hasPosition(packet)) console.log(`ok - ${station}: newest packet is ${packet.dataType} without a position`);
        } catch (err) {
            state.failed = true;
            console.error(`not ok - ${station}: ${err instanceof Error ? err.message : String(err)}`);
        }
    }

    async control(): Promise<void> {
        const env = await this.env(Env);
        const base = env.API_URL.trim().replace(/\/+$/, '');

        // Listed stations: normalized, without empty entries and duplicates
        const entries = new Map<string, StationEntry>();
        for (const item of env.APRS_STATIONS) {
            const station = normalizeStation(item.Station);
            if (!station) {
                console.error(`not ok - ignoring the entry "${item.Station}", it is not a callsign`);
            } else if (entries.has(station)) {
                console.error(`not ok - ${station} is listed more than once, using the first entry`);
            } else {
                entries.set(station, { ...item, Station: station });
            }
        }

        if (cacheSource !== base) {
            cache.clear();
            blockedUntil = 0;
            cacheSource = base;
        }
        for (const station of cache.keys()) {
            if (!entries.has(station)) cache.delete(station);
        }

        if (entries.size === 0) {
            console.log('ok - no stations configured, set APRS_STATIONS');
            return;
        }

        const refreshMs = refreshIntervalMs(env.REFRESH_INTERVAL, entries.size);
        const maxAgeMs = env.MAX_AGE_MINUTES * 60 * 1000;

        if (env.DEBUG || !planLogged) {
            const schedule = this.layer?.incoming?.cron;
            const scheduleSeconds = parseScheduleSeconds(schedule);
            console.log(`ok - ${entries.size} stations from ${base}, each requested every ${Math.round(refreshMs / 1000)}s, schedule ${schedule ?? 'unknown'}`);
            if (scheduleSeconds === undefined || scheduleSeconds * 1000 > LIVE_STALE_MS) {
                console.error(`not ok - the markers expire ${LIVE_STALE_MS / 60000} minutes after a submission, so the schedule has to be shorter than that`);
            }
            planLogged = true;
        }

        for (const station of entries.keys()) {
            if (!cache.has(station)) cache.set(station, { lastAttempt: 0, failed: false, invalid: false });
        }

        // Request the stations that are due. A cold start requests all of them
        const runStart = Date.now();
        const due = [...entries.keys()].filter((station) => {
            const state = cache.get(station)!;
            return !state.invalid && needsFetch(state, runStart, refreshMs);
        });

        let next = 0;
        const worker = async () => {
            while (next < due.length) {
                // Stations that are not reached are still due in the next run
                if (Date.now() - runStart >= FETCH_BUDGET_MS || Date.now() < blockedUntil) return;
                const station = due[next++];
                await this.refresh(base, station, cache.get(station)!, env.DEBUG);
            }
        };
        if (Date.now() >= blockedUntil) {
            await Promise.all(Array.from({ length: Math.min(env.REQUEST_CONCURRENCY, due.length) }, worker));
        }

        // Submit every station that was heard with a position recently enough
        const now = Date.now();
        const features: InputFeature[] = [];
        for (const [station, entry] of entries) {
            const state = cache.get(station)!;
            if (!state.packet || now - state.packet.receivedAt >= maxAgeMs) continue;
            features.push(stationFeature(entry, state.packet, state.heard, { cotType: env.COT_TYPE, maxAgeMs }, now));
        }

        const failed = [...entries.keys()].filter((station) => cache.get(station)!.failed);
        if (failed.length) {
            console.error(`not ok - ${failed.length} of ${entries.size} stations could not be requested: ${failed.join(', ')}`);
        }

        // An empty submission is a no-op in CloudTAK, markers only leave a map when they go stale
        if (features.length) {
            console.log(`ok - submitting ${features.length} of ${entries.size} stations`);
            await this.submit({ type: 'FeatureCollection', features });
        } else {
            console.log(`ok - no station to show, ${entries.size} listed`);
        }

        // Nothing to show while requests fail is an error, so that the layer shows it. A single bad station is not
        if (features.length === 0 && (failed.length > 0 || Date.now() < blockedUntil)) {
            throw new Error(`No stations to show and ${failed.length} of ${entries.size} could not be requested${Date.now() < blockedUntil ? ', aprs.me rate limit reached' : ''}`);
        }
    }
}

await local(await Task.init(import.meta.url), import.meta.url);

export async function handler(event: Event = {}) {
    return await internal(await Task.init(import.meta.url), event);
}