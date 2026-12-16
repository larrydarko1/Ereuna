import { ObjectId, type WithId } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PositionDoc, TradeDoc } from '@ereuna/shared';

import { statsSnapshot } from '@/__tests__/support/fixtures.js';
import { fakeDb, type DbStub } from '@/__tests__/support/mongo.js';
import type { Holdings } from '@/services/portfolio/portfolio-summary.js';

const db: { current: DbStub } = { current: fakeDb() };
vi.mock('@/lib/db.js', () => ({ getDb: () => db.current }));

const state: {
    portfolio: Record<string, unknown> | null;
    trades: Partial<WithId<TradeDoc>>[];
    closes: Map<string, number>;
    inception: Map<string, number | null>;
} = {
    portfolio: {},
    trades: [],
    closes: new Map(),
    inception: new Map(),
};
vi.mock('@/services/market/index.js', () => ({
    latestCloses: (symbols: string[]) =>
        Promise.resolve(new Map(symbols.flatMap((s) => (state.closes.has(s) ? [[s, state.closes.get(s)]] : [])))),
    closeOnOrAfter: (symbol: string) => Promise.resolve(state.inception.get(symbol) ?? null),
}));
vi.mock('@/services/portfolio/portfolio-crud.js', () => ({
    getPortfolio: () => Promise.resolve(state.portfolio),
    findPortfolio: () => Promise.resolve(state.portfolio),
}));
vi.mock('@/services/portfolio/portfolio-rebuild.js', () => ({
    readTrades: () => Promise.resolve(state.trades),
}));

const { exportPortfolio, findHoldings, getSummary, valuePortfolio } =
    await import('@/services/portfolio/portfolio-summary.js');

const USER_ID = new ObjectId('507f1f77bcf86cd799439011');

const holdings = (positions: PositionDoc[], closes: [string, number][] = []): Holdings => ({
    portfolio: { number: 0, cash: 1_000, baseValue: 10_000, leverage: 2 },
    positions,
    closes: new Map(closes),
});

function portfolio(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        number: 0,
        cash: 1_000,
        baseValue: 10_000,
        leverage: 2,
        defaultCommission: 0,
        benchmarks: [],
        stats: null,
        valueHistory: [],
        ...overrides,
    };
}

function position(overrides: Partial<PositionDoc> = {}): PositionDoc {
    return {
        userId: USER_ID,
        portfolioNumber: 0,
        symbol: 'AAPL',
        side: 'long',
        shares: 10,
        avgPrice: 100,
        updatedAt: new Date(),
        ...overrides,
    } as PositionDoc;
}

const storedTrade = (over: Partial<WithId<TradeDoc>> = {}): WithId<TradeDoc> => ({
    _id: new ObjectId(),
    userId: USER_ID,
    portfolioNumber: 0,
    symbol: 'AAPL',
    action: 'buy',
    shares: 1,
    price: 1,
    total: 1,
    commission: 0,
    tradeDate: new Date('2026-01-02T00:00:00.000Z'),
    createdAt: new Date('2026-01-02T00:00:00.000Z'),
    ...over,
});

beforeEach(() => {
    db.current = fakeDb({ Positions: [] });
    state.portfolio = portfolio();
    state.trades = [];
    state.closes = new Map();
    state.inception = new Map();
});

describe('getSummary', () => {
    it("reads only this user's positions for this slot", async () => {
        await getSummary(USER_ID.toHexString(), 0);
        expect(db.current.of('Positions').filters[0]).toEqual({ userId: USER_ID, portfolioNumber: 0 });
    });

    it('values a long at the latest close', async () => {
        db.current = fakeDb({ Positions: [position()] });
        state.closes = new Map([['AAPL', 120]]);

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.positions[0]).toMatchObject({
            price: 120,
            live: false,
            marketValue: 1_200,
            exposure: 1_200,
            unrealizedPL: 200,
            unrealizedPLPercent: 20,
        });
    });

    it('makes a short profit as the price falls, and gives it a negative exposure', async () => {
        db.current = fakeDb({ Positions: [position({ side: 'short' })] });
        state.closes = new Map([['AAPL', 80]]);

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.positions[0]).toMatchObject({
            marketValue: 800,
            exposure: -800,
            unrealizedPL: 200,
            unrealizedPLPercent: 20,
        });
    });

    it('leaves everything about a position null when the ingestor has no bar for it', async () => {
        db.current = fakeDb({ Positions: [position({ symbol: 'NEWCO' })] });

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.positions[0]).toMatchObject({
            price: null,
            live: false,
            marketValue: null,
            exposure: null,
            unrealizedPL: null,
            unrealizedPLPercent: null,
            weight: null,
        });
    });

    it('reports no percentage for a position that cost nothing', async () => {
        db.current = fakeDb({ Positions: [position({ avgPrice: 0 })] });
        state.closes = new Map([['AAPL', 120]]);
        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.positions[0]?.unrealizedPLPercent).toBeNull();
    });

    it('measures gross exposure across both sides and net exposure between them', async () => {
        db.current = fakeDb({
            Positions: [position(), position({ symbol: 'TSLA', side: 'short', shares: 5, avgPrice: 100 })],
        });
        state.closes = new Map([
            ['AAPL', 100],
            ['TSLA', 100],
        ]);

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary).toMatchObject({ longValue: 1_000, shortValue: 500, grossExposure: 1_500, netExposure: 500 });
    });

    it('reports equity as cash plus net exposure', async () => {
        db.current = fakeDb({ Positions: [position()] });
        state.closes = new Map([['AAPL', 100]]);
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.totalValue)).resolves.toBe(2_000);
    });

    it('weights each position by its share of gross exposure', async () => {
        db.current = fakeDb({
            Positions: [position(), position({ symbol: 'TSLA', shares: 10, avgPrice: 100 })],
        });
        state.closes = new Map([
            ['AAPL', 100],
            ['TSLA', 300],
        ]);

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.positions.map((p) => p.weight)).toEqual([25, 75]);
    });

    it('leaves the leverage used unknown when equity is not positive', async () => {
        state.portfolio = portfolio({ cash: -5_000 });
        db.current = fakeDb({ Positions: [] });
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.leverageUsed)).resolves.toBeNull();
    });

    it('reports what is left before the leverage limit binds, never below zero', async () => {
        db.current = fakeDb({ Positions: [position()] });
        state.closes = new Map([['AAPL', 100]]);
        // Equity 2000 at 2:1 is 4000 of room, 1000 of it used
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.buyingPower)).resolves.toBe(3_000);
    });

    it('reports no buying power rather than a negative number when the limit is exceeded', async () => {
        state.portfolio = portfolio({ cash: -900, leverage: 1 });
        db.current = fakeDb({ Positions: [position()] });
        state.closes = new Map([['AAPL', 100]]);
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.buyingPower)).resolves.toBe(0);
    });

    it('measures total profit against the declared base value', async () => {
        state.portfolio = portfolio({ cash: 11_000, baseValue: 10_000 });
        db.current = fakeDb({ Positions: [] });

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.totalPL).toBe(1_000);
        expect(summary.totalPLPercent).toBe(10);
    });

    it('reports no total profit when no base value has been declared', async () => {
        state.portfolio = portfolio({ baseValue: 0 });
        db.current = fakeDb({ Positions: [] });

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.totalPL).toBeNull();
        expect(summary.totalPLPercent).toBeNull();
    });

    it('carries the stored stats and value history through unchanged', async () => {
        const stats = statsSnapshot({ realizedPL: 1 });
        state.portfolio = portfolio({ stats, valueHistory: [{ date: '2026-01-01', value: 1 }] });
        db.current = fakeDb({ Positions: [] });

        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.stats).toBe(stats);
        expect(summary.valueHistory).toEqual([{ date: '2026-01-01', value: 1 }]);
    });
});

describe('valuePortfolio', () => {
    it('marks a symbol at its live trade, and says so', () => {
        const valuation = valuePortfolio(holdings([position()], [['AAPL', 120]]), new Map([['AAPL', 130]]));

        expect(valuation.positions[0]).toMatchObject({ price: 130, live: true, marketValue: 1_300, unrealizedPL: 300 });
    });

    it('marks a symbol with no trade today at its latest close', () => {
        const valuation = valuePortfolio(
            holdings([position(), position({ symbol: 'MSFT' })], [['MSFT', 50]]),
            new Map([['AAPL', 130]]),
        );

        expect(valuation.positions[1]).toMatchObject({ symbol: 'MSFT', price: 50, live: false, marketValue: 500 });
    });

    it('moves every total with the live price, the same way the summary makes them', () => {
        const valuation = valuePortfolio(holdings([position()], [['AAPL', 120]]), new Map([['AAPL', 130]]));

        expect(valuation).toMatchObject({
            number: 0,
            longValue: 1_300,
            grossExposure: 1_300,
            totalValue: 2_300,
            unrealizedPL: 300,
            buyingPower: 3_300,
            totalPL: -7_700,
            totalPLPercent: -77,
        });
        expect(valuation.positions[0]?.weight).toBe(100);
    });
});

describe('findHoldings', () => {
    it('answers null for a slot nobody has written to', async () => {
        state.portfolio = null;

        expect(await findHoldings(USER_ID.toHexString(), 3)).toBeNull();
    });

    it("carries the slot's positions with their latest closes", async () => {
        db.current = fakeDb({ Positions: [position()] });
        state.closes = new Map([['AAPL', 120]]);

        const found = await findHoldings(USER_ID.toHexString(), 0);

        expect(found?.positions.map((held) => held.symbol)).toEqual(['AAPL']);
        expect(found?.closes.get('AAPL')).toBe(120);
    });
});

describe('the benchmarks', () => {
    beforeEach(() => {
        state.portfolio = portfolio({ benchmarks: ['SPY'], cash: 11_000 });
        db.current = fakeDb({ Positions: [] });
        state.trades = [{ tradeDate: new Date('2026-01-02T00:00:00.000Z') }];
        state.closes = new Map([['SPY', 120]]);
        state.inception = new Map([['SPY', 100]]);
    });

    it("measures each benchmark over the portfolio's own lifetime", async () => {
        const summary = await getSummary(USER_ID.toHexString(), 0);
        expect(summary.benchmarks[0]).toEqual({
            symbol: 'SPY',
            inceptionPrice: 100,
            currentPrice: 120,
            returnPercent: 20,
            portfolioReturnPercent: 10,
            outperformance: -10,
        });
    });

    it('reports none when the portfolio declares no base value to compare against', async () => {
        state.portfolio = portfolio({ benchmarks: ['SPY'], baseValue: 0 });
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.benchmarks)).resolves.toEqual([]);
    });

    it('reports none when the portfolio has never traded', async () => {
        state.trades = [];
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.benchmarks)).resolves.toEqual([]);
    });

    it('reports none when no benchmark is set', async () => {
        state.portfolio = portfolio({ benchmarks: [], cash: 11_000 });
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.benchmarks)).resolves.toEqual([]);
    });

    it.each([
        ['no bar at inception', new Map([['SPY', null]]), new Map([['SPY', 120]])],
        ['a zero price at inception', new Map([['SPY', 0]]), new Map([['SPY', 120]])],
        ['no current price', new Map([['SPY', 100]]), new Map()],
    ])('omits a benchmark with %s rather than reporting it as flat', async (_label, inception, closes) => {
        state.inception = inception as Map<string, number | null>;
        state.closes = closes as Map<string, number>;
        await expect(getSummary(USER_ID.toHexString(), 0).then((s) => s.benchmarks)).resolves.toEqual([]);
    });
});

describe('exportPortfolio', () => {
    it("carries the settings and the whole log, and nothing derived from today's market", async () => {
        state.portfolio = portfolio({ benchmarks: ['SPY'] });
        state.trades = [storedTrade()];

        const exported = await exportPortfolio(USER_ID.toHexString(), 0);
        expect(exported.portfolio).toEqual({
            baseValue: 10_000,
            leverage: 2,
            defaultCommission: 0,
            benchmarks: ['SPY'],
            stats: null,
            valueHistory: [],
        });
        expect(exported.trades).toHaveLength(1);
        expect(exported.trades[0]).not.toHaveProperty('userId');
    });

    it('exports a cash movement without the instrument fields the import refuses on one', async () => {
        state.portfolio = portfolio();
        state.trades = [storedTrade({ action: 'deposit', symbol: null, shares: 0, price: 0, total: 5000 })];

        const exported = await exportPortfolio(USER_ID.toHexString(), 0);
        expect(exported.trades).toEqual([
            { action: 'deposit', total: 5000, commission: 0, tradeDate: '2026-01-02T00:00:00.000Z' },
        ]);
    });

    it('fails rather than export a trade stored without its instrument, which no import could take back', async () => {
        state.portfolio = portfolio();
        state.trades = [storedTrade({ symbol: null })];

        await expect(exportPortfolio(USER_ID.toHexString(), 0)).rejects.toThrow('A stored trade names no symbol');
    });

    it('exports an empty log as an empty list', async () => {
        await expect(exportPortfolio(USER_ID.toHexString(), 0).then((e) => e.trades)).resolves.toEqual([]);
    });
});
