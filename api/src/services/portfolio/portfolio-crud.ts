/**
 * portfolio-crud — the portfolio slot itself: base value, leverage, commission,
 * benchmarks and deletion.
 * Owns: listing slots, changing their settings, and deleting one with its log.
 * Does NOT own: the trades (portfolio-trades.ts), the replay after a change
 * (portfolio-rebuild.ts) or the transaction (portfolio-write.ts).
 *
 * Nothing here writes a trade, and the log is deleted only with its slot.
 * Everything that changes what the log *means* ends in a rebuild, because a
 * portfolio's stored numbers are only ever a replay of its trades under the
 * current settings.
 */
import { ObjectId, type ClientSession, type Collection, type WithId } from 'mongodb';

import type {
    PortfolioDoc,
    PortfolioRow,
    PortfolioStatsSnapshot,
    PortfolioValuePoint,
    PositionDoc,
    TradeDoc,
} from '@ereuna/shared';

import { AppError } from '@/lib/app-error.js';
import { config } from '@/lib/config.js';
import { getDb } from '@/lib/db.js';
import { getAsset } from '@/services/market/index.js';
import { readTrades, rebuild, validateLog } from '@/services/portfolio/portfolio-rebuild.js';
import { runPortfolioTransaction, writePortfolio } from '@/services/portfolio/portfolio-write.js';

export type PortfolioSettings = {
    baseValue?: number;
    leverage?: number;
    defaultCommission?: number;
    benchmarks?: readonly string[];
};

export type DeclaredState = {
    stats?: PortfolioStatsSnapshot;
    valueHistory?: PortfolioValuePoint[];
};

/**
 * Every slot the user has actually used.
 * Slots are created on first write, not up front: a user with one portfolio has
 * one document, and `GET /api/portfolios` returning one row is the truthful
 * answer rather than ten empty ones.
 */
export async function listPortfolios(userId: string): Promise<PortfolioRow[]> {
    const userObjectId = new ObjectId(userId);
    const [portfolios, counts] = await Promise.all([
        collection().find({ userId: userObjectId }).sort({ number: 1 }).toArray(),
        getDb()
            .collection<PositionDoc>('Positions')
            .aggregate<{ _id: number; count: number }>([
                { $match: { userId: userObjectId } },
                { $group: { _id: '$portfolioNumber', count: { $sum: 1 } } },
            ])
            .toArray(),
    ]);

    const byNumber = new Map(counts.map((row) => [row._id, row.count]));
    return portfolios.map((doc) => ({
        number: doc.number,
        cash: doc.cash,
        baseValue: doc.baseValue,
        leverage: doc.leverage,
        defaultCommission: doc.defaultCommission,
        benchmarks: doc.benchmarks,
        positionCount: byNumber.get(doc.number) ?? 0,
        updatedAt: doc.updatedAt.toISOString(),
    }));
}

export async function getPortfolio(
    userId: ObjectId,
    number: number,
    options: { session?: ClientSession } = {},
): Promise<WithId<PortfolioDoc>> {
    const doc = await findPortfolio(userId, number, options);
    if (doc === null) throw new AppError(404, 'PORTFOLIO_NOT_FOUND', `portfolio ${number} not found`);
    return doc;
}

export async function findPortfolio(
    userId: ObjectId,
    number: number,
    options: { session?: ClientSession } = {},
): Promise<WithId<PortfolioDoc> | null> {
    return collection().findOne({ userId, number }, options);
}

/**
 * The reference capital a portfolio's percentage returns are measured against.
 * Held separately from cash because it is a denominator, not a balance: it does
 * not move when a trade settles, and setting it re-bases every percentage in
 * the stats, which is why the rebuild runs afterwards.
 */
export async function setBaseValue(userId: string, number: number, baseValue: number): Promise<number> {
    const userObjectId = new ObjectId(userId);
    await writePortfolio(userObjectId, number, async ({ session }) => {
        await collection().updateOne(
            { userId: userObjectId, number },
            { $set: { baseValue, updatedAt: new Date() } },
            { session },
        );
        await rebuild(userObjectId, number, session);
    });
    return baseValue;
}

export async function setLeverage(userId: string, number: number, leverage: number): Promise<number> {
    const userObjectId = new ObjectId(userId);
    if (leverage < 1 || leverage > config.limits.maxLeverage) {
        throw new AppError(422, 'VALIDATION_FAILED', 'leverage out of range', {
            params: { min: 1, max: config.limits.maxLeverage },
        });
    }

    await writePortfolio(userObjectId, number, async ({ session }) => {
        await validateLog(await readTrades(userObjectId, number, { session }), leverage);
        await collection().updateOne(
            { userId: userObjectId, number },
            { $set: { leverage, updatedAt: new Date() } },
            { session },
        );
        await rebuild(userObjectId, number, session);
    });
    return leverage;
}

export async function setDefaultCommission(userId: string, number: number, commission: number): Promise<number> {
    const userObjectId = new ObjectId(userId);
    await writePortfolio(userObjectId, number, async ({ session }) => {
        await collection().updateOne(
            { userId: userObjectId, number },
            { $set: { defaultCommission: commission, updatedAt: new Date() } },
            { session },
        );
    });
    return commission;
}

/**
 * Write settings straight through, without replaying the log against them.
 * Only the import path uses this, inside its own write, and only because the
 * log those settings have to hold up is the one arriving in the same request —
 * validating against the book being replaced would reject a file that is
 * perfectly consistent with itself. Every other caller goes through
 * `setLeverage`, which does replay.
 */
export async function writeSettings(
    userId: ObjectId,
    number: number,
    settings: PortfolioSettings,
    session: ClientSession,
): Promise<void> {
    const benchmarks = settings.benchmarks === undefined ? undefined : [...new Set(settings.benchmarks)];
    const set = {
        ...(settings.baseValue !== undefined ? { baseValue: settings.baseValue } : {}),
        ...(settings.leverage !== undefined ? { leverage: settings.leverage } : {}),
        ...(settings.defaultCommission !== undefined ? { defaultCommission: settings.defaultCommission } : {}),
        ...(benchmarks !== undefined ? { benchmarks } : {}),
    };
    if (Object.keys(set).length === 0) return;

    if (benchmarks !== undefined) await Promise.all(benchmarks.map((symbol) => getAsset(symbol)));

    await collection().updateOne({ userId, number }, { $set: { ...set, updatedAt: new Date() } }, { session });
}

/**
 * Overwrite the derived fields with values the caller declared.
 * Ereuna is a simulator: a portfolio brought in from elsewhere may carry a
 * performance record its trade log cannot reproduce, and that record is the
 * user's to state. Written after the rebuild so a declared value wins over the
 * replayed one — and replaced by the replay again the next time a trade is
 * written, because from that point the log is the thing being measured.
 */
export async function applyDeclaredState(
    userId: ObjectId,
    number: number,
    declared: DeclaredState,
    session: ClientSession,
): Promise<void> {
    const set = {
        ...(declared.stats !== undefined ? { stats: declared.stats } : {}),
        ...(declared.valueHistory !== undefined ? { valueHistory: declared.valueHistory } : {}),
    };
    if (Object.keys(set).length === 0) return;

    await collection().updateOne({ userId, number }, { $set: { ...set, updatedAt: new Date() } }, { session });
}

export async function setBenchmarks(userId: string, number: number, symbols: readonly string[]): Promise<string[]> {
    const userObjectId = new ObjectId(userId);
    if (symbols.length > config.limits.benchmarksPerPortfolio) {
        throw new AppError(422, 'BENCHMARK_LIMIT_REACHED', 'too many benchmarks', {
            params: { max: config.limits.benchmarksPerPortfolio },
        });
    }

    // Reference data is checked before the write, so a benchmark can never be a
    // symbol that will silently produce no series on the summary.
    const unique = [...new Set(symbols)];
    await Promise.all(unique.map((symbol) => getAsset(symbol)));

    await writePortfolio(userObjectId, number, async ({ session }) => {
        await collection().updateOne(
            { userId: userObjectId, number },
            { $set: { benchmarks: unique, updatedAt: new Date() } },
            { session },
        );
    });
    return unique;
}

/**
 * Delete a portfolio and everything derived from it, together: a slot deleted
 * without its trades would get them back the next time it is used.
 */
export async function deletePortfolio(userId: string, number: number): Promise<void> {
    const userObjectId = new ObjectId(userId);
    const db = getDb();
    await runPortfolioTransaction(async (session) => {
        const result = await collection().deleteOne({ userId: userObjectId, number }, { session });
        if (result.deletedCount === 0) throw new AppError(404, 'PORTFOLIO_NOT_FOUND', `portfolio ${number} not found`);

        await db
            .collection<PositionDoc>('Positions')
            .deleteMany({ userId: userObjectId, portfolioNumber: number }, { session });
        await db
            .collection<TradeDoc>('Trades')
            .deleteMany({ userId: userObjectId, portfolioNumber: number }, { session });
    });
}

function collection(): Collection<PortfolioDoc> {
    return getDb().collection<PortfolioDoc>('Portfolios');
}
