import test from 'node:test';
import assert from 'node:assert';

// task.ts calls Task.init() at module scope which requires an ETL environment,
// so these must be set before the dynamic import below
process.env.ETL_API = process.env.ETL_API || 'http://localhost:5001';
process.env.ETL_LAYER = process.env.ETL_LAYER || '1';
process.env.ETL_TOKEN = process.env.ETL_TOKEN || 'etl.test-token';

const { trackProperties } = await import('../task.js');

test('a station without course and speed has neither', () => {
    assert.deepEqual(trackProperties(undefined, undefined), {});
});

test('a course of 000 is unknown, 360 is due north', () => {
    assert.deepEqual(trackProperties(0, 0), { speed: 0 });
    assert.deepEqual(trackProperties(360, 10), { course: 360, speed: 5.14444 });
});
