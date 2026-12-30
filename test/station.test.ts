import test from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';

// task.ts calls Task.init() at module scope which requires an ETL environment,
// so these must be set before the dynamic import below
process.env.ETL_API = process.env.ETL_API || 'http://localhost:5001';
process.env.ETL_LAYER = process.env.ETL_LAYER || '1';
process.env.ETL_TOKEN = process.env.ETL_TOKEN || 'etl.test-token';

const {
    FETCH_RETRY_MS,
    LIVE_STALE_MS,
    DEFAULT_ICON,
    ICONSET_UUID,
    UNKNOWN_ALTITUDE,
    parsePacket,
    altitudeMeters,
    cleanComment,
    staleFor,
    mergePacket,
    parseRetryAfter,
    refreshIntervalMs,
    normalizeStation,
    needsFetch,
    parseScheduleSeconds,
    formatRelativeAgo,
    iconFor,
    stationFeature
} = await import('../task.js');
type Packet = NonNullable<ReturnType<typeof parsePacket>>;

// The clock of the capture, 4 minutes after the newest packet. The coordinates of the fixtures are rounded to 2 decimals
const NOW = Date.parse('2026-12-30T01:30:00Z');

async function fixture(call: string): Promise<unknown> {
    return JSON.parse(await readFile(new URL(`./fixtures/${call}.json`, import.meta.url), 'utf-8'));
}

async function packet(call: string): Promise<Packet> {
    const parsed = parsePacket(await fixture(call));
    assert.ok(parsed, `${call} fixture has no data`);
    return parsed;
}

const mic = (comment: string): Packet => ({ callsign: 'ZL3TOY-12', dataType: 'mic_e', receivedAt: NOW, comment });

test('parsePacket reads a position with speed, course and altitude (ZL1BW-10)', async (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    const p = await packet('ZL1BW-10');
    assert.equal(p.callsign, 'ZL1BW-10');
    assert.equal(p.dataType, 'position_with_message');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T00:44:45Z'));
    assert.equal(p.lat, -43.54);
    assert.equal(p.lon, 172.66);
    assert.equal(p.speedKn, 2.9960194991849343);
    assert.equal(p.course, 152);
    assert.equal(p.altitudeFt, -7);
    assert.equal(p.symbol, '[');
    assert.equal(p.symbolTable, '/');
    assert.equal(p.destination, 'APRDF3');
    assert.equal(p.device, 'RadioFoundry firmware (RadioFoundry)');
    assert.ok(Math.abs((altitudeMeters(p) ?? NaN) - -2.134) < 0.001);
    assert.equal(cleanComment(p), '');
});

test('parsePacket reads a Mic-E packet at rest (ZL3TOY-12)', async () => {
    const p = await packet('ZL3TOY-12');
    assert.equal(p.dataType, 'mic_e');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T00:43:40Z'));
    assert.equal(p.lat, -43.54);
    assert.equal(p.lon, 172.62);
    assert.equal(p.speedKn, 0);
    assert.equal(p.course, 50);
    assert.equal(p.symbol, 'j');
    assert.ok(Math.abs((altitudeMeters(p) ?? NaN) - 18) < 0.001);
    assert.equal(p.comment, '`_%');
    assert.equal(cleanComment(p), '', 'the Mic-E leftover is hidden');
    assert.equal(p.device, 'FTM-400 (Yaesu)');
});

test('parsePacket reads the altitude from the raw packet when aprs.me did not (ZL3GA-9)', async () => {
    const p = await packet('ZL3GA-9');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T01:16:40Z'));
    assert.equal(p.lat, -42.6);
    assert.equal(p.lon, 172.77);
    assert.equal(p.speedKn, 47);
    assert.equal(p.course, 209);
    assert.equal(p.altitudeFt, undefined);
    assert.ok(p.raw?.includes('/A=001109'));
    assert.ok(Math.abs((altitudeMeters(p) ?? NaN) - 338.02) < 0.01);
    assert.equal(p.comment, 'A=00110935C Fortuner');
    assert.equal(cleanComment(p), '35C Fortuner');
});

test('parsePacket ignores the packet timestamp (ZL3SV-7)', async () => {
    const p = await packet('ZL3SV-7');
    const body = await fixture('ZL3SV-7') as { data: { timestamp: string } };
    assert.equal(body.data.timestamp, '1798593064', 'the fixture keeps the epoch timestamp aprs.me sends');
    assert.equal(p.dataType, 'timestamped_position');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T01:14:04Z'));
    assert.equal(p.lat, -41.1);
    assert.equal(p.lon, 172.97);
    assert.equal(p.speedKn, 16);
    assert.equal(p.course, 216);
    assert.ok(Math.abs((altitudeMeters(p) ?? NaN) - 11.887) < 0.001);
    assert.equal(cleanComment(p), 'LEXUS RX450h 4WD Hybrid - Black SUV SE');
});

test('parsePacket reads a position without speed and course (ZL1BFG-7)', async () => {
    const p = await packet('ZL1BFG-7');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T01:18:22Z'));
    assert.equal(p.lat, -41.33);
    assert.equal(p.lon, 173.24);
    assert.equal(p.speedKn, undefined);
    assert.equal(p.course, undefined);
    assert.ok(Math.abs((altitudeMeters(p) ?? NaN) - 61.874) < 0.001);
    assert.equal(cleanComment(p), '');
});

test('parsePacket gives a packet without position for telemetry (ZL2PO-8)', async () => {
    const p = await packet('ZL2PO-8');
    assert.equal(p.dataType, 'telemetry');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T01:14:05Z'));
    assert.equal(p.lat, undefined);
    assert.equal(p.lon, undefined);
    assert.equal(p.symbol, undefined);
    assert.equal(altitudeMeters(p), undefined);
    assert.equal(cleanComment(p), '');
});

test('parsePacket keeps a real altitude of 0 (ZL2TGC-12)', async () => {
    const p = await packet('ZL2TGC-12');
    assert.equal(p.dataType, 'mic_e');
    assert.equal(p.receivedAt, Date.parse('2026-12-30T01:02:41Z'));
    assert.equal(p.lat, -40.89);
    assert.equal(p.lon, 175.01);
    assert.equal(p.speedKn, 10);
    assert.equal(p.course, 266);
    assert.equal(p.symbol, 'k');
    assert.equal(altitudeMeters(p), 0);
    assert.equal(p.comment, '\'|3');
    assert.equal(cleanComment(p), '');
    assert.equal(p.device, undefined, 'equipment is null');
});

test('parsePacket gives null for an unknown station', () => {
    assert.equal(parsePacket({ data: null, message: 'No packets found for callsign ZL9ZZZ-1' }), null);
});

test('parsePacket throws for bodies that are not a packet', async () => {
    assert.throws(() => parsePacket(null), /no data field/);
    assert.throws(() => parsePacket({ error: { code: 'generic_error' } }), /no data field/);
    assert.throws(() => parsePacket({ data: 'x' }), /not an object/);
    const body = await fixture('ZL1BW-10') as { data: Record<string, unknown> };
    assert.throws(() => parsePacket({ data: { ...body.data, received_at: undefined } }), /received_at/);
    assert.throws(() => parsePacket({ data: { ...body.data, received_at: 'yesterday' } }), /received_at/);
});

test('parsePacket treats no-GPS-fix and invalid positions as no position', async () => {
    const body = await fixture('ZL3SV-7') as { data: { position: Record<string, unknown> } };
    const withPosition = (latitude: unknown, longitude: unknown, extra: Record<string, unknown> = {}) =>
        parsePacket({ data: { ...body.data, ...extra, position: { ...body.data.position, latitude, longitude } } });

    for (const [lat, lon] of [[0, 0], [50, -3], [91, 172], [-41, 181], [NaN, 172], ['-41', '172'], [null, null]]) {
        const p = withPosition(lat, lon);
        assert.ok(p, `${lat},${lon}`);
        assert.equal(p.lat, undefined, `${lat},${lon} has no position`);
        assert.equal(p.speedKn, undefined, 'speed goes with the position');
        assert.equal(p.dataType, 'timestamped_position');
    }

    assert.equal(withPosition(-41.1, 172.97, { has_position: false })?.lat, undefined);
    assert.equal(withPosition(0, 172.97)?.lat, 0, 'only the exact pair (0, 0) is a no-fix value');
    assert.equal(parsePacket({ data: { ...body.data, position: null } })?.lat, undefined);
});

test('altitudeMeters needs a position altitude or an /A= value', () => {
    const p = { ...mic(''), dataType: 'position' };
    assert.equal(altitudeMeters(p), undefined);
    assert.equal(altitudeMeters({ ...p, raw: 'X>Y:!pos/A=-00007' })?.toFixed(3), '-2.134');
    assert.equal(altitudeMeters({ ...p, raw: 'X>Y:!pos/A=000039' })?.toFixed(3), '11.887');
    assert.equal(altitudeMeters({ ...p, raw: 'X>Y:!pos/A=12' }), undefined, 'the value is 6 characters wide');
    assert.equal(altitudeMeters({ ...p, altitudeFt: 100, raw: 'X>Y:!pos/A=000039' })?.toFixed(1), '30.5', 'the position wins');
});

test('cleanComment keeps real Mic-E text and cuts the type byte and telemetry', () => {
    assert.equal(cleanComment(mic('\'MOBILE ON 2M|3')), 'MOBILE ON 2M');
    assert.equal(cleanComment(mic('`Mobile|!!!!!!|')), 'Mobile');
    assert.equal(cleanComment(mic('MOBILE')), 'MOBILE', 'a comment without a type byte stays');
    assert.equal(cleanComment(mic('\'|3')), '');
    assert.equal(cleanComment(mic('`_%')), '');
    assert.equal(cleanComment(mic('`')), '');
    assert.equal(cleanComment(mic('`ab')), '', 'fewer than 3 letters or digits in a row');
    assert.equal(cleanComment(mic('`a b c')), '');
    assert.equal(cleanComment(mic('`abc')), 'abc');
});

test('cleanComment leaves comments of other packet types alone, apart from control characters and length', () => {
    const p: Packet = { ...mic('hi'), dataType: 'position' };
    assert.equal(cleanComment({ ...p, comment: '`_%' }), '`_%', 'only Mic-E packets get the Mic-E rules');
    assert.equal(cleanComment({ ...p, comment: ' Alpha\u0000\u0007 Bravo\n ' }), 'Alpha Bravo');
    assert.equal(cleanComment({ ...p, comment: 'x'.repeat(300) }).length, 200);
    assert.equal(cleanComment({ ...p, comment: 'A=000100 kept' }), 'A=000100 kept', 'the altitude is only removed when it was read from the raw packet');
    assert.equal(cleanComment({ ...p, comment: 'A=000100 gone', raw: 'X>Y:!p/A=000100' }), 'gone');
    assert.equal(cleanComment({ ...p, comment: 'A=000100 kept', raw: 'X>Y:!p/A=000100', altitudeFt: 100 }), 'A=000100 kept');
});

test('staleFor is the earlier of the maximum age and the live stale', () => {
    const maxAge = 120 * 60_000;
    // Heard 4 minutes ago: the live stale ends first
    assert.equal(staleFor(NOW - 4 * 60_000, NOW, maxAge), NOW + LIVE_STALE_MS);
    // Heard 118 minutes ago: expires when it reaches the maximum age, 2 minutes from now
    const heard = NOW - 118 * 60_000;
    assert.equal(staleFor(heard, NOW, maxAge), NOW + 2 * 60_000);
    assert.equal(staleFor(heard, NOW, maxAge), heard + maxAge);
    // A packet at exactly the maximum age is already stale
    assert.equal(staleFor(NOW - maxAge, NOW, maxAge), NOW);
});

test('mergePacket keeps the position when the newest packet has none', async () => {
    const position = await packet('ZL3SV-7');
    const telemetry = await packet('ZL2PO-8');
    assert.equal(mergePacket(undefined, position), position);
    assert.equal(mergePacket(position, telemetry), position);
    assert.equal(mergePacket(undefined, telemetry), undefined, 'a cold start without a position plots nothing');
    assert.equal(mergePacket(position, null), position);
    assert.equal(mergePacket(undefined, null), undefined);
    assert.equal(mergePacket(position, undefined), position);
});

test('mergePacket replaces a position with a newer or equal one, never with an older one', async () => {
    const held = await packet('ZL3SV-7');
    const newer = { ...held, receivedAt: held.receivedAt + 10_000, lat: -41.2 };
    const older = { ...held, receivedAt: held.receivedAt - 10_000, lat: -41.0 };
    const same = { ...held, lat: -41.15 };
    assert.equal(mergePacket(held, newer), newer);
    assert.equal(mergePacket(held, older), held);
    assert.equal(mergePacket(held, same), same);
});

test('parseRetryAfter reads seconds and dates and limits the delay', () => {
    assert.equal(parseRetryAfter('30', NOW), 30_000);
    assert.equal(parseRetryAfter(' 5 ', NOW), 5_000);
    assert.equal(parseRetryAfter('0', NOW), 1_000, 'at least 1 second');
    assert.equal(parseRetryAfter('86400', NOW), 900_000, 'at most 15 minutes');
    assert.equal(parseRetryAfter(new Date(NOW + 45_000).toUTCString(), NOW), 45_000);
    assert.equal(parseRetryAfter(new Date(NOW - 45_000).toUTCString(), NOW), 1_000, 'a date in the past');
    assert.equal(parseRetryAfter(null, NOW), 60_000);
    assert.equal(parseRetryAfter('', NOW), 60_000);
    assert.equal(parseRetryAfter('soon', NOW), 60_000);
    assert.equal(parseRetryAfter('-5', NOW), 60_000);
});

test('refreshIntervalMs keeps the requests per minute at or under 60', () => {
    assert.equal(refreshIntervalMs(60, 7), 60_000);
    assert.equal(refreshIntervalMs(60, 50), 60_000);
    assert.equal(refreshIntervalMs(60, 100), 100_000, 'N stations need N seconds');
    assert.equal(refreshIntervalMs(30, 7), 30_000);
    assert.equal(refreshIntervalMs(30, 45), 45_000);
    assert.equal(refreshIntervalMs(5, 7), 15_000, 'never faster than 15 seconds');
    assert.equal(refreshIntervalMs(60, 0), 60_000);
});

test('normalizeStation trims and upper-cases, and refuses what would change the URL', () => {
    assert.equal(normalizeStation('zl1bw-10'), 'ZL1BW-10');
    assert.equal(normalizeStation('  ZL3GA-9 \n'), 'ZL3GA-9');
    assert.equal(normalizeStation('TACTICAL1'), 'TACTICAL1');
    assert.equal(normalizeStation(''), undefined);
    assert.equal(normalizeStation('   '), undefined);
    assert.equal(normalizeStation('ZL1 BW'), undefined);
    assert.equal(normalizeStation('ZL1BW/10'), undefined);
    assert.equal(normalizeStation('ZL1BW?x=1'), undefined);
    assert.equal(normalizeStation('ZL1BW#10'), undefined);
    assert.equal(normalizeStation('ZL1BW%2F'), undefined);
    assert.equal(normalizeStation('ZL1BW\\10'), undefined);
});

test('parseScheduleSeconds reads rate expressions', () => {
    assert.equal(parseScheduleSeconds('rate(15 seconds)'), 15);
    assert.equal(parseScheduleSeconds('rate(1 second)'), 1);
    assert.equal(parseScheduleSeconds('rate(1 minute)'), 60);
    assert.equal(parseScheduleSeconds('rate(10 minutes)'), 600);
    assert.equal(parseScheduleSeconds(' rate( 2 hours ) '), 7200);
    assert.equal(parseScheduleSeconds('rate(1 day)'), 86400);
});

test('parseScheduleSeconds gives nothing for cron expressions and invalid input', () => {
    assert.equal(parseScheduleSeconds('cron(0/10 * * * ? *)'), undefined);
    assert.equal(parseScheduleSeconds('*/10 * * * *'), undefined);
    assert.equal(parseScheduleSeconds('rate(0 minutes)'), undefined);
    assert.equal(parseScheduleSeconds('rate(5 fortnights)'), undefined);
    assert.equal(parseScheduleSeconds(''), undefined);
    assert.equal(parseScheduleSeconds(null), undefined);
    assert.equal(parseScheduleSeconds(undefined), undefined);
});

test('needsFetch requests a station when there is no data', () => {
    assert.equal(needsFetch({ fetchedAt: undefined, lastAttempt: 0 }, 1_000_000, 60_000), true);
});

test('needsFetch reuses the cache until the refresh interval has passed', () => {
    const fetchedAt = 1_000_000;
    assert.equal(needsFetch({ fetchedAt, lastAttempt: fetchedAt }, fetchedAt + 15_000, 60_000), false);
    assert.equal(needsFetch({ fetchedAt, lastAttempt: fetchedAt }, fetchedAt + 59_999, 60_000), false);
    assert.equal(needsFetch({ fetchedAt, lastAttempt: fetchedAt }, fetchedAt + 60_000, 60_000), true);
});

test('needsFetch waits after a failed request', () => {
    const now = 5_000_000;
    assert.equal(needsFetch({ fetchedAt: undefined, lastAttempt: now - 10_000, failed: true }, now, 60_000), false);
    assert.equal(needsFetch({ fetchedAt: undefined, lastAttempt: now - FETCH_RETRY_MS, failed: true }, now, 60_000), true);
    // Stale data and a failed refresh: try again only after the retry delay
    assert.equal(needsFetch({ fetchedAt: now - 700_000, lastAttempt: now - 5_000, failed: true }, now, 60_000), false);
    assert.equal(needsFetch({ fetchedAt: now - 700_000, lastAttempt: now - FETCH_RETRY_MS, failed: true }, now, 60_000), true);
    // A failure after a recent success still waits, even when the refresh interval is shorter
    assert.equal(needsFetch({ fetchedAt: now - 30_000, lastAttempt: now - 15_000, failed: true }, now, 30_000), false);
});
test('needsFetch honors a refresh interval shorter than the retry delay after a success', () => {
    const fetchedAt = 1_000_000;
    const state = { fetchedAt, lastAttempt: fetchedAt, failed: false };
    assert.equal(needsFetch(state, fetchedAt + 29_999, 30_000), false);
    assert.equal(needsFetch(state, fetchedAt + 30_000, 30_000), true);
    assert.equal(needsFetch(state, fetchedAt + 15_000, 15_000), true);
});
test('formatRelativeAgo writes ages in words', () => {
    assert.equal(formatRelativeAgo(-5000), 'less than a minute ago');
    assert.equal(formatRelativeAgo(59_999), 'less than a minute ago');
    assert.equal(formatRelativeAgo(60_000), '1 minute ago');
    assert.equal(formatRelativeAgo(45 * 60_000), '45 minutes ago');
    assert.equal(formatRelativeAgo(3_600_000), '1 hour ago');
    assert.equal(formatRelativeAgo(5 * 3_600_000), '5 hours ago');
    assert.equal(formatRelativeAgo(2 * 86_400_000), '2 days ago');
});

test('iconFor accepts what the icon picker stores and the etl-inreach path', () => {
    const uid = 'a8e5d27f-6a5c-4c4b-9d6b-1f2c3d4e5f60';
    // Icon picker: <iconset uid>/<folder>/<name>
    assert.equal(iconFor(`${uid}/Operations/rescue`), `${uid}/Operations/rescue`);
    assert.equal(iconFor(`${uid}/Operations/rescue.png`), `${uid}/Operations/rescue.png`);
    assert.equal(iconFor(`${uid}:Operations/rescue.png`), `${uid}:Operations/rescue.png`);
    assert.equal(iconFor('COT_MAPPING_2525B/a-f/a-f-G'), 'COT_MAPPING_2525B/a-f/a-f-G');
    // etl-inreach: path inside the shared iconset
    assert.equal(iconFor('Lifelines/communications_infrastructure-gray-halo.png'), `${ICONSET_UUID}:Lifelines/communications_infrastructure-gray-halo.png`);
    // Unset, or emptied with the trash button of the picker
    assert.equal(iconFor(undefined), DEFAULT_ICON);
    assert.equal(DEFAULT_ICON, 'de450cbf-2ffc-47fb-bd2b-ba2db89b035e:Lifelines/communications_responder-communications');
    assert.equal(iconFor(''), DEFAULT_ICON);
    assert.equal(iconFor('  '), DEFAULT_ICON);
});

test('stationFeature builds the CoT feature of a station', async () => {
    const p = await packet('ZL3GA-9');
    const heard = { receivedAt: p.receivedAt + 60_000, dataType: 'telemetry' };
    const feature = stationFeature(
        { Station: 'ZL3GA-9', CallSign: ' Rescue 1 ', CoTType: 'a-f-G-U-C', IconsetPath: 'Lifelines/x.png' },
        p, heard, { cotType: 'a-f-G-I-U-T-r', maxAgeMs: 120 * 60_000 }, NOW
    );

    assert.equal(feature.id, 'APRS.ZL3GA-9');
    const props = feature.properties;
    assert.equal(props.type, 'a-f-G-U-C');
    assert.equal(props.callsign, 'Rescue 1');
    assert.equal(props.time, '2026-12-30T01:16:40.000Z');
    assert.equal(props.start, '2026-12-30T01:16:40.000Z');
    assert.equal(props.stale, '2026-12-30T01:35:00.000Z');
    assert.equal(props.marti_archive, false);
    assert.equal(props.icon, `${ICONSET_UUID}:Lifelines/x.png`);
    assert.equal(props.course, 209);
    assert.ok(Math.abs((props.speed ?? NaN) - 24.179) < 0.001);
    assert.deepEqual(props.links, [{ uid: 'APRS.ZL3GA-9', relation: 'r-u', mime: 'text/html', url: 'https://aprs.me/info/ZL3GA-9', remarks: 'aprs.me' }]);
    assert.deepEqual(props.remarks?.split('\n'), [
        'Callsign: ZL3GA-9',
        'Position received: 2026-12-30T01:16:40.000Z (13 minutes ago)',
        'Last heard: 12 minutes ago (telemetry)',
        'Speed: 87 km/h (47 kn)',
        'Course: 209°',
        'Altitude: 338 m (1109 ft)',
        'Comment: 35C Fortuner',
        'Symbol: Jeep (/j)',
        'Device: OpenTracker (Argent Data Systems)',
        'Packet type: position',
        `Raw: ${p.raw}`
    ]);
    assert.deepEqual(props.metadata, {
        from: 'ZL3GA-9',
        destination: 'APOTU0',
        latitude: -42.6,
        longitude: 172.77,
        comment: '35C Fortuner',
        symbol: 'j',
        symbol_table: '/',
        course: 209,
        speed: props.speed,
        altitude: altitudeMeters(p),
        timestamp: p.receivedAt,
        raw: p.raw
    });
    assert.deepEqual(feature.geometry, { type: 'Point', coordinates: [172.77, -42.6, altitudeMeters(p)] });
});

test('stationFeature defaults: callsign suffix, icon, CoT type, unknown altitude, no track', async () => {
    const p = { ...await packet('ZL1BFG-7'), altitudeFt: undefined, raw: undefined };
    const feature = stationFeature({ Station: 'ZL1BFG-7' }, p, undefined, { cotType: 'a-f-G-I-U-T-r', maxAgeMs: 120 * 60_000 }, NOW);
    assert.equal(feature.properties.callsign, 'ZL1BFG-7 (APRS)');
    assert.equal(feature.properties.type, 'a-f-G-I-U-T-r');
    assert.equal(feature.properties.icon, DEFAULT_ICON);
    assert.equal('course' in feature.properties, false);
    assert.equal('speed' in feature.properties, false);
    assert.deepEqual(feature.geometry.coordinates, [173.24, -41.33, UNKNOWN_ALTITUDE]);
    assert.equal(feature.properties.remarks?.includes('Altitude'), false);
    assert.equal(feature.properties.remarks?.includes('Last heard'), false);
});

test('stationFeature never dates a packet in the future and refuses a packet without position', async () => {
    const p = await packet('ZL3SV-7');
    const feature = stationFeature({ Station: 'ZL3SV-7' }, { ...p, receivedAt: NOW + 30_000 }, undefined, { cotType: 'x', maxAgeMs: 120 * 60_000 }, NOW);
    assert.equal(feature.properties.time, new Date(NOW).toISOString());
    assert.equal(feature.properties.stale, new Date(NOW + LIVE_STALE_MS).toISOString());
    assert.throws(() => stationFeature({ Station: 'ZL2PO-8' }, { ...p, lat: undefined }, undefined, { cotType: 'x', maxAgeMs: 1 }, NOW), /no position/);
});
