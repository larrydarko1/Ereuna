import { ObjectId, type ClientSession } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { statsSnapshot } from '@/__tests__/support/fixtures.js';
import { fakeDb, unconnectedSession, type DbStub } from '@/__tests__/support/mongo.js';
import { at, recordAt } from '@/__tests__/support/values.js';
import { AppError } from '@/lib/app-error.js';

const db: { current: DbStub; session: ClientSession } = { current: fakeDb(), session: unconnectedSession() };
const calls: {
    rebuilt: [string, number][];
    assets: string[];
    validated: { leverage: number }[];
    transactions: number;
} = { rebuilt: [], assets: [], validated: [], transactions: 0 };
vi.mock('@/lib/db.js', () => ({
    getDb: () => db.current,
    inTransaction: <T>(work: (session: ClientSession) => Promise<T>) => {
        calls.transactions += 1;
        return work(db.session);
    },
}));

const state: { unknownSymbols: Set<string>; logViolation: AppError | null } = {
    unknownSymbols: new Set(),
    logViolation: null,
};
vi.mock('@/services/market/index.js', () => ({
    getAsset: (symbol: string) => {
        calls.assets.push(symbol);
        if (state.unknownSymbols.has(symbol)) {
            return Promise.reject(new AppError(404, 'ASSET_NOT_FOUND', `${symbol} not found`));
        }
        return Promise.resolve({ Symbol: symbol });
    },
}));
vi.mock('@/services/portfolio/portfolio-rebuild.js', () => ({
    readTrades: () => Promise.resolve([]),
    rebuild: (userId: ObjectId, number: number, _session: ClientSession) => {
        calls.rebuilt.push([userId.toHexString(), number]);
        return Promise.resolve({});
    },
    validateLog: (_trades: unknown[], leverage: number) => {
        calls.validated.push({ leverage });
        return state.logViolation === null ? Promise.resolve() : Promise.reject(state.logViolation);
    },
}));

const {
    applyDeclaredState,
    deletePortfolio,
    getPortfolio,
    listPortfolios,
    setBaseValue,
    setBenchmarks,
    setDefaultCommission,
    setLeverage,
    writeSettings,
} = await import('@/services/portfolio/portfolio-crud.js');
const { config } = await import('@/lib/config.js');

const USER_ID = new ObjectId('507f1f77bcf86cd799439011');

function portfolio(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
        _id: new ObjectId(),
        userId: USER_ID,
        number: 0,
        cash: 1_000,
        baseValue: 10_000,
        leverage: 1,
        defaultCommission: 0,
        benchmarks: [],
        stats: null,
        valueHistory: [],
        createdAt: new Date('2026-01-01T00:00:00.000Z'),
        updatedAt: new Date('2026-01-02T00:00:00.000Z'),
        ...overrides,
    };
}

const setOf = (index = 0): Record<string, unknown> =>
    recordAt(db.current.of('Portfolios').writes.filter((w) => w.method === 'updateOne')[index]?.args, 1, '$set');

/** The options each write to these collections was given, in order. */
const writeOptions = (...names: string[]): unknown[] =>
    names.flatMap((name) => db.current.of(name).writes.map((write) => write.args.at(-1)));

beforeEach(() => {
    db.current = fakeDb();
    calls.rebuilt = [];
    calls.assets = [];
    calls.validated = [];
    calls.transactions = 0;
    state.unknownSymbols = new Set();
    state.logViolation = null;
});

describe('listPortfolios', () => {
    it('returns only the slots the user has actually used', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()], Positions: [] });
        const rows = await listPortfolios(USER_ID.toHexString());
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ number: 0, cash: 1_000, baseValue: 10_000, positionCount: 0 });
    });

    it('joins the open-position count per slot', async () => {
        db.current = fakeDb({
            Portfolios: [portfolio({ number: 0 }), portfolio({ number: 1 })],
            Positions: [{ _id: 1, count: 4 }],
        });
        const rows = await listPortfolios(USER_ID.toHexString());
        expect(rows.map((row) => row.positionCount)).toEqual([0, 4]);
    });

    it('scopes both reads to the user', async () => {
        db.current = fakeDb({ Portfolios: [], Positions: [] });
        await listPortfolios(USER_ID.toHexString());
        expect(db.current.of('Portfolios').filters[0]).toEqual({ userId: USER_ID });
        expect(at(db.current.of('Positions').filters, 0, 0)).toEqual({ $match: { userId: USER_ID } });
    });

    it('returns nothing for a user with no portfolios', async () => {
        db.current = fakeDb({ Portfolios: [], Positions: [] });
        await expect(listPortfolios(USER_ID.toHexString())).resolves.toEqual([]);
    });
});

describe('getPortfolio', () => {
    it('reads one slot for one user', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await getPortfolio(USER_ID, 0);
        expect(db.current.of('Portfolios').filters[0]).toEqual({ userId: USER_ID, number: 0 });
    });

    it('refuses a slot that does not exist', async () => {
        db.current = fakeDb({ Portfolios: [] });
        db.current.of('Portfolios').results.findOne = null;
        await expect(getPortfolio(USER_ID, 3)).rejects.toMatchObject({ code: 'PORTFOLIO_NOT_FOUND', status: 404 });
    });
});

describe('setBaseValue', () => {
    it('writes the denominator and re-derives every percentage from it', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await expect(setBaseValue(USER_ID.toHexString(), 0, 50_000)).resolves.toBe(50_000);

        expect(setOf()['baseValue']).toBe(50_000);
        expect(calls.rebuilt).toEqual([[USER_ID.toHexString(), 0]]);
    });

    it('opens the slot first, so a first deposit needs no separate create step', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await setBaseValue(USER_ID.toHexString(), 0, 1);
        expect(db.current.of('Portfolios').writes[0]?.method).toBe('findOneAndUpdate');
    });
});

describe('each write to a slot', () => {
    beforeEach(() => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
    });

    it.each([
        ['setBaseValue', () => setBaseValue(USER_ID.toHexString(), 0, 1)],
        ['setLeverage', () => setLeverage(USER_ID.toHexString(), 0, 2)],
        ['setDefaultCommission', () => setDefaultCommission(USER_ID.toHexString(), 0, 1)],
        ['setBenchmarks', () => setBenchmarks(USER_ID.toHexString(), 0, ['SPY'])],
    ])('%s runs as one transaction, every write in it', async (_name, write) => {
        await write();
        expect(calls.transactions).toBe(1);
        expect(writeOptions('Portfolios').length).toBeGreaterThan(1);
        for (const options of writeOptions('Portfolios')) expect(options).toHaveProperty('session', db.session);
    });
});

describe('setLeverage', () => {
    beforeEach(() => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
    });

    it('replays the existing log against the new ratio before writing it', async () => {
        await setLeverage(USER_ID.toHexString(), 0, 2);
        expect(calls.validated).toEqual([{ leverage: 2 }]);
        expect(setOf()['leverage']).toBe(2);
        expect(calls.rebuilt).toHaveLength(1);
    });

    it('refuses a ratio the existing log could not have been executed at', async () => {
        state.logViolation = new AppError(422, 'INSUFFICIENT_BUYING_POWER', 'short');
        await expect(setLeverage(USER_ID.toHexString(), 0, 1)).rejects.toMatchObject({
            code: 'INSUFFICIENT_BUYING_POWER',
        });
        expect(db.current.of('Portfolios').writes.some((w) => w.method === 'updateOne')).toBe(false);
    });

    it.each([
        ['below one', 0.5],
        ['above the configured ceiling', config.limits.maxLeverage + 1],
    ])('refuses a ratio %s', async (_label, leverage) => {
        await expect(setLeverage(USER_ID.toHexString(), 0, leverage)).rejects.toMatchObject({
            code: 'VALIDATION_FAILED',
            status: 422,
        });
    });

    it('accepts exactly one and exactly the ceiling', async () => {
        await expect(setLeverage(USER_ID.toHexString(), 0, 1)).resolves.toBe(1);
        await expect(setLeverage(USER_ID.toHexString(), 0, config.limits.maxLeverage)).resolves.toBe(
            config.limits.maxLeverage,
        );
    });
});

describe('setDefaultCommission', () => {
    it('writes the default without replaying anything — settled trades keep their own number', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await expect(setDefaultCommission(USER_ID.toHexString(), 0, 4.95)).resolves.toBe(4.95);
        expect(setOf()['defaultCommission']).toBe(4.95);
        expect(calls.rebuilt).toEqual([]);
    });
});

describe('setBenchmarks', () => {
    beforeEach(() => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
    });

    it('checks every symbol before the write, so none can silently produce no series', async () => {
        await setBenchmarks(USER_ID.toHexString(), 0, ['SPY', 'QQQ']);
        expect(calls.assets).toEqual(['SPY', 'QQQ']);
        expect(setOf()['benchmarks']).toEqual(['SPY', 'QQQ']);
    });

    it('de-duplicates', async () => {
        await expect(setBenchmarks(USER_ID.toHexString(), 0, ['SPY', 'SPY'])).resolves.toEqual(['SPY']);
    });

    it('refuses a symbol the market data does not know, and writes nothing', async () => {
        state.unknownSymbols = new Set(['NOPE']);
        await expect(setBenchmarks(USER_ID.toHexString(), 0, ['NOPE'])).rejects.toMatchObject({
            code: 'ASSET_NOT_FOUND',
        });
        expect(db.current.of('Portfolios').writes.some((w) => w.method === 'updateOne')).toBe(false);
    });

    it('refuses more than the configured maximum, before it looks any of them up', async () => {
        const many = Array.from({ length: config.limits.benchmarksPerPortfolio + 1 }, (_u, i) => `S${i}`);
        await expect(setBenchmarks(USER_ID.toHexString(), 0, many)).rejects.toMatchObject({
            code: 'BENCHMARK_LIMIT_REACHED',
        });
        expect(calls.assets).toEqual([]);
    });

    it('accepts an empty list, which clears them', async () => {
        await expect(setBenchmarks(USER_ID.toHexString(), 0, [])).resolves.toEqual([]);
    });
});

describe('writeSettings', () => {
    beforeEach(() => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
    });

    it('writes only the settings it was given', async () => {
        await writeSettings(USER_ID, 0, { leverage: 2 }, db.session);
        expect(Object.keys(setOf()).sort()).toEqual(['leverage', 'updatedAt']);
    });

    it('does not replay the log — the log it has to hold up is arriving in the same request', async () => {
        await writeSettings(USER_ID, 0, { leverage: 4 }, db.session);
        expect(calls.validated).toEqual([]);
        expect(calls.rebuilt).toEqual([]);
    });

    it("does not open the slot, and writes in the import's transaction", async () => {
        await writeSettings(USER_ID, 0, { leverage: 2 }, db.session);
        expect(db.current.of('Portfolios').writes.map((w) => w.method)).toEqual(['updateOne']);
        expect(writeOptions('Portfolios')).toEqual([{ session: db.session }]);
    });

    it('touches nothing at all when given no settings', async () => {
        await writeSettings(USER_ID, 0, {}, db.session);
        expect(db.current.of('Portfolios').writes).toEqual([]);
    });

    it('de-duplicates and checks benchmarks it is given', async () => {
        await writeSettings(USER_ID, 0, { benchmarks: ['SPY', 'SPY', 'QQQ'] }, db.session);
        expect(setOf()['benchmarks']).toEqual(['SPY', 'QQQ']);
        expect(calls.assets).toEqual(['SPY', 'QQQ']);
    });
});

describe('applyDeclaredState', () => {
    it('overwrites the derived fields with what the owner declared', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        const stats = statsSnapshot({ realizedPL: 0.42 });
        await applyDeclaredState(USER_ID, 0, { stats }, db.session);
        expect(setOf()['stats']).toBe(stats);
    });

    it('writes nothing when the import declared nothing', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await applyDeclaredState(USER_ID, 0, {}, db.session);
        expect(db.current.of('Portfolios').writes).toEqual([]);
    });

    it("does not open the slot, and writes in the import's transaction", async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await applyDeclaredState(USER_ID, 0, { valueHistory: [] }, db.session);
        expect(db.current.of('Portfolios').writes.map((w) => w.method)).toEqual(['updateOne']);
        expect(writeOptions('Portfolios')).toEqual([{ session: db.session }]);
    });
});

describe('deletePortfolio', () => {
    it('deletes the slot and everything derived from it', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await deletePortfolio(USER_ID.toHexString(), 0);

        expect(db.current.of('Portfolios').writes[0]?.args[0]).toEqual({ userId: USER_ID, number: 0 });
        expect(db.current.of('Positions').writes[0]?.args[0]).toEqual({ userId: USER_ID, portfolioNumber: 0 });
        expect(db.current.of('Trades').writes[0]?.args[0]).toEqual({ userId: USER_ID, portfolioNumber: 0 });
    });

    it('deletes all three in one transaction, so a slot never comes back with its old trades', async () => {
        db.current = fakeDb({ Portfolios: [portfolio()] });
        await deletePortfolio(USER_ID.toHexString(), 0);

        expect(calls.transactions).toBe(1);
        expect(writeOptions('Portfolios', 'Positions', 'Trades')).toEqual([
            { session: db.session },
            { session: db.session },
            { session: db.session },
        ]);
    });

    it('refuses a slot that was never used, and deletes nothing', async () => {
        db.current = fakeDb({ Portfolios: [] });
        db.current.of('Portfolios').results.deleteOne = { acknowledged: true, deletedCount: 0 };

        await expect(deletePortfolio(USER_ID.toHexString(), 3)).rejects.toMatchObject({ code: 'PORTFOLIO_NOT_FOUND' });
        expect(db.current.of('Trades').writes).toEqual([]);
    });
});
