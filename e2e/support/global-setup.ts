import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { MongoClient } from 'mongodb';

import { INDEXES } from '@ereuna/shared/db/indexes';

import { API_LOG } from './constants';
import { createRedis, clearRateLimitBuckets } from './rate-limit';

export default async function globalSetup(): Promise<void> {
    const uri = process.env['MONGO_URI'] ?? 'mongodb://localhost:27017';
    const dbName = process.env['MONGO_DB'] ?? 'ereuna_e2e';

    if (!/e2e|test/i.test(dbName)) {
        throw new Error(
            `Refusing to drop database "${dbName}" — the E2E name must contain "e2e" or "test". ` +
                `Check MONGO_DB in e2e/.env.e2e.`,
        );
    }

    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
    try {
        await client.connect();
        const db = client.db(dbName);
        await db.dropDatabase();
        // Playwright starts the API before this runs, so the indexes it made at
        // boot went with the database. Without them a unique index refuses
        // nothing, and the duplicates a run leaves stop the next run's API booting
        await Promise.all(
            INDEXES.map(({ collection, keys, options }) =>
                db.collection(collection).createIndex(keys, options, undefined),
            ),
        );
        console.log(`[e2e] cleared test database "${dbName}" and made the API's ${INDEXES.length} indexes again`);
    } catch (err) {
        throw new Error(
            `[e2e] Could not reach MongoDB at ${uri}. Start it first (brew services start mongodb-community).`,
            { cause: err },
        );
    } finally {
        await client.close();
    }

    await resetRateLimits();
    resetApiLog();
}

/** Start the run with an empty API log, so the teardown reads this run's errors only. */
function resetApiLog(): void {
    mkdirSync(dirname(API_LOG), { recursive: true });
    writeFileSync(API_LOG, '');
}

async function resetRateLimits(): Promise<void> {
    const redis = createRedis();
    try {
        await redis.connect();
        const cleared = await clearRateLimitBuckets(redis);
        console.log(`[e2e] cleared ${cleared} rate-limit bucket(s)`);
    } catch (err) {
        console.warn('[e2e] could not clear rate-limit buckets (continuing):', err);
    } finally {
        redis.disconnect();
    }
}
