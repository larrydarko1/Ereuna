#!/usr/bin/env node
/**
 * Snapshot the database into `backups/<timestamp>/`.
 * What is backed up:
 *  mongo/        - a gzipped `mongodump` of the whole server, the seven candle
 *                  collections included, and in `oplog.bson.gz` every write the
 *                  server took while the dump ran. The collections are copied
 *                  one at a time, so on their own they describe several moments;
 *                  the restore replays those writes to bring them all to the one
 *                  the dump finished at. Only a replica set keeps an oplog, so
 *                  the backup refuses a standalone server. There is nothing
 *                  like an object store here; MongoDB is the whole of the state.
 *                  The candles are most of the size, but they are not derived
 *                  data — intraday history older than the vendor's window cannot
 *                  be fetched again, so a backup without them is not one.
 *  manifest.json - when, which database, how big, and what each collection held,
 *                  counted in the dump's own files rather than in the database.
 *                  `npx larry check db-drift` reads `backups/latest.json` to say how
 *                  stale the last backup is and to fail one that held nothing.
 * Redis is not backed up. Everything in it is a cache, a counter or a live feed,
 * and a restore clears the caches rather than bringing old ones back.
 * The directory is named to the second, not the day, so a backup taken before a
 * migration and another taken after it are two backups rather than one
 * overwriting the other.
 * The candles are the exception to the one moment: the restore leaves time
 * series writes out of the replay (`lib/oplog.ts` says why), so each candle
 * collection comes back as the dump read it. Stop the worker first if the bars
 * it writes during the run matter.
 * Usage:
 *    npm run backup
 * Restore with:
 *    npm run restore -- backups/<timestamp>
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { MongoClient } from 'mongodb';

import { dumpCounts } from './lib/dump-counts.ts';
import { ROOT, dbConfig } from './lib/env.ts';

// The server's own, which every dump carries
const SERVER_DATABASES = new Set(['admin', 'config', 'local']);

const cfg = dbConfig();
const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-');
const BACKUPS = path.join(ROOT, 'backups');
const BACKUP_DIR = path.join(BACKUPS, stamp);

async function main(): Promise<void> {
    if (fs.existsSync(BACKUP_DIR)) throw new Error(`${BACKUP_DIR} already exists`);
    const client = new MongoClient(cfg.mongoUri);
    let others: string[];
    try {
        await assertReplicaSet(client);
        others = await listOtherDatabases(client, cfg.mongoDb);
    } finally {
        await client.close();
    }
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const started = Date.now();
    console.log(`Backing up '${cfg.mongoDb}' to: ${BACKUP_DIR}\n`);
    if (others.length > 0) console.log(`The dump also copies ${others.join(', ')}: --oplog takes the whole server.\n`);

    // ── MongoDB ───────────────────────────────────────────────────────────────
    // The whole server, because `--oplog` refuses `--db`: in production it holds this
    // one database, and the restore takes only that one out of the dump
    console.log('[1/2] Dumping MongoDB, and the writes it takes meanwhile...');
    execFileSync('mongodump', [`--uri=${cfg.mongoUri}`, '--oplog', '--gzip', `--out=${path.join(BACKUP_DIR, 'mongo')}`], {
        stdio: 'inherit',
    });
    console.log('      Done.\n');

    // ── Manifest ──────────────────────────────────────────────────────────────
    console.log('[2/2] Writing manifest...');
    const counts = await dumpCounts(path.join(BACKUP_DIR, 'mongo', cfg.mongoDb));
    const totalDocs = Object.values(counts.collections).reduce((sum, n) => sum + n, 0);

    const manifest = {
        completedAt: new Date().toISOString(),
        database: cfg.mongoDb,
        durationSeconds: Math.round((Date.now() - started) / 1000),
        bytes: directorySize(BACKUP_DIR),
        totalDocuments: totalDocs,
        ...counts,
    };
    fs.writeFileSync(path.join(BACKUP_DIR, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    fs.writeFileSync(path.join(BACKUPS, 'latest.json'), `${JSON.stringify({ ...manifest, dir: stamp }, null, 2)}\n`);
    console.log(
        `      ${totalDocs} document(s) across ${Object.keys(counts.collections).length} collection(s), ` +
            `and ${Object.keys(counts.timeSeriesBuckets).length} time series collection(s); ` +
            `${(manifest.bytes / 1e9).toFixed(2)} GB on disk.\n`,
    );

    if (totalDocs === 0) {
        console.error(`ERROR: the backup of '${cfg.mongoDb}' contains ZERO documents.`);
        console.error('       Is MONGO_URI in db/.env pointing where you think it is?');
        process.exit(1);
    }

    console.log(`Backup complete → backups/${stamp} (${manifest.durationSeconds}s)`);
    console.log(`Restore with: npm run restore -- backups/${stamp}`);
    console.log('\nA backup is not a backup until a restore has been tested — see db/docs/restore-drills.md');
}

/** Before anything is written, so a standalone server fails with the reason rather than mongodump's "no documents in result". */
async function assertReplicaSet(client: MongoClient): Promise<void> {
    const hello = await client.db('admin').command({ hello: 1 });
    if (typeof hello['setName'] === 'string') return;
    throw new Error(
        'MongoDB is running as a standalone server, which keeps no oplog, so the dump cannot be ' +
            'brought to one moment. Run it as a single-node replica set: README.md, "MongoDB setup".',
    );
}

/** The databases besides the backed-up one that the dump copies, sized, so a development machine's extra minutes are explained. */
async function listOtherDatabases(client: MongoClient, mongoDb: string): Promise<string[]> {
    const { databases } = await client.db('admin').admin().listDatabases();
    return databases
        .filter(({ name }) => name !== mongoDb && !SERVER_DATABASES.has(name))
        .map(({ name, sizeOnDisk }) => `${name} (${((sizeOnDisk ?? 0) / 1e9).toFixed(2)} GB)`);
}

function directorySize(dir: string): number {
    return fs
        .readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .reduce((sum, entry) => sum + fs.statSync(path.join(entry.parentPath, entry.name)).size, 0);
}

main().catch((err: unknown) => {
    console.error(`\nbackup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
});
