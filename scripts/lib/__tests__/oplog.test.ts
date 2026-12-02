import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import { BSON, Long, ObjectId, Timestamp, UUID } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { replayableOplog } from '../oplog.ts';

/** One entry in the shape the server writes, with the fields a replay has to carry over untouched. */
function entry(fields: { op: string; ns: string; o: Record<string, unknown> } & Record<string, unknown>): Buffer {
    return Buffer.from(
        BSON.serialize({
            ts: new Timestamp({ t: 1_790_000_000, i: 1 }),
            t: Long.fromNumber(3),
            v: Long.fromNumber(2),
            ui: new UUID(),
            wall: new Date('2026-11-30T15:00:00Z'),
            ...fields,
        }),
    );
}

const insert = (ns: string): Buffer => entry({ op: 'i', ns, o: { _id: new ObjectId(), name: 'AAPL' } });

/** A transaction as MongoDB 9.0 logs it: one entry against admin, its writes inside, the session beside them. */
function transaction(writes: Record<string, unknown>[], o: Record<string, unknown> = {}): Buffer {
    return entry({
        lsid: { id: new UUID() },
        txnNumber: Long.fromNumber(3),
        op: 'c',
        ns: 'admin.$cmd',
        o: { applyOps: writes, ...o },
        prevOpTime: { ts: new Timestamp({ t: 0, i: 0 }), t: Long.fromNumber(-1) },
    });
}

let dumpDir = '';

function writeOplog(entries: Buffer[], { gzip = false } = {}): void {
    const bytes = Buffer.concat(entries);
    // `mongodump --gzip` keeps the name and compresses the content
    fs.writeFileSync(path.join(dumpDir, 'oplog.bson'), gzip ? gzipSync(bytes) : bytes);
}

/** The kept entries read back, with 64-bit integers left as Longs so a changed type would show. */
function readBack(bytes: Buffer): Record<string, unknown>[] {
    const entries: Record<string, unknown>[] = [];
    for (let at = 0; at < bytes.length; at += bytes.readInt32LE(at)) {
        entries.push(BSON.deserialize(bytes.subarray(at, at + bytes.readInt32LE(at)), { promoteLongs: false }));
    }
    return entries;
}

beforeEach(() => {
    dumpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ereuna-oplog-test-'));
});

afterEach(() => {
    fs.rmSync(dumpDir, { recursive: true, force: true });
});

describe('replayableOplog', () => {
    it('keeps a write on the backed-up database, renamed to the target, every other field as written', () => {
        const original = insert('EreunaDB.Users');
        writeOplog([original]);

        const oplog = replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill');

        expect(oplog.writes).toBe(1);
        const [kept] = readBack(oplog.bytes);
        const { ui: _ui, ...rest } = BSON.deserialize(original, { promoteLongs: false });
        expect(kept).toEqual({ ...rest, ns: 'EreunaDrill.Users' });
        expect(kept?.['t']).toBeInstanceOf(Long);
    });

    it('drops the source collection id, so a replay reaches the target by name', () => {
        writeOplog([insert('EreunaDB.Users')]);
        const [kept] = readBack(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').bytes);
        expect(kept).not.toHaveProperty('ui');
    });

    it('leaves out the candles, which MongoDB 9.0 logs under the collection with a time series flag', () => {
        writeOplog([
            entry({ op: 'u', ns: 'EreunaDB.OHCLVData1m', isTimeseries: true, o: { $v: 2, diff: {} }, o2: { _id: new ObjectId() } }),
            entry({ op: 'i', ns: 'EreunaDB.OHCLVData1m', isTimeseries: true, o: { _id: new ObjectId(), control: {} } }),
        ]);
        expect(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').writes).toBe(0);
    });

    it('leaves out a bucket logged under system.buckets, as earlier versions do', () => {
        writeOplog([insert('EreunaDB.system.buckets.OHCLVData1m')]);
        expect(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').writes).toBe(0);
    });

    it('leaves out the other databases on the server and the no-ops', () => {
        writeOplog([
            insert('EreunaSim.Users'),
            insert('EreunaDBX.Users'),
            entry({ op: 'n', ns: '', o: { msg: 'periodic noop' } }),
            insert('EreunaDB.Watchlists'),
        ]);

        const oplog = replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill');

        expect(readBack(oplog.bytes).map((kept) => kept['ns'])).toEqual(['EreunaDrill.Watchlists']);
    });

    it('keeps a command that names its collection relative to the database', () => {
        writeOplog([entry({ op: 'c', ns: 'EreunaDB.$cmd', o: { create: 'Watchlists' } })]);
        const [kept] = readBack(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').bytes);
        expect(kept).toMatchObject({ ns: 'EreunaDrill.$cmd', o: { create: 'Watchlists' } });
    });

    it('drops the storage files a command names, so the server replayed onto creates its own', () => {
        writeOplog([
            entry({
                op: 'c',
                ns: 'EreunaDB.$cmd',
                o: { create: 'Trades' },
                o2: { catalogId: Long.fromNumber(7199), ident: '61ce9741-98cc-4f68-81dc-ae7a7801e43d' },
            }),
            entry({
                op: 'c',
                ns: 'EreunaDB.$cmd',
                o: { createIndexes: 'Trades', name: 'userId_1' },
                o2: { indexIdent: '3ab6355f-edc7-4ceb-98c7-e75b93eb0869' },
            }),
        ]);

        const kept = readBack(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').bytes);

        expect(kept).toHaveLength(2);
        for (const command of kept) expect(command).not.toHaveProperty('o2');
    });

    it('keeps the document an update names in o2', () => {
        writeOplog([entry({ op: 'u', ns: 'EreunaDB.Portfolios', o: { $v: 2, diff: {} }, o2: { _id: 7 } })]);
        const [kept] = readBack(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').bytes);
        expect(kept?.['o2']).toEqual({ _id: 7 });
    });

    it('refuses a dropDatabase, which replayed under the target name would drop the restore', () => {
        writeOplog([entry({ op: 'c', ns: 'EreunaDB.$cmd', o: { dropDatabase: 1 } })]);
        expect(() => replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill')).toThrow(
            "the dump ran across a dropDatabase on 'EreunaDB', which cannot be replayed",
        );
    });

    it('refuses a rename, which is logged against admin with the database inside it', () => {
        writeOplog([
            entry({ op: 'c', ns: 'admin.$cmd', o: { renameCollection: 'EreunaDB.Stats', to: 'EreunaDB.StatsOld' } }),
        ]);
        expect(() => replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill')).toThrow(
            "the dump ran across a renameCollection touching 'EreunaDB'",
        );
    });

    it("unpacks a transaction into its writes, each renamed and stamped with the transaction's time", () => {
        const tradeId = new ObjectId();
        const original = transaction([
            { op: 'i', ns: 'EreunaDB.Trades', ui: new UUID(), o: { _id: tradeId, qty: 2 }, o2: { _id: tradeId } },
            { op: 'u', ns: 'EreunaDB.Portfolios', ui: new UUID(), o: { $v: 2, diff: { i: { version: 1 } } }, o2: { _id: 7 } },
        ]);
        writeOplog([original]);

        const oplog = replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill');

        const { ts, t, v, wall }: Record<string, unknown> = BSON.deserialize(original, { promoteLongs: false });
        expect(oplog.writes).toBe(2);
        expect(readBack(oplog.bytes)).toEqual([
            { op: 'i', ns: 'EreunaDrill.Trades', o: { _id: tradeId, qty: 2 }, o2: { _id: tradeId }, ts, t, v, wall },
            { op: 'u', ns: 'EreunaDrill.Portfolios', o: { $v: 2, diff: { i: { version: 1 } } }, o2: { _id: 7 }, ts, t, v, wall },
        ]);
    });

    it("leaves out a transaction's writes on another database", () => {
        writeOplog([
            transaction([
                { op: 'i', ns: 'EreunaSim.Trades', ui: new UUID(), o: { _id: new ObjectId() } },
                { op: 'i', ns: 'EreunaDB.Trades', ui: new UUID(), o: { _id: new ObjectId() } },
            ]),
        ]);

        const oplog = replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill');

        expect(readBack(oplog.bytes).map((kept) => kept['ns'])).toEqual(['EreunaDrill.Trades']);
    });

    it('refuses a transaction split over several entries', () => {
        writeOplog([transaction([{ op: 'i', ns: 'EreunaDB.Trades', ui: new UUID(), o: { _id: new ObjectId() } }], { partialTxn: true })]);
        expect(() => replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill')).toThrow(
            "the dump ran across a transaction on 'EreunaDB' split over several entries",
        );
    });

    it('reads the oplog a --gzip dump compresses under the same name', () => {
        writeOplog([insert('EreunaDB.Users')], { gzip: true });
        expect(replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill').writes).toBe(1);
    });

    it('refuses a dump taken without --oplog', () => {
        expect(() => replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill')).toThrow('the dump holds no oplog');
    });

    it('refuses an oplog cut off partway through an entry', () => {
        writeOplog([insert('EreunaDB.Users').subarray(0, 20)]);
        expect(() => replayableOplog(dumpDir, 'EreunaDB', 'EreunaDrill')).toThrow('the oplog ends partway through an entry');
    });
});
