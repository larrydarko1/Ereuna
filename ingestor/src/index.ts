/**
 * Ingestor entry point.
 * The service is one loop: wait for the market to open, hold a vendor socket
 * for that session, drop it at the close, wait again. It has no HTTP interface
 * beyond liveness and metrics, and it talks to exactly two things — MongoDB for
 * the ticker universe and the holiday calendar, Redis for everything it emits.
 * It must run as a single instance. A second one would double-subscribe
 * upstream and write every trade to the stream twice, and the aggregator has no
 * way to tell the copies apart.
 */
import 'dotenv/config';
import { setTimeout as delay } from 'node:timers/promises';

import { startProbeServer } from '@ereuna/shared/service/probes';

import { runIngest } from '@/ingest/index.js';
import { config } from '@/lib/config.js';
import { closeDb, connectDb } from '@/lib/db.js';
import { logger } from '@/lib/logger.js';
import { closeRedis } from '@/lib/redis.js';

const shutdown = new AbortController();
// Listening first starts no work: it lets kubelet see a live process while Mongo is dialled
const probes = startProbeServer({ ...config.probe, logger });

/**
 * Startup is all-or-nothing. Without Mongo there is no ticker universe and
 * therefore nothing to subscribe to, so a failure here kills the process with a
 * logged reason rather than leaving a loop that quietly does nothing.
 */
const running = connectDb()
    .then(() => {
        logger.info({ port: config.probe.port }, 'Ingestor started');
        return runIngest(shutdown.signal);
    })
    .catch((err: unknown) => {
        logger.fatal({ err }, 'Ingestor failed');
        process.exit(1);
    });

/**
 * Wait for the session to unsubscribe and close, or for the deadline.
 * True when the session ended in time. The deadline exists because a vendor
 * that never answers the close frame would otherwise hold the process forever.
 */
async function awaitSessionEnd(): Promise<boolean> {
    const deadline = delay(config.shutdownTimeoutMs).then(() => false);
    return Promise.race([running.then(() => true), deadline]);
}

/**
 * Graceful shutdown. The abort is what ends the session: the job's `runSession` polls it
 * and unsubscribes upstream on the way out. The connections close only after
 * that, because exiting first is exactly the socket that drops without telling
 * the vendor, and the subscription is left for the vendor to time out.
 */
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
        if (shutdown.signal.aborted) return;
        logger.info({ signal }, 'Shutting down');
        shutdown.abort();
        probes.close();
        awaitSessionEnd()
            .then(async (ended) => {
                if (!ended) logger.error({ timeoutMs: config.shutdownTimeoutMs }, 'Session did not end in time');
                await Promise.allSettled([closeDb(), closeRedis()]);
                process.exit(ended ? 0 : 1);
            })
            .catch(() => process.exit(1));
    });
}
