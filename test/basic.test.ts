import test from 'node:test';
import assert from 'node:assert';
import { Value } from '@sinclair/typebox/value';
import { SchemaType, DataFlowType, StaticCapabilities } from '@tak-ps/etl';

// task.ts calls Task.init() at module scope which requires an ETL environment,
// so these must be set before the dynamic import below
process.env.ETL_API = process.env.ETL_API || 'http://localhost:5001';
process.env.ETL_LAYER = process.env.ETL_LAYER || '1';
process.env.ETL_TOKEN = process.env.ETL_TOKEN || 'etl.test-token';

const { default: Task, parseScheduleSeconds, LIVE_STALE_MS } = await import('../task.js');

test('Task static config', () => {
    assert.equal(Task.name, 'etl-aprs');
    assert.deepEqual(Task.flow, [DataFlowType.Incoming]);
});

test('Incoming Input schema', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Incoming);

    assert.equal(schema.type, 'object');
    assert.deepEqual(Object.keys(schema.properties), [
        'APRS_STATIONS',
        'API_URL',
        'REFRESH_INTERVAL',
        'MAX_AGE_MINUTES',
        'REQUEST_CONCURRENCY',
        'COT_TYPE',
        'DEBUG'
    ]);

    assert.equal(schema.properties.API_URL.type, 'string');
    assert.equal(schema.properties.API_URL.default, 'https://aprs.me/api/v1');
    assert.equal(schema.properties.REFRESH_INTERVAL.type, 'number');
    assert.equal(schema.properties.REFRESH_INTERVAL.default, 60);
    assert.equal(schema.properties.REFRESH_INTERVAL.minimum, 15);
    assert.equal(schema.properties.MAX_AGE_MINUTES.type, 'number');
    assert.equal(schema.properties.MAX_AGE_MINUTES.default, 120);
    assert.equal(schema.properties.MAX_AGE_MINUTES.minimum, 5);
    assert.equal(schema.properties.MAX_AGE_MINUTES.maximum, 1440);
    assert.equal(schema.properties.REQUEST_CONCURRENCY.type, 'integer');
    assert.equal(schema.properties.REQUEST_CONCURRENCY.default, 4);
    assert.equal(schema.properties.REQUEST_CONCURRENCY.minimum, 1);
    assert.equal(schema.properties.REQUEST_CONCURRENCY.maximum, 10);
    assert.equal(schema.properties.COT_TYPE.default, '13031000001107000000');
    assert.equal(schema.properties.DEBUG.type, 'boolean');
    assert.equal(schema.properties.DEBUG.default, false);
});

test('APRS_STATIONS is a table of stations with optional overrides', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Incoming);
    const stations = schema.properties.APRS_STATIONS;

    assert.equal(stations.type, 'array');
    assert.deepEqual(stations.default, []);
    assert.equal(stations.items.type, 'object');
    assert.equal(stations.items.display, 'table');
    assert.deepEqual(Object.keys(stations.items.properties), ['Station', 'CallSign', 'CoTType', 'IconsetPath']);
    assert.deepEqual(stations.items.required, ['Station'], 'CallSign, CoTType and IconsetPath are optional');
    for (const key of ['Station', 'CallSign', 'CoTType', 'IconsetPath']) {
        assert.equal(stations.items.properties[key].type, 'string');
        assert.ok(stations.items.properties[key].description, `${key} has a description`);
    }
    // CloudTAK shows the icon picker for a property with this hint, and a plain text box without it
    assert.equal(stations.items.properties.IconsetPath['@widget'], 'icon');
    assert.equal(stations.items.properties.Station['@widget'], undefined);
});

test('the settings of the APRS-IS version are gone', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Incoming);
    for (const key of ['APRS_HOST', 'APRS_PORT', 'CALLSIGN', 'PASSCODE', 'FILTER', 'IGNORE_SOURCES', 'RESEND_INTERVAL']) {
        assert.equal(schema.properties[key], undefined, `${key} was removed`);
    }
});

test('a layer of version 1.x still validates and has no stations', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Incoming);
    const legacy = {
        APRS_HOST: 'rotate.aprs.net',
        APRS_PORT: 14580,
        CALLSIGN: 'NOCALL',
        PASSCODE: '-1',
        FILTER: 'r/-41.29/174.78/50',
        COT_TYPE: 'a-f-G-U-C',
        IGNORE_SOURCES: ['APHPIB'],
        RESEND_INTERVAL: 20,
        DEBUG: false
    };

    const env = Value.Default(schema, Value.Clean(schema, structuredClone(legacy))) as Record<string, unknown>;
    assert.ok(Value.Check(schema, env), 'the cleaned layer settings pass validation');
    assert.deepEqual(env, {
        APRS_STATIONS: [],
        API_URL: 'https://aprs.me/api/v1',
        REFRESH_INTERVAL: 60,
        MAX_AGE_MINUTES: 120,
        REQUEST_CONCURRENCY: 4,
        COT_TYPE: 'a-f-G-U-C',
        DEBUG: false
    });
});

test('Incoming Output schema', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Output, DataFlowType.Incoming);

    assert.equal(schema.type, 'object');
    for (const key of [
        'from',
        'destination',
        'latitude',
        'longitude',
        'comment',
        'symbol',
        'symbol_table',
        'course',
        'speed',
        'altitude',
        'timestamp',
        'raw'
    ]) {
        assert.ok(schema.properties[key], `Output schema missing property: ${key}`);
    }
    assert.deepEqual(schema.required, ['from', 'latitude', 'longitude']);
});

test('Outgoing flow is not provided', async () => {
    const task = await Task.init();
    const schema = await task.schema(SchemaType.Input, DataFlowType.Outgoing);

    assert.deepEqual(schema.properties, {});
});

test('capabilities.json is a valid manifest', async () => {
    const doc = await StaticCapabilities.read('./capabilities.json');
    assert.ok(doc);

    // Every run submits the cached stations, the schedule is the only thing that keeps the markers alive
    const schedule = doc.invocations.incoming?.schedule?.default?.schedule;
    assert.equal(parseScheduleSeconds(schedule), 15, 'default schedule is rate(15 seconds)');
    assert.ok(parseScheduleSeconds(schedule)! * 1000 < LIVE_STALE_MS, 'the schedule is shorter than the 5 minute stale');

    // A run requests for up to about 13 seconds. The timeout is longer than that, and short enough to end a hung run
    assert.ok(doc.compute.timeout >= 20 && doc.compute.timeout < 60, `compute.timeout ${doc.compute.timeout} is between 20 and 60 seconds`);
    assert.equal(doc.compute.memory, 512);
    assert.equal(doc.name, 'APRS Stations');
    assert.ok(doc.permissions.some((p) => p.resource === 'feature:submit' && p.required));
});
