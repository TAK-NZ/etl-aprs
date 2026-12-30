import test from 'node:test';
import assert from 'node:assert';
import { readFile } from 'node:fs/promises';
import { symbolName, SYMBOL_TABLES } from '../symbols.js';

// task.ts calls Task.init() at module scope which requires an ETL environment,
// so these must be set before the dynamic import below
process.env.ETL_API = process.env.ETL_API || 'http://localhost:5001';
process.env.ETL_LAYER = process.env.ETL_LAYER || '1';
process.env.ETL_TOKEN = process.env.ETL_TOKEN || 'etl.test-token';

const { parsePacket, remarks } = await import('../task.js');

const NOW = Date.parse('2026-12-30T01:30:00Z');

const CODES = Array.from({ length: 0x7E - 0x21 + 1 }, (_, i) => String.fromCharCode(0x21 + i));

async function symbolLine(call: string): Promise<string | undefined> {
    const body = JSON.parse(await readFile(new URL(`./fixtures/${call}.json`, import.meta.url), 'utf-8'));
    const packet = parsePacket(body);
    assert.ok(packet, `${call} fixture has no data`);
    return remarks(call, packet, undefined, NOW).split('\n').find((line: string) => line.startsWith('Symbol: '));
}

test('both symbol tables have an entry for every printable code 0x21 to 0x7E', () => {
    assert.equal(CODES.length, 94);
    for (const [table, names] of Object.entries(SYMBOL_TABLES)) {
        assert.deepEqual(Object.keys(names).sort(), [...CODES].sort(), `${table} table`);
        for (const code of CODES) {
            const name = names[code];
            assert.ok(name === null || (typeof name === 'string' && name.trim() === name && name.length > 0), `${table} ${code}`);
        }
    }
});

test('reserved and unassigned codes have no name and the others have one', () => {
    const unnamed = (table: Record<string, string | null>) => CODES.filter((code) => table[code] === null).join('');
    // Primary table: reserved (/") and to be defined (D J Q z { })
    assert.equal(unnamed(SYMBOL_TABLES.primary), '"DJQz{}');
    // Alternate table: reserved (") and unassigned (1 to 7, =, Z, \, ], q, })
    assert.equal(unnamed(SYMBOL_TABLES.alternate), '"1234567=Z\\]q}');
});

test('symbolName names the symbols of the primary table', () => {
    assert.equal(symbolName('/', '>'), 'Car');
    assert.equal(symbolName('/', 'j'), 'Jeep');
    assert.equal(symbolName('/', 'k'), 'Truck');
    assert.equal(symbolName('/', '['), 'Human');
    assert.equal(symbolName('/', 'R'), 'Recreational Vehicle');
    assert.equal(symbolName('/', '-'), 'House');
    assert.equal(symbolName('/', '~'), 'TNC Stream Switch');
});

test('symbolName reads the alternate table for a backslash', () => {
    assert.equal(symbolName('\\', '>'), 'Car');
    assert.equal(symbolName('\\', '!'), 'Emergency');
    assert.equal(symbolName('\\', 'z'), 'Shelter');
    assert.equal(symbolName('\\', '`'), 'Rain');
    // The same code is another symbol in the primary table
    assert.notEqual(symbolName('\\', 'j'), symbolName('/', 'j'));
});

test('symbolName reads the alternate table for an overlay character', () => {
    for (const overlay of ['A', 'Z', '0', '9']) {
        assert.equal(symbolName(overlay, '>'), 'Car', overlay);
        assert.equal(symbolName(overlay, '#'), 'Digipeater', overlay);
        assert.equal(symbolName(overlay, 'j'), 'Work Zone', overlay);
    }
    // Compressed format: a to j stand for the overlays 0 to 9
    assert.equal(symbolName('a', '>'), 'Car');
    assert.equal(symbolName('j', '>'), 'Car');
});

test('symbolName gives no name for an unknown table, a reserved code or missing data', () => {
    assert.equal(symbolName('/', '"'), undefined, 'reserved');
    assert.equal(symbolName('/', 'D'), undefined, 'to be defined');
    assert.equal(symbolName('\\', '1'), undefined, 'unassigned');
    assert.equal(symbolName('&', '>'), undefined, 'reserved auxiliary table');
    assert.equal(symbolName('k', '>'), undefined, 'not an overlay character');
    assert.equal(symbolName('/', ' '), undefined, 'outside 0x21 to 0x7E');
    assert.equal(symbolName('/', 'ab'), undefined);
    assert.equal(symbolName('/', ''), undefined);
    assert.equal(symbolName('', '>'), undefined);
    assert.equal(symbolName(undefined, '>'), undefined);
    assert.equal(symbolName('/', undefined), undefined);
    assert.equal(symbolName('/', 'toString'), undefined, 'not a property of the table object');
});

test('the remarks of the fixtures name the symbol', async () => {
    assert.equal(await symbolLine('ZL1BW-10'), 'Symbol: Human (/[)');
    assert.equal(await symbolLine('ZL3TOY-12'), 'Symbol: Jeep (/j)');
    assert.equal(await symbolLine('ZL3GA-9'), 'Symbol: Jeep (/j)');
    assert.equal(await symbolLine('ZL3SV-7'), 'Symbol: Car (/>)');
    assert.equal(await symbolLine('ZL1BFG-7'), 'Symbol: Human (/[)');
    assert.equal(await symbolLine('ZL2TGC-12'), 'Symbol: Truck (/k)');
    assert.equal(await symbolLine('ZL2PO-8'), undefined, 'a packet without position has no symbol');
});

test('the remarks show an overlay exactly as received, and fall back to the code', async () => {
    const body = JSON.parse(await readFile(new URL('./fixtures/ZL3SV-7.json', import.meta.url), 'utf-8'));
    const line = (table: string | undefined, code: string): string | undefined => {
        const symbol = table === undefined ? { code } : { code, table_id: table };
        const packet = parsePacket({ data: { ...body.data, symbol } });
        assert.ok(packet);
        return remarks('ZL3SV-7', packet, undefined, NOW).split('\n').find((l: string) => l.startsWith('Symbol: '));
    };
    assert.equal(line('A', '>'), 'Symbol: Car (A>)');
    assert.equal(line('\\', '>'), 'Symbol: Car (\\>)');
    assert.equal(line('/', 'D'), 'Symbol: /D', 'unassigned code: no name and no empty parentheses');
    assert.equal(line('/', '"'), 'Symbol: /"');
    assert.equal(line('&', '>'), 'Symbol: &>', 'unknown table');
    assert.equal(line(undefined, '>'), 'Symbol: >', 'no table id');
});
