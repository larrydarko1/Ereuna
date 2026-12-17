/**
 * The ingest job: wait for the market to open, hold a vendor socket for that
 * session, drop it at the close, wait again.
 */
import { setTimeout as delay } from 'node:timers/promises';

import { getHolidays, isHoliday, isMarketHours } from '@/ingest/calendar.js';
import { runSession } from '@/ingest/tiingo.js';
import { loadUniverse } from '@/ingest/universe.js';
import { config } from '@/lib/config.js';
import { logger } from '@/lib/logger.js';

// The feed simulator prices the same symbols the session subscribes to
export { loadUniverse } from '@/ingest/universe.js';

/**
 * Wait for the next session, run it, repeat, until `signal` aborts.
 * The holiday check is first and cheap: on a closed day the loop should not be
 * reloading the ticker universe every ten seconds to decide it has no work.
 */
export async function runIngest(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
        if (isHoliday(await getHolidays())) {
            await sleep(60_000, signal);
            continue;
        }

        if (isMarketHours()) {
            const symbols = await loadUniverse();
            if (symbols.length === 0) {
                logger.warn('No listed symbols to subscribe to — waiting');
            } else {
                logger.info({ symbols: symbols.length }, 'Market open — starting a session');
                await runSession(symbols, () => signal.aborted || !isMarketHours());
            }
        }

        await sleep(config.pollIntervalMs, signal);
    }
}

/** A wait that a shutdown cuts short, so stopping never sits out the poll interval. */
async function sleep(ms: number, signal: AbortSignal): Promise<void> {
    // The rejection is the abort itself, and the loop's own condition ends the loop
    await delay(ms, undefined, { signal }).catch(() => undefined);
}
