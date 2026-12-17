/**
 * MongoDB connection module.
 * One singleton connection per process: `connectDb()` runs once at startup and
 * caches the Db handle; every other module reads it through `getDb()`. The
 * server does not bind a port until this resolves, so no request can arrive
 * before the connection exists.
 */
import { MongoClient, type ClientSession, type Db } from 'mongodb';

import { INDEXES } from '@ereuna/shared';
import { mongoConnection } from '@ereuna/shared/service/connections';

import { config } from '@/lib/config.js';
import { logger } from '@/lib/logger.js';

const connection = mongoConnection(MongoClient, config.mongo, logger);

export const { get: getDb, close: closeDb } = connection;

export async function connectDb(): Promise<Db> {
    const db = await connection.connect();
    await ensureIndexes(db);
    return db;
}

/**
 * Run `work` as one transaction: every write in it lands, or none does. When it
 * collides with another transaction on the same document the driver runs it
 * again, so `work` may run more than once. Each operation inside passes
 * `session`, one at a time: the driver runs nothing in parallel in a transaction.
 * No `timeoutMS`: with one, MongoDB 9.0 refuses the driver's getMore on any
 * read longer than a batch, so a portfolio of 102 trades could not be written.
 */
export async function inTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const session = getDb().client.startSession();
    try {
        return await session.withTransaction(() => work(session));
    } finally {
        await session.endSession();
    }
}

/**
 * Apply the index manifest from the shared package. Idempotent: `createIndex`
 * is a no-op when an index with the same keys and options already exists, so
 * replicas racing each other at boot is harmless. This only ever creates —
 * dropping an index is a migration, because a drop applied here would re-run
 * on every restart of every replica.
 */
async function ensureIndexes(target: Db): Promise<void> {
    await Promise.all(
        INDEXES.map(({ collection, keys, options }) =>
            target.collection(collection).createIndex(keys, options, undefined),
        ),
    );
    logger.info({ count: INDEXES.length }, 'MongoDB indexes ensured');
}
