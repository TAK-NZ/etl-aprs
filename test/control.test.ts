/* eslint-disable @typescript-eslint/no-explicit-any -- feature properties are inspected loosely */
import test, { beforeEach } from 'node:test';
import assert from 'node:assert';
import type { TestContext } from 'node:test';
import { readFile } from 'node:fs/promises';
import { Value } from '@sinclair/typebox/value';
import { SchemaType, DataFlowType } from '@tak-ps/etl';

// task.ts calls Task.init() at module scope which requires an ETL environment,
// so these must be set before the dynamic import below
process.env.ETL_API = process.env.ETL_API || 'http://localhost:5001';
process.env.ETL_LAYER = process.env.ETL_LAYER || '1';
process.env.ETL_TOKEN = process.env.ETL_TOKEN || 'etl.test-token';

const { default: Task, resetState, DEFAULT_ICON } = await import('../task.js');

const CALLS = ['ZL1BW-10', 'ZL3TOY-12', 'ZL3GA-9', 'ZL3SV-7', 'ZL1BFG-7', 'ZL2PO-8', 'ZL2TGC-12'];
const bodies = new Map<string, { data: Record<string, unknown> }>();
for (const call of CALLS) {
    bodies.set(call, JSON.parse(await readFile(new URL(`./fixtures/${call}.json`, import.meta.url), 'utf-8')));
}

/** 4 minutes after the newest packet of the fixtures */
const NOW = Date.parse('2026-12-30T01:30:00Z');
const UID = 'a8e5d27f-6a5c-4c4b-9d6b-1f2c3d4e5f60';

type Submitted = { type: string; schema?: string; features: Array<{ id?: string | number; properties: Record<string, any>; geometry: any }> };
type Reply = Response | Error;
interface Stub {
    task: InstanceType<typeof Task>;
    submitted: Submitted[];
    /** Callsigns and start times (ms) of the requests, in order */
    requests: Array<{ station: string; url: string; at: number }>;
    inFlight: { current: number; max: number };
    /** Answer for a station, replaces the fixture */
    replies: Map<string, (n: number) => Reply>;
    /** Environment of the layer. Edit between runs */
    environment: Record<string, any>;
    /** Time added to the clock by every request, as the response time of aprs.me */
    delayMs: { value: number };
}

const json = (body: unknown, init: ResponseInit = {}): Response => new Response(JSON.stringify(body), init);

beforeEach(() => resetState());

function at(t: TestContext, ms: number): void {
    t.mock.timers.setTime(ms);
}

/**
 * A task whose CloudTAK and aprs.me calls are replaced: layer environment in, requests and submitted features out
 */
async function stubbedTask(t: TestContext, stations: Array<Record<string, string>>, environment: Record<string, any> = {}): Promise<Stub> {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    t.mock.method(console, 'log', () => undefined);
    t.mock.method(console, 'error', () => undefined);

    const task = await Task.init();
    const stub: Stub = {
        task,
        submitted: [],
        requests: [],
        inFlight: { current: 0, max: 0 },
        replies: new Map(),
        environment: {
            APRS_STATIONS: stations,
            API_URL: 'https://aprs.me/api/v1',
            REFRESH_INTERVAL: 60,
            MAX_AGE_MINUTES: 120,
            REQUEST_CONCURRENCY: 4,
            COT_TYPE: 'a-f-G-I-U-T-r',
            DEBUG: false,
            ...environment
        },
        delayMs: { value: 0 }
    };

    t.mock.method(task, 'env', async () => stub.environment);
    t.mock.method(task, 'submit', async (fc: Submitted) => {
        stub.submitted.push(fc);
        return true;
    });
    t.mock.method(task, 'request', async (url: string) => {
        const station = decodeURIComponent(url.split('/').pop() ?? '');
        const n = stub.requests.filter((r) => r.station === station).length;
        stub.requests.push({ station, url, at: Date.now() });
        stub.inFlight.current++;
        stub.inFlight.max = Math.max(stub.inFlight.max, stub.inFlight.current);
        if (stub.delayMs.value) t.mock.timers.setTime(Date.now() + stub.delayMs.value);
        // Let the other workers start before this one answers
        await new Promise((resolve) => setImmediate(resolve));
        stub.inFlight.current--;

        const reply = stub.replies.get(station)?.(n);
        if (reply instanceof Error) throw reply;
        if (reply) return reply;
        const body = bodies.get(station);
        return body ? json(body) : json({ data: null, message: `No packets found for callsign ${station}` });
    });

    return stub;
}

const all = CALLS.map((Station) => ({ Station }));
const ids = (s: Submitted) => s.features.map((f) => f.id);
const feature = (s: Submitted, id: string) => {
    const found = s.features.find((f) => f.id === id);
    assert.ok(found, `${id} was submitted`);
    return found;
};
const stationsOf = (stub: Stub) => stub.requests.map((r) => r.station);

test('cold start requests every station once and submits the ones with a position', async (t) => {
    const stub = await stubbedTask(t, [
        { Station: 'ZL1BW-10' },
        { Station: 'ZL3TOY-12', CallSign: 'Hilux', IconsetPath: `${UID}/Operations/rescue`, CoTType: 'a-f-G-E-V-C' },
        { Station: 'ZL3GA-9', CallSign: 'Rescue 1', IconsetPath: 'Lifelines/x.png' },
        ...CALLS.slice(3).map((Station) => ({ Station }))
    ]);
    await stub.task.control();

    assert.equal(stub.requests.length, 7);
    assert.deepEqual(stationsOf(stub).sort(), [...CALLS].sort());
    assert.equal(stub.requests[0].url, 'https://aprs.me/api/v1/callsign/ZL1BW-10');
    assert.equal(stub.submitted.length, 1);
    const fc = stub.submitted[0];
    assert.equal(fc.type, 'FeatureCollection');
    assert.equal(fc.schema, undefined, 'the legacy /cot path, as before');
    assert.deepEqual(ids(fc), ['ZL1BW-10', 'ZL3TOY-12', 'ZL3GA-9', 'ZL3SV-7', 'ZL1BFG-7', 'ZL2TGC-12'].map((c) => `APRS.${c}`), 'ZL2PO-8 has no position');

    for (const f of fc.features) {
        const call = String(f.id).slice(5);
        const received = String(bodies.get(call)!.data.received_at);
        assert.equal(f.properties.time, new Date(received).toISOString(), `${call} time is the packet time`);
        assert.equal(f.properties.start, new Date(received).toISOString());
        assert.equal(f.properties.stale, new Date(NOW + 5 * 60_000).toISOString(), `${call} stale is 5 minutes from now`);
        assert.equal(f.properties.marti_archive, false);
    }

    assert.equal(feature(fc, 'APRS.ZL3TOY-12').properties.callsign, 'Hilux');
    assert.equal(feature(fc, 'APRS.ZL3TOY-12').properties.icon, `${UID}/Operations/rescue`, 'picker value as stored');
    assert.equal(feature(fc, 'APRS.ZL3TOY-12').properties.type, 'a-f-G-E-V-C');
    assert.equal(feature(fc, 'APRS.ZL3GA-9').properties.callsign, 'Rescue 1');
    assert.equal(feature(fc, 'APRS.ZL3GA-9').properties.icon, 'de450cbf-2ffc-47fb-bd2b-ba2db89b035e:Lifelines/x.png');
    assert.equal(feature(fc, 'APRS.ZL3GA-9').properties.type, 'a-f-G-I-U-T-r');
    for (const call of ['ZL1BW-10', 'ZL3SV-7', 'ZL1BFG-7', 'ZL2TGC-12']) {
        assert.equal(feature(fc, `APRS.${call}`).properties.callsign, `${call} (APRS)`);
        assert.equal(feature(fc, `APRS.${call}`).properties.icon, DEFAULT_ICON);
    }

    assert.ok(Math.abs(feature(fc, 'APRS.ZL3GA-9').geometry.coordinates[2] - 338.02) < 0.01);
    assert.deepEqual(feature(fc, 'APRS.ZL1BW-10').geometry.coordinates.slice(0, 2), [172.66, -43.54]);
});

test('runs between refreshes make no request and submit again with a later stale', async (t) => {
    const stub = await stubbedTask(t, all);
    await stub.task.control();
    const first = feature(stub.submitted[0], 'APRS.ZL3SV-7');

    at(t, NOW + 15_000);
    await stub.task.control();

    assert.equal(stub.requests.length, 7, 'no new request');
    assert.equal(stub.submitted.length, 2);
    const second = feature(stub.submitted[1], 'APRS.ZL3SV-7');
    assert.equal(stub.submitted[1].features.length, 6);
    assert.equal(second.properties.time, first.properties.time, 'time stays the packet time');
    assert.equal(second.properties.stale, new Date(NOW + 15_000 + 5 * 60_000).toISOString());
    assert.match(first.properties.remarks, /Position received: 2026-12-30T01:14:04.000Z \(15 minutes ago\)/);
    assert.match(second.properties.remarks, /Position received: 2026-12-30T01:14:04.000Z \(16 minutes ago\)/);
});

test('every station is requested again after the refresh interval, within the concurrency', async (t) => {
    const stub = await stubbedTask(t, all);
    await stub.task.control();
    assert.equal(stub.inFlight.max, 4, 'the first round already uses the 4 requests at a time');
    stub.inFlight.max = 0;

    at(t, NOW + 62_000);
    await stub.task.control();

    assert.equal(stub.requests.length, 14);
    assert.deepEqual(stationsOf(stub).slice(7).sort(), [...CALLS].sort());
    assert.equal(stub.inFlight.max, 4, 'never more than REQUEST_CONCURRENCY');

    stub.environment.REQUEST_CONCURRENCY = 2;
    stub.inFlight.max = 0;
    at(t, NOW + 130_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 21);
    assert.equal(stub.inFlight.max, 2);
});

test('a REFRESH_INTERVAL below 60 seconds requests the stations again at that interval', async (t) => {
    const stub = await stubbedTask(t, all, { REFRESH_INTERVAL: 30 });
    await stub.task.control();
    assert.equal(stub.requests.length, 7);
    at(t, NOW + 15_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 7, 'not due after 15 s');
    at(t, NOW + 30_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 14, 'due again after 30 s, not 60 s');
    at(t, NOW + 60_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 21);
});
test('a failing station keeps its cached marker and is retried after a minute', async (t) => {
    const stub = await stubbedTask(t, all);
    await stub.task.control();

    // The newer packet of ZL1BW-10 shows that the others are refreshed
    const newer = structuredClone(bodies.get('ZL1BW-10')!);
    newer.data.received_at = '2026-12-30T01:31:00Z';
    stub.replies.set('ZL1BW-10', () => json(newer));
    stub.replies.set('ZL3SV-7', () => new Response('boom', { status: 500 }));

    at(t, NOW + 62_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 14);
    const fc = stub.submitted[1];
    assert.equal(fc.features.length, 6, 'the cached station is still shown');
    assert.equal(feature(fc, 'APRS.ZL1BW-10').properties.time, '2026-12-30T01:31:00.000Z');
    assert.equal(feature(fc, 'APRS.ZL3SV-7').properties.time, '2026-12-30T01:14:04.000Z');

    at(t, NOW + 77_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 14, 'not before the retry delay');
    assert.equal(stub.submitted[2].features.length, 6);

    stub.replies.delete('ZL3SV-7');
    at(t, NOW + 125_000);
    await stub.task.control();
    assert.ok(stationsOf(stub).slice(14).includes('ZL3SV-7'), 'requested again after the retry delay');
});

test('a network error is handled like a server error', async (t) => {
    const stub = await stubbedTask(t, all);
    stub.replies.set('ZL3SV-7', () => new Error('socket hang up'));
    stub.replies.set('ZL1BW-10', () => json({ not: 'a packet' }));
    stub.replies.set('ZL3GA-9', () => new Response('<html>', { status: 200 }));
    await stub.task.control();
    assert.deepEqual(ids(stub.submitted[0]), ['ZL3TOY-12', 'ZL1BFG-7', 'ZL2TGC-12'].map((c) => `APRS.${c}`));
});

test('fails the run when every request fails on a cold start', async (t) => {
    const stub = await stubbedTask(t, all);
    for (const call of CALLS) stub.replies.set(call, () => new Response('unavailable', { status: 503 }));

    await assert.rejects(stub.task.control(), /No stations to show and 7 of 7 could not be requested/);
    assert.equal(stub.requests.length, 7);
    assert.equal(stub.submitted.length, 0, 'nothing is submitted');

    // The next run is within the retry delay and fails again until requests work
    at(t, NOW + 15_000);
    await assert.rejects(stub.task.control(), /could not be requested/);
    assert.equal(stub.requests.length, 7);

    for (const call of CALLS) stub.replies.delete(call);
    at(t, NOW + 62_000);
    await stub.task.control();
    assert.equal(stub.submitted.length, 1);
    assert.equal(stub.submitted[0].features.length, 6);
});

test('a 429 stops the requests until retry-after has passed, and keeps submitting the cached stations', async (t) => {
    const stub = await stubbedTask(t, all, { REQUEST_CONCURRENCY: 1 });
    await stub.task.control();
    assert.equal(stub.requests.length, 7);

    let limited = true;
    for (const call of CALLS) {
        stub.replies.set(call, () => limited ? new Response('', { status: 429, headers: { 'retry-after': '30' } }) : json(bodies.get(call)));
    }

    at(t, NOW + 62_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 8, 'one request, then none');
    assert.equal(stub.submitted[1].features.length, 6, 'cached stations are submitted');

    at(t, NOW + 77_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 8, 'blocked in the next run too');
    assert.equal(stub.submitted[2].features.length, 6);

    limited = false;
    at(t, NOW + 93_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 15, 'all stations are due and requested once the block has ended');
    assert.equal(stub.submitted[3].features.length, 6);
});

test('a 429 on a cold start with nothing cached fails the run', async (t) => {
    const stub = await stubbedTask(t, all);
    for (const call of CALLS) stub.replies.set(call, () => new Response('', { status: 429, headers: { 'retry-after': '30' } }));
    await assert.rejects(stub.task.control(), /rate limit/);
    assert.equal(stub.submitted.length, 0);
    const requests = stub.requests.length;
    assert.ok(requests <= 4, 'only the requests that were already running');

    at(t, NOW + 15_000);
    await assert.rejects(stub.task.control(), /rate limit/);
    assert.equal(stub.requests.length, requests, 'no request while blocked');
});

test('a station keeps its position when the newest packet is telemetry', async (t) => {
    const stub = await stubbedTask(t, [{ Station: 'ZL2PO-8' }]);
    const position = structuredClone(bodies.get('ZL3SV-7')!);
    position.data.callsign = 'ZL2PO-8';
    stub.replies.set('ZL2PO-8', (n) => n === 0 ? json(position) : json(bodies.get('ZL2PO-8')));

    await stub.task.control();
    assert.equal(stub.submitted[0].features.length, 1);
    assert.doesNotMatch(stub.submitted[0].features[0].properties.remarks, /Last heard/);

    at(t, NOW + 62_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 2);
    assert.equal(stub.submitted[1].features.length, 1, 'the position is still plotted');
    const f = stub.submitted[1].features[0];
    assert.equal(f.properties.time, '2026-12-30T01:14:04.000Z');
    assert.match(f.properties.remarks, /Position received: 2026-12-30T01:14:04.000Z/);
    assert.match(f.properties.remarks, /Last heard: 16 minutes ago \(telemetry\)/);
    assert.deepEqual(f.geometry.coordinates.slice(0, 2), [172.97, -41.1]);
});

test('a station that is only known by telemetry is not plotted', async (t) => {
    const stub = await stubbedTask(t, [{ Station: 'ZL2PO-8' }, { Station: 'ZL3SV-7' }]);
    await stub.task.control();
    assert.deepEqual(ids(stub.submitted[0]), ['APRS.ZL3SV-7']);
});

test('a station is not shown after the maximum age, and its stale is the end of that age', async (t) => {
    const stub = await stubbedTask(t, all);
    at(t, Date.parse('2026-12-30T02:50:00Z'));
    await stub.task.control();
    assert.deepEqual(ids(stub.submitted[0]).map(String).sort(), ['ZL3GA-9', 'ZL3SV-7', 'ZL1BFG-7', 'ZL2TGC-12'].map((c) => `APRS.${c}`).sort(),
        'ZL1BW-10 (125 minutes) and ZL3TOY-12 (126 minutes) are gone');

    at(t, Date.parse('2026-12-30T03:00:00Z'));
    await stub.task.control();
    const fc = stub.submitted[1];
    assert.equal(feature(fc, 'APRS.ZL2TGC-12').properties.stale, '2026-12-30T03:02:41.000Z', 'packet time plus 120 minutes, not now plus 5');
    assert.equal(feature(fc, 'APRS.ZL3GA-9').properties.stale, '2026-12-30T03:05:00.000Z');

    at(t, Date.parse('2026-12-30T03:02:41Z'));
    await stub.task.control();
    assert.ok(!ids(stub.submitted[2]).includes('APRS.ZL2TGC-12'), 'at exactly 120 minutes the station is dropped, so no feature is already stale');
});

test('MAX_AGE_MINUTES changes the age limit', async (t) => {
    const stub = await stubbedTask(t, all, { MAX_AGE_MINUTES: 30 });
    await stub.task.control();
    // At 01:30 the packets heard after 01:00 are at most 30 minutes old
    assert.deepEqual(ids(stub.submitted[0]).map(String).sort(), ['ZL3GA-9', 'ZL3SV-7', 'ZL1BFG-7', 'ZL2TGC-12'].map((c) => `APRS.${c}`).sort());
    assert.equal(feature(stub.submitted[0], 'APRS.ZL2TGC-12').properties.stale, '2026-12-30T01:32:41.000Z');
});

test('editing the station list takes effect on the next run', async (t) => {
    const stub = await stubbedTask(t, [{ Station: 'ZL3SV-7' }, { Station: 'ZL1BFG-7' }]);
    await stub.task.control();
    assert.deepEqual(ids(stub.submitted[0]), ['APRS.ZL3SV-7', 'APRS.ZL1BFG-7']);

    stub.environment.APRS_STATIONS = [{ Station: 'zl1bfg-7 ' }, { Station: 'ZL2TGC-12', CallSign: 'Fire 12' }, { Station: 'ZL1BFG-7', CallSign: 'duplicate' }, { Station: ' ' }];
    at(t, NOW + 15_000);
    await stub.task.control();

    assert.deepEqual(stationsOf(stub), ['ZL3SV-7', 'ZL1BFG-7', 'ZL2TGC-12'], 'only the added station is requested');
    assert.deepEqual(ids(stub.submitted[1]), ['APRS.ZL1BFG-7', 'APRS.ZL2TGC-12'], 'the removed station is gone');
    assert.equal(feature(stub.submitted[1], 'APRS.ZL1BFG-7').properties.callsign, 'ZL1BFG-7 (APRS)', 'the first of duplicates wins');
    assert.equal(feature(stub.submitted[1], 'APRS.ZL2TGC-12').properties.callsign, 'Fire 12');
});

test('a changed API_URL clears the cache', async (t) => {
    const stub = await stubbedTask(t, [{ Station: 'ZL3SV-7' }, { Station: 'ZL1BFG-7' }]);
    await stub.task.control();
    assert.equal(stub.requests.length, 2);

    stub.environment.API_URL = 'https://proxy.example.com/api/v1///';
    at(t, NOW + 15_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 4, 'requested again at once');
    assert.equal(stub.requests[2].url, 'https://proxy.example.com/api/v1/callsign/ZL3SV-7', 'trailing slashes are removed');

    // A proxy that is down gives nothing to show, the cache of the old URL is not used
    stub.environment.API_URL = 'https://down.example.com/api/v1';
    for (const call of CALLS) stub.replies.set(call, () => new Response('', { status: 502 }));
    at(t, NOW + 30_000);
    await assert.rejects(stub.task.control(), /could not be requested/);
    assert.equal(stub.submitted.length, 2);
});

test('a layer without APRS_STATIONS makes no request and does not fail', async (t) => {
    const stub = await stubbedTask(t, []);
    // What env() gives for a layer of version 1.x: old keys are cleaned, the default fills the list
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Incoming);
    const legacy = { APRS_HOST: 'rotate.aprs.net', APRS_PORT: 14580, CALLSIGN: 'NOCALL', PASSCODE: '-1', FILTER: 'r/-41.29/174.78/50', IGNORE_SOURCES: [], RESEND_INTERVAL: 20 };
    stub.environment = Value.Default(schema, Value.Clean(schema, structuredClone(legacy))) as Record<string, any>;
    assert.deepEqual(stub.environment.APRS_STATIONS, []);

    await stub.task.control();
    assert.equal(stub.requests.length, 0);
    assert.equal(stub.submitted.length, 0);
});

test('stations that are all unknown submit nothing and do not fail', async (t) => {
    const stub = await stubbedTask(t, all);
    for (const call of CALLS) stub.replies.set(call, () => json({ data: null, message: 'No packets found for callsign X' }));
    await stub.task.control();
    assert.equal(stub.requests.length, 7);
    assert.equal(stub.submitted.length, 0);

    at(t, NOW + 15_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 7, 'an answer of null is a result, not asked again before the refresh interval');
    assert.equal(stub.submitted.length, 0);
});

test('a callsign that the API rejects is skipped and not requested again', async (t) => {
    const stub = await stubbedTask(t, [...all, { Station: 'NOT A CALL' }, { Station: 'ZL?' }, { Station: 'BAD!!' }]);
    stub.replies.set('BAD!!', () => json({ error: { message: 'Invalid callsign format', code: 'generic_error' } }, { status: 400 }));
    await stub.task.control();

    assert.equal(stub.requests.length, 8, 'the 7 stations and BAD!!, the entries that cannot be a callsign are not requested');
    assert.equal(stub.submitted[0].features.length, 6);

    at(t, NOW + 62_000);
    await stub.task.control();
    assert.equal(stub.requests.length, 15, 'BAD!! is not requested again');
    assert.equal(stub.submitted[1].features.length, 6);
});

test('the fetch budget leaves the rest of the stations for the next run', async (t) => {
    const stations = Array.from({ length: 20 }, (_, i) => `ZL9AA-${i + 1}`);
    const stub = await stubbedTask(t, stations.map((Station) => ({ Station })));
    for (const station of stations) {
        const body = structuredClone(bodies.get('ZL3SV-7')!);
        body.data.callsign = station;
        stub.replies.set(station, () => json(body));
    }
    stub.delayMs.value = 3000;

    await stub.task.control();
    const first = stub.requests.map((r) => r.station);
    assert.ok(first.length > 0 && first.length < 20, `${first.length} requests in the first run`);
    for (const request of stub.requests) assert.ok(request.at - NOW < 8000, 'no request starts after 8 seconds');
    assert.equal(stub.submitted[0].features.length, first.length, 'only requested stations have a position');

    at(t, Date.now() + 15_000);
    await stub.task.control();
    const second = stub.requests.map((r) => r.station).slice(first.length);
    assert.ok(second.length > 0);
    assert.deepEqual(second, stations.slice(first.length, first.length + second.length), 'the next run continues with the stations that were not reached');
    assert.equal(stub.submitted[1].features.length, first.length + second.length);
});
