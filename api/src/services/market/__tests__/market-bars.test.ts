import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ZodType } from 'zod';

import { CHART_TIMEFRAMES, OHLCV_COLLECTIONS } from '@ereuna/shared';

import { fakeDb, type DbStub } from '@/__tests__/support/mongo.js';

const db: { current: DbStub } = { current: fakeDb() };
vi.mock('@/lib/db.js', () => ({ getDb: () => db.current }));

const cache: { keys: string[]; options: unknown[] } = { keys: [], options: [] };
vi.mock('@/lib/cache.js', () => ({
    marketKey: (...parts: string[]) => `m:${parts.join(':')}`,
    withCache: async (key: string, schema: ZodType, fetcher: () => Promise<unknown>, options: unknown) => {
        cache.keys.push(key);
        cache.options.push(options);
        // Answered the way a hit is: through JSON and the call site's schema
        return schema.parse(JSON.parse(JSON.stringify(await fetcher())));
    },
}));

const { barSeries } = await import('@/services/market/market-bars.js');

/** Bars as the query returns them — newest first, before the reversal. */
function newestFirst(count: number): Record<string, unknown>[] {
    return Array.from({ length: count }, (_unused, index) => ({
        tickerID: 'AAPL',
        timestamp: new Date(Date.UTC(2026, 0, count - index, 15, 30, 45, 123)),
        open: 100 + index,
        high: 110 + index,
        low: 90 + index,
        close: 105 + index,
        volume: 1_000 + index,
    }));
}

beforeEach(() => {
    db.current = fakeDb();
    cache.keys = [];
    cache.options = [];
});

afterEach(() => {
    vi.useRealTimers();
});

describe('barSeries', () => {
    it('returns the page oldest first, which is what a chart draws', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: newestFirst(3) });
        const series = await barSeries('AAPL', 'daily');
        expect(series.candles.map((c) => c.time)).toEqual(['2026-01-01', '2026-01-02', '2026-01-03']);
    });

    it('splits each bar into a candle and a volume point on the same timestamps', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: newestFirst(1) });
        const series = await barSeries('AAPL', 'daily');

        expect(series.candles[0]).toEqual({ time: '2026-01-01', open: 100, high: 110, low: 90, close: 105 });
        expect(series.volume[0]).toEqual({ time: '2026-01-01', value: 1_000 });
    });

    it('renders a daily bar as a calendar date and an intraday one to the second', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: newestFirst(1) });
        await expect(barSeries('AAPL', 'daily').then((s) => s.candles[0]?.time)).resolves.toBe('2026-01-01');

        db.current = fakeDb({ [OHLCV_COLLECTIONS.intraday5m]: newestFirst(1) });
        await expect(barSeries('AAPL', 'intraday5m').then((s) => s.candles[0]?.time)).resolves.toBe(
            '2026-01-01T15:30:45',
        );
    });

    it.each(CHART_TIMEFRAMES.map((timeframe) => [timeframe, OHLCV_COLLECTIONS[timeframe]] as const))(
        'reads %s from %s',
        async (timeframe, collection) => {
            db.current = fakeDb({ [collection]: [] });
            await barSeries('AAPL', timeframe);
            expect(db.current.collection).toHaveBeenCalledWith(collection);
        },
    );

    it('takes the newest page when no cursor is given', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: [] });
        await barSeries('AAPL', 'daily');
        expect(db.current.of(OHLCV_COLLECTIONS.daily).filters[0]).toEqual({ tickerID: 'AAPL' });
    });

    it('pages strictly older than the cursor, so a mid-scroll write cannot repeat or skip a bar', async () => {
        const before = new Date('2026-01-05T00:00:00.000Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: [] });
        await barSeries('AAPL', 'daily', { before });

        expect(db.current.of(OHLCV_COLLECTIONS.daily).filters[0]).toEqual({
            tickerID: 'AAPL',
            timestamp: { $lt: before },
        });
    });

    it('caches each page under its own cursor, as price data', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: [] });
        await barSeries('AAPL', 'daily');
        await barSeries('AAPL', 'daily', { before: new Date('2026-01-05T00:00:00.000Z') });

        expect(cache.keys).toEqual(['m:bars:AAPL:daily:latest', 'm:bars:AAPL:daily:2026-01-05T00:00:00.000Z']);
        expect(cache.options[0]).toEqual({ dataType: 'price' });
    });

    it('answers a symbol with no bars as an empty series', async () => {
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: [] });
        await expect(barSeries('NEWCO', 'daily')).resolves.toEqual({ candles: [], volume: [] });
    });
});

describe('barSeries during the session', () => {
    // 2026-07-15 is a Wednesday; New York is UTC-4, so the bell rings at 20:00Z
    const at = (iso: string): void => {
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(new Date(iso));
    };

    it('reads the newest intraday page from the database, so a bar that just closed is in it', async () => {
        at('2026-07-15T14:00:00Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.intraday1m]: newestFirst(2) });

        const series = await barSeries('AAPL', 'intraday1m');

        expect(cache.keys).toEqual([]);
        expect(series.candles).toHaveLength(2);
    });

    it('still skips the cache in the minute after the close, while the last bar is written', async () => {
        at('2026-07-15T20:00:30Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.intraday1m]: [] });

        await barSeries('AAPL', 'intraday1m');

        expect(cache.keys).toEqual([]);
    });

    it('caches the newest intraday page once the session is over', async () => {
        at('2026-07-15T20:01:30Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.intraday1m]: [] });

        await barSeries('AAPL', 'intraday1m');

        expect(cache.keys).toEqual(['m:bars:AAPL:intraday1m:latest']);
    });

    it('caches older intraday pages, which no longer change', async () => {
        at('2026-07-15T14:00:00Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.intraday1m]: [] });

        await barSeries('AAPL', 'intraday1m', { before: new Date('2026-07-15T13:45:00.000Z') });

        expect(cache.keys).toEqual(['m:bars:AAPL:intraday1m:2026-07-15T13:45:00.000Z']);
    });

    it('caches the daily page, whose open bar the live feed redraws', async () => {
        at('2026-07-15T14:00:00Z');
        db.current = fakeDb({ [OHLCV_COLLECTIONS.daily]: [] });

        await barSeries('AAPL', 'daily');

        expect(cache.keys).toEqual(['m:bars:AAPL:daily:latest']);
    });
});
