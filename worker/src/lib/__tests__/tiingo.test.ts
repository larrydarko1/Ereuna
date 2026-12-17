import { http, HttpResponse, type JsonBodyType } from 'msw';
import { setupServer } from 'msw/node';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Redis as the request budget sees it: the send times of the last window and
 * the refusal flag, kept outside the module registry so a fresh client (a
 * restart, a second process) shares them, as it would share the real Redis.
 * The window rule is the Lua script's, run here as Redis would run it.
 */
const budget = vi.hoisted(() => ({ sent: [] as number[], refusedUntil: 0, broken: false }));

vi.mock('@/lib/logger.js', () => ({
    logger: { info: (): void => {}, warn: (): void => {}, error: (): void => {}, debug: (): void => {} },
}));

vi.mock('@/lib/redis.js', () => ({
    getPublisher: () => ({
        eval: (...[, , , , now, window, limit]: [string, number, string, string, number, number, number, string]) => {
            if (budget.broken) return Promise.reject(new Error('connection refused'));
            if (Date.now() < budget.refusedUntil) return Promise.resolve(-1);
            budget.sent = budget.sent.filter((at) => at > now - window);
            if (budget.sent.length < limit) {
                budget.sent.push(now);
                return Promise.resolve(0);
            }
            const blocking = budget.sent[budget.sent.length - limit] ?? now;
            return Promise.resolve(Math.max(1, blocking + window - now));
        },
        set: (_key: string, _value: string, _px: 'PX', ms: number) => {
            budget.refusedUntil = Date.now() + ms;
            return Promise.resolve('OK');
        },
    }),
}));

const { config } = await import('@/lib/config.js');
const { dailyHistory, marketPrices, statements } = await import('@/lib/tiingo.js');

const BASE = config.tiingo.baseUrl;

/** Every request MSW saw, so the assertions can read the URL and the headers. */
const seen: Request[] = [];
/** Requests no handler answered; the client may retry or swallow the failure, so the test checks the list. */
const unanswered: string[] = [];
const server = setupServer();

/** One row of the market-wide endpoint, with every field the client keeps. */
const ROW = {
    ticker: 'AAPL',
    date: '2026-09-04T00:00:00.000Z',
    open: 101,
    high: 106,
    low: 100,
    close: 105,
    volume: 1_000,
    divCash: 0,
    splitFactor: 1,
};

const lastRequest = (): Request => {
    const request = seen[seen.length - 1];
    if (request === undefined) throw new Error('no request reached the vendor');
    return request;
};

const lastUrl = (): URL => new URL(lastRequest().url);

beforeAll(() => {
    server.listen({ onUnhandledRequest: 'error' });
    server.events.on('request:start', ({ request }) => seen.push(request));
    server.events.on('request:unhandled', ({ request }) => {
        unanswered.push(`${request.method} ${new URL(request.url).pathname}`);
    });
});

beforeEach(() => {
    seen.length = 0;
    budget.sent = [];
    budget.refusedUntil = 0;
    budget.broken = false;
});

afterEach(() => {
    server.resetHandlers();
    const missed = unanswered.splice(0);
    if (missed.length > 0) throw new Error(`No test answered ${missed.join(', ')}`);
});

afterAll(() => {
    server.close();
});

describe('the endpoints', () => {
    it("asks for every listed symbol's latest bar in one call", async () => {
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([ROW])));
        await expect(marketPrices()).resolves.toEqual([ROW]);
    });

    it("asks for a symbol's whole history, ending today", async () => {
        server.use(http.get(`${BASE}/tiingo/daily/:symbol/prices`, () => HttpResponse.json([])));
        await dailyHistory('AAPL');

        const url = lastUrl();
        expect(url.pathname).toBe('/tiingo/daily/AAPL/prices');
        expect(url.searchParams.get('startDate')).toBe('1960-01-01');
        expect(url.searchParams.get('endDate')).toBe(new Date().toISOString().slice(0, 10));
    });

    it('takes a start date from the caller', async () => {
        server.use(http.get(`${BASE}/tiingo/daily/:symbol/prices`, () => HttpResponse.json([])));
        await dailyHistory('AAPL', '2020-01-01');
        expect(lastUrl().searchParams.get('startDate')).toBe('2020-01-01');
    });

    it('escapes a symbol that would otherwise change the path', async () => {
        server.use(http.get(`${BASE}/tiingo/daily/*`, () => HttpResponse.json([])));
        await dailyHistory('BRK/B');
        expect(lastUrl().pathname).toBe('/tiingo/daily/BRK%2FB/prices');
    });

    it("asks for one symbol's statements", async () => {
        server.use(http.get(`${BASE}/tiingo/fundamentals/:symbol/statements`, () => HttpResponse.json([])));
        await statements('AAPL');
        expect(lastUrl().pathname).toBe('/tiingo/fundamentals/AAPL/statements');
    });
});

// A bar is only usable whole: a hole in it is a move every derived figure would
// read, so a row short of a price is dropped
describe('the rows', () => {
    const answer = (rows: JsonBodyType): void => {
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json(rows)));
    };

    it.each([
        ['no ticker', { ticker: undefined }],
        ['an empty ticker', { ticker: '' }],
        ['a missing close', { close: undefined }],
        ['a non-numeric volume', { volume: 'lots' }],
        ['no date', { date: null }],
    ])('drops a row with %s and keeps the rest', async (_label, overrides) => {
        answer([
            { ...ROW, ...overrides },
            { ...ROW, ticker: 'MSFT' },
        ]);
        await expect(marketPrices()).resolves.toEqual([{ ...ROW, ticker: 'MSFT' }]);
    });

    it('keeps the prices it traded at, never the ones restated for later dividends', async () => {
        answer([{ ...ROW, adjOpen: 1, adjClose: 1, adjVolume: 1 }]);
        await expect(marketPrices()).resolves.toEqual([ROW]);
    });

    it('reads a missing split factor as no split, and a missing dividend as none', async () => {
        answer([{ ...ROW, splitFactor: null, divCash: undefined }]);
        await expect(marketPrices()).resolves.toEqual([{ ...ROW, splitFactor: 1, divCash: 0 }]);
    });

    it('throws when the vendor answers something other than a list', async () => {
        answer({ detail: 'Error: upstream is down' });
        await expect(marketPrices()).rejects.toThrow('expected array, received object');
    });
});

describe('authentication', () => {
    it('sends the key as a Token header and asks for JSON', async () => {
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));
        await marketPrices();

        const request = lastRequest();
        expect(request.headers.get('authorization')).toBe(`Token ${config.tiingo.key}`);
        expect(request.headers.get('accept')).toBe('application/json');
    });
});

describe('the retry ladder', () => {
    it("gives up immediately on a 4xx — asking again wastes the run's rate limit", async () => {
        server.use(
            http.get(`${BASE}/tiingo/fundamentals/:symbol/statements`, () => new HttpResponse(null, { status: 404 })),
        );
        await expect(statements('NOPE')).rejects.toThrow('responded 404');
        expect(seen).toHaveLength(1);
    });

    it('retries a 5xx and succeeds on a later attempt', async () => {
        let attempts = 0;
        server.use(
            http.get(`${BASE}/tiingo/daily/prices`, () => {
                attempts += 1;
                return attempts === 1 ? new HttpResponse(null, { status: 503 }) : HttpResponse.json([ROW]);
            }),
        );
        await expect(marketPrices()).resolves.toEqual([ROW]);
        expect(attempts).toBe(2);
    });

    it('retries a network failure', async () => {
        let attempts = 0;
        server.use(
            http.get(`${BASE}/tiingo/daily/prices`, () => {
                attempts += 1;
                return attempts === 1 ? HttpResponse.error() : HttpResponse.json([]);
            }),
        );
        await expect(marketPrices()).resolves.toEqual([]);
        expect(attempts).toBe(2);
    });

    it('gives up after the configured number of attempts', async () => {
        let attempts = 0;
        server.use(
            http.get(`${BASE}/tiingo/daily/prices`, () => {
                attempts += 1;
                return new HttpResponse(null, { status: 503 });
            }),
        );
        await expect(marketPrices()).rejects.toThrow('responded 503');
        expect(attempts).toBe(config.tiingo.retries);
    });
});

describe('the concurrency limit', () => {
    it('holds requests beyond the limit until a slot frees, then runs them', async () => {
        const started: string[] = [];
        const gates: (() => void)[] = [];
        let releasing = false;

        server.use(
            http.get(`${BASE}/tiingo/fundamentals/:symbol/statements`, async ({ params }) => {
                started.push(String(params['symbol']));
                // Once released, the ones that were queued must not park again
                if (!releasing) await new Promise<void>((resolve) => gates.push(resolve));
                return HttpResponse.json([]);
            }),
        );

        const limit = config.tiingo.concurrency;
        const all = Array.from({ length: limit + 2 }, (_unused, index) => statements(`S${index}`));

        await vi.waitFor(() => expect(started).toHaveLength(limit));

        releasing = true;
        for (const release of gates.splice(0)) release();

        await Promise.all(all);
        expect(started).toHaveLength(limit + 2);
    });

    it('releases the slot when a request threw, so the run does not deadlock', async () => {
        server.use(
            http.get(`${BASE}/tiingo/fundamentals/:symbol/statements`, () => new HttpResponse(null, { status: 404 })),
        );
        const limit = config.tiingo.concurrency;

        await Promise.allSettled(Array.from({ length: limit + 2 }, (_unused, index) => statements(`S${index}`)));

        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));
        await expect(marketPrices()).resolves.toEqual([]);
    });
});

describe('the request limit', () => {
    /** A client of its own, so the hour it is told to stop for, and the requests it counted, end with the test. */
    async function freshClient(perHour: string): Promise<typeof import('@/lib/tiingo.js')> {
        vi.stubEnv('TIINGO_REQUESTS_PER_HOUR', perHour);
        vi.resetModules();
        return import('@/lib/tiingo.js');
    }

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
    });

    it('stops at a 429 and sends nothing more for an hour, then asks again', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        const client = await freshClient('10000');
        let status = 429;
        server.use(
            http.get(`${BASE}/tiingo/daily/prices`, () =>
                status === 429
                    ? HttpResponse.json({ detail: 'over your hourly allocation' }, { status })
                    : HttpResponse.json([]),
            ),
        );

        await expect(client.marketPrices()).rejects.toThrow(client.TiingoLimitError);
        await expect(client.dailyHistory('AAPL')).rejects.toThrow(client.TiingoLimitError);
        expect(seen).toHaveLength(1);

        status = 200;
        vi.setSystemTime(Date.now() + 3_600_001);
        await expect(client.marketPrices()).resolves.toEqual([]);
        expect(seen).toHaveLength(2);
    });

    it('holds a request past the hourly allowance until the oldest is an hour old', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
        const client = await freshClient('2');
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));

        await client.marketPrices();
        await client.marketPrices();
        const third = client.marketPrices();

        await vi.advanceTimersByTimeAsync(3_599_000);
        expect(seen).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1_000);
        await expect(third).resolves.toEqual([]);
        expect(seen).toHaveLength(3);
    });

    it('says once that it is waiting, not once per request held at the limit', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
        const client = await freshClient('2');
        const { logger } = await import('@/lib/logger.js');
        const info = vi.spyOn(logger, 'info');
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));

        await client.marketPrices();
        await vi.advanceTimersByTimeAsync(1_000);
        await client.marketPrices();
        const held = [client.marketPrices(), client.marketPrices()];

        await vi.advanceTimersByTimeAsync(3_600_000);
        await Promise.all(held);
        expect(seen).toHaveLength(4);
        expect(info).toHaveBeenCalledTimes(1);
    });

    it('counts what an earlier process sent, so a restart does not start from zero', async () => {
        vi.useFakeTimers({ toFake: ['Date', 'setTimeout'] });
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));
        const before = await freshClient('2');
        await before.marketPrices();
        await before.marketPrices();

        const restarted = await freshClient('2');
        const held = restarted.marketPrices();
        await vi.advanceTimersByTimeAsync(3_599_000);
        expect(seen).toHaveLength(2);
        await vi.advanceTimersByTimeAsync(1_000);
        await held;
        expect(seen).toHaveLength(3);
    });

    it('stops every process for the hour after one of them is refused', async () => {
        vi.useFakeTimers({ toFake: ['Date'] });
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json({}, { status: 429 })));
        const refused = await freshClient('10000');
        await expect(refused.marketPrices()).rejects.toThrow(refused.TiingoLimitError);

        const other = await freshClient('10000');
        await expect(other.marketPrices()).rejects.toThrow(other.TiingoLimitError);
        expect(seen).toHaveLength(1);
    });

    it('still sends when Redis cannot be reached, rather than halt the nightly', async () => {
        const client = await freshClient('10000');
        budget.broken = true;
        server.use(http.get(`${BASE}/tiingo/daily/prices`, () => HttpResponse.json([])));

        await expect(client.marketPrices()).resolves.toEqual([]);
        expect(seen).toHaveLength(1);
    });
});
