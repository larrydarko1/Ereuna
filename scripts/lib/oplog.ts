/** The writes a dump's oplog holds for one database, made replayable under another name. */
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';

import { BSON } from 'mongodb';

type Entry = { op: string; ns: string; o: Record<string, unknown>; isTimeseries?: unknown };

type Oplog = { bytes: Buffer; writes: number };

// Commands that name their collection relative to the database, so renaming the
// entry's namespace renames them too
const RELATIVE_COMMANDS = new Set([
    'create',
    'drop',
    'collMod',
    'createIndexes',
    'dropIndexes',
    'startIndexBuild',
    'commitIndexBuild',
    'abortIndexBuild',
]);

// The fields a transaction's writes take from the entry that holds them, as
// mongorestore's own unpacking does: when it ran, and in which format
const TRANSACTION_FIELDS = new Set(['ts', 't', 'h', 'v', 'wall']);

// Bytes in each fixed-size BSON value, by type
const FIXED_SIZES: Partial<Record<number, number>> = {
    0x01: 8,
    0x06: 0,
    0x07: 12,
    0x08: 1,
    0x09: 8,
    0x0a: 0,
    0x10: 4,
    0x11: 8,
    0x12: 8,
    0x13: 16,
    0x7f: 0,
    0xff: 0,
};

/**
 * `mongodump --oplog` copies the collections one at a time and records every
 * write the server takes meanwhile. Replaying those writes after the restore
 * brings every collection to the moment the dump finished, so a portfolio's
 * trade written halfway through does not come back without the user who made
 * it. `mongorestore` replays an oplog only whole — it refuses `--nsInclude` and
 * `--nsFrom` beside `--oplogReplay` — so this picks out the entries for `from`
 * and renames them to `to`, in the form `mongorestore --oplogReplay` reads.
 * A transaction is logged as one entry holding its writes, each unpacked and
 * kept or left out on its own.
 * Everything else in an entry is copied byte for byte, as the server wrote it,
 * except the ids that name where the source server stored it.
 * Throws, before anything is restored, when the dump holds no oplog or ran
 * across a command that cannot be moved to another name.
 */
export function replayableOplog(dumpDir: string, from: string, to: string): Oplog {
    const dump = readOplog(dumpDir);
    const kept: Buffer[] = [];

    for (let at = 0; at < dump.length; ) {
        const length = at + 4 <= dump.length ? dump.readInt32LE(at) : 0;
        if (length < 5 || at + length > dump.length) throw new Error('the oplog ends partway through an entry');
        const raw = dump.subarray(at, at + length);
        at += length;

        const entry: unknown = BSON.deserialize(raw);
        if (!isEntry(entry)) throw new Error('the oplog holds an entry with no op, ns or o');
        if (isTransaction(entry)) kept.push(...transactionWrites(raw, entry, from, to));
        else if (replays(entry, from)) kept.push(renamed(raw, entry.op, `${to}${entry.ns.slice(from.length)}`));
    }

    return { bytes: Buffer.concat(kept), writes: kept.length };
}

/**
 * `mongodump --gzip` compresses the oplog but still names it `oplog.bson`, so the
 * file is read by its first bytes: gzip's magic number, or a BSON entry's length.
 */
function readOplog(dumpDir: string): Buffer {
    const file = path.join(dumpDir, 'oplog.bson');
    if (!fs.existsSync(file)) throw new Error('the dump holds no oplog.bson — it was not taken with --oplog');

    const bytes = fs.readFileSync(file);
    return bytes[0] === 0x1f && bytes[1] === 0x8b ? gunzipSync(bytes) : bytes;
}

function isTransaction({ op, ns, o }: Entry): boolean {
    return op === 'c' && ns === 'admin.$cmd' && 'applyOps' in o;
}

/** The transaction's writes on `from`, each as an entry of its own under `to`. */
function transactionWrites(raw: Buffer, { o }: Entry, from: string, to: string): Buffer[] {
    // Only a transaction too large for one entry is split, or prepared, which a sharded cluster does
    if ((o['partialTxn'] === true || o['prepare'] === true) && JSON.stringify(o).includes(`"${from}.`)) {
        throw new Error(`the dump ran across a transaction on '${from}' split over several entries, which cannot be replayed — take the backup again`);
    }

    const fields = topLevelFields(raw);
    const when = fields.filter(({ name }) => TRANSACTION_FIELDS.has(name)).map(({ bytes }) => bytes);
    const writes = valueOf(topLevelFields(valueOf(fields, 'o')), 'applyOps');

    return topLevelFields(writes).flatMap(({ value }) => {
        const write: unknown = BSON.deserialize(value);
        if (!isEntry(write)) throw new Error('the oplog holds a transaction with a write with no op, ns or o');
        return replays(write, from) ? [renamed(value, write.op, `${to}${write.ns.slice(from.length)}`, when)] : [];
    });
}

/** Whether an entry is a write on `from` that replays correctly under another name. */
function replays(entry: Entry, from: string): boolean {
    const { op, ns, o } = entry;
    // A no-op the server writes to keep the oplog moving
    if (op === 'n') return false;
    if (op === 'c') return replaysCommand(ns, o, from);
    // Left out, so the candles come back as the dump read them: a bucket's change
    // replayed onto the later state the dump holds has been refused as corrupt
    // (`Invalid BSON Column encoding`). MongoDB 9.0 logs it under the collection's
    // own name with this flag; earlier versions under `system.buckets.`
    if (entry.isTimeseries === true) return false;
    return ns.startsWith(`${from}.`) && !ns.startsWith(`${from}.system.buckets.`);
}

function replaysCommand(ns: string, o: Record<string, unknown>, from: string): boolean {
    const command = Object.keys(o)[0] ?? 'command';
    if (ns === `${from}.$cmd`) {
        if (RELATIVE_COMMANDS.has(command)) return true;
        throw new Error(`the dump ran across a ${command} on '${from}', which cannot be replayed — take the backup again`);
    }
    // A rename is logged against admin, and names the database inside it
    if (JSON.stringify(o).includes(`"${from}.`)) {
        throw new Error(`the dump ran across a ${command} touching '${from}', which cannot be replayed — take the backup again`);
    }
    return false;
}

/**
 * The entry with its namespace replaced and the source server's storage ids
 * dropped, every other field as written, then `extra` fields appended.
 */
function renamed(raw: Buffer, op: string, ns: string, extra: Buffer[] = []): Buffer {
    const fields = topLevelFields(raw)
        // The id belongs to the collection on the server the dump came from; replayed
        // with it, a write could reach that collection by id instead of the target by name
        .filter(({ name }) => name !== 'ui')
        // A command's o2 names the files its collection or index was stored in. Replayed
        // onto the server they came from, MongoDB 9.0 finds the file taken and aborts.
        // A write's o2 is which document it changes, and stays
        .filter(({ name }) => !(op === 'c' && name === 'o2'))
        .map((field) => (field.name === 'ns' ? stringField('ns', ns) : field.bytes));
    const body = Buffer.concat([...fields, ...extra, Buffer.from([0])]);

    const length = Buffer.alloc(4);
    length.writeInt32LE(body.length + 4);
    return Buffer.concat([length, body]);
}

type Field = { name: string; bytes: Buffer; value: Buffer };

/** A BSON document's own fields, each as its raw bytes (a type byte, a name, a value) and its value alone. */
function topLevelFields(doc: Buffer): Field[] {
    const fields: Field[] = [];

    let at = 4;
    while (doc.readUInt8(at) !== 0) {
        const start = at;
        const nameEnd = doc.indexOf(0, at + 1);
        at = nameEnd + 1 + valueSize(doc, doc.readUInt8(start), nameEnd + 1);
        fields.push({
            name: doc.toString('utf8', start + 1, nameEnd),
            bytes: doc.subarray(start, at),
            value: doc.subarray(nameEnd + 1, at),
        });
    }
    return fields;
}

function valueOf(fields: Field[], name: string): Buffer {
    const field = fields.find((candidate) => candidate.name === name);
    if (field === undefined) throw new Error(`an oplog entry has no ${name}`);
    return field.value;
}

function valueSize(doc: Buffer, type: number, at: number): number {
    const fixed = FIXED_SIZES[type];
    if (fixed !== undefined) return fixed;

    // A string, code or symbol: its length, then that many bytes
    if (type === 0x02 || type === 0x0d || type === 0x0e) return 4 + doc.readInt32LE(at);
    // A document, array or scoped code: a length that counts itself
    if (type === 0x03 || type === 0x04 || type === 0x0f) return doc.readInt32LE(at);
    // Binary: its length, a subtype byte, then the bytes
    if (type === 0x05) return 5 + doc.readInt32LE(at);
    throw new Error(`an oplog entry holds a BSON value of type ${type}, which this cannot measure`);
}

function stringField(name: string, value: string): Buffer {
    const text = Buffer.from(`${value}\0`);
    const length = Buffer.alloc(4);
    length.writeInt32LE(text.length);
    return Buffer.concat([Buffer.from([0x02]), Buffer.from(`${name}\0`), length, text]);
}

function isEntry(value: unknown): value is Entry {
    return (
        typeof value === 'object' &&
        value !== null &&
        'op' in value &&
        typeof value.op === 'string' &&
        'ns' in value &&
        typeof value.ns === 'string' &&
        'o' in value &&
        typeof value.o === 'object' &&
        value.o !== null
    );
}
