/**
 * market-bars — OHLCV series reads, one collection per timeframe.
 * Owns: reading a symbol's bars for a timeframe and window.
 * Does NOT own: the bar still forming (market-live.ts) or the overlays drawn on
 * them (services/chart).
 */
import type { ChartSeries, ChartTimeframe, OhlcvDoc } from '@ereuna/shared';
import { chartSeriesSchema, OHLCV_COLLECTIONS, isIntraday, isMarketHours } from '@ereuna/shared';

import { marketKey, withCache } from '@/lib/cache.js';
import { getDb } from '@/lib/db.js';

type BarSeries = Pick<ChartSeries, 'candles' | 'volume'>;

const barSeriesSchema = chartSeriesSchema.pick({ candles: true, volume: true });

const PAGE_SIZE: Record<ChartTimeframe, number> = {
    daily: 1250,
    weekly: 260,
    intraday1m: 2000,
    intraday5m: 2000,
    intraday15m: 2000,
    intraday30m: 2000,
    intraday1hr: 2000,
};

// The worker writes the session's last bar a second or so after the bell, and a
// page cached in that second would miss it for the closed-market TTL
const CLOSE_GRACE_MS = 60_000;

/**
 * One page of bars, oldest first.
 * `before` is a cursor, not a filter: the query takes the newest bars strictly
 * older than it and reverses them, so paging back never re-reads a page or
 * skips a bar the way an offset does when the ingestor writes mid-scroll.
 */
export async function barSeries(
    symbol: string,
    timeframe: ChartTimeframe,
    options: { before?: Date } = {},
): Promise<BarSeries> {
    const { before } = options;

    const fetchPage = async (): Promise<BarSeries> => {
        const filter = {
            tickerID: symbol,
            ...(before !== undefined ? { timestamp: { $lt: before } } : {}),
        };

        // The collection name comes from a compile-time map keyed by a
        // validated enum — request input never reaches `db.collection()`.
        const docs = await getDb()
            .collection<OhlcvDoc>(OHLCV_COLLECTIONS[timeframe])
            .find(filter)
            .sort({ timestamp: -1 })
            .limit(PAGE_SIZE[timeframe])
            .toArray();

        return render(docs.reverse(), timeframe);
    };

    // The newest intraday page gains a bar every bucket while the session runs.
    // Cached, it missed the bar that closed since, and the live feed only
    // carries the open one, so the chart drew a gap until the entry expired.
    if (before === undefined && isIntraday(timeframe) && isSessionLive(new Date())) return fetchPage();

    return withCache(
        marketKey('bars', symbol, timeframe, before?.toISOString() ?? 'latest'),
        barSeriesSchema,
        fetchPage,
        { dataType: 'price' },
    );
}

function isSessionLive(now: Date): boolean {
    return isMarketHours(now) || isMarketHours(new Date(now.getTime() - CLOSE_GRACE_MS));
}

/** Bars as the chart reads them; this, not the documents, is what the cache holds. */
function render(bars: OhlcvDoc[], timeframe: ChartTimeframe): BarSeries {
    const formatTime = (timestamp: Date): string => {
        const iso = timestamp.toISOString();
        return isIntraday(timeframe) ? iso.slice(0, 19) : iso.slice(0, 10);
    };

    return {
        candles: bars.map((bar) => ({
            time: formatTime(bar.timestamp),
            open: bar.open,
            high: bar.high,
            low: bar.low,
            close: bar.close,
        })),
        volume: bars.map((bar) => ({ time: formatTime(bar.timestamp), value: bar.volume })),
    };
}
