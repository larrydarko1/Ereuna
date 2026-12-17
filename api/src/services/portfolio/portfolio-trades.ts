/**
 * portfolio-trades — the write path for the trade log.
 * Owns: listing, adding, editing, deleting and replacing trades.
 * Does NOT own: replaying the log (portfolio-rebuild.ts) or the transaction a
 * write runs in (portfolio-write.ts).
 *
 * Every mutation follows the same three steps: build the candidate log, replay
 * it to prove it still makes sense, then write and rebuild. Validating the
 * candidate rather than the current balance is what makes back-dating correct —
 * a trade inserted before existing ones is checked against the state that
 * actually preceded it, not against today's cash.
 */
import { ObjectId, type ClientSession, type Collection, type WithId } from 'mongodb';

import type { PortfolioDoc, TradeAction, TradeDoc, TradePage, TradeRow } from '@ereuna/shared';

import { AppError } from '@/lib/app-error.js';
import { config } from '@/lib/config.js';
import { getDb } from '@/lib/db.js';
import { getAsset } from '@/services/market/index.js';
import {
    applyDeclaredState,
    getPortfolio,
    writeSettings,
    type DeclaredState,
    type PortfolioSettings,
} from '@/services/portfolio/portfolio-crud.js';
import { readTrades, rebuild, validateLog } from '@/services/portfolio/portfolio-rebuild.js';
import { writePortfolio } from '@/services/portfolio/portfolio-write.js';
import type { ReplayTrade } from '@/utils/portfolio-replay.js';

/** A validated trade body, normalised: the cash-movement blanks filled and the date parsed. */
export type TradeFields = {
    symbol: string | null;
    action: TradeAction;
    shares: number;
    price: number;
    total: number;
    commission: number | null; // Null to take the portfolio's default
    tradeDate: Date;
};

/** The blotter: newest first, which is the order the index on (userId, portfolioNumber, tradeDate) serves. */
export async function getTradePage(
    userId: string,
    portfolioNumber: number,
    options: { page: number; limit: number; symbol?: string },
): Promise<TradePage> {
    const userObjectId = new ObjectId(userId);
    const { page, limit, symbol } = options;
    const filter = { userId: userObjectId, portfolioNumber, ...(symbol !== undefined ? { symbol } : {}) };

    const [items, total] = await Promise.all([
        collection()
            .find(filter)
            .sort({ tradeDate: -1, createdAt: -1 })
            .skip((page - 1) * limit)
            .limit(limit)
            .toArray(),
        collection().countDocuments(filter),
    ]);

    return { items: items.map(toTradeRow), total, page, limit };
}

export async function addTrade(userId: string, portfolioNumber: number, input: TradeFields): Promise<TradeRow> {
    const userObjectId = new ObjectId(userId);
    assertNotFuture(input.tradeDate);
    if (input.symbol !== null) await getAsset(input.symbol);

    return writePortfolio(userObjectId, portfolioNumber, async ({ session, portfolio }) => {
        const existing = await readTrades(userObjectId, portfolioNumber, { session });
        if (existing.length >= config.limits.tradesPerPortfolio) {
            throw new AppError(422, 'TRADE_LIMIT_REACHED', 'portfolio is at the trade limit', {
                params: { max: config.limits.tradesPerPortfolio },
            });
        }

        const candidate: ReplayTrade = { ...settle(input, portfolio), createdAt: new Date() };
        await validateLog([...existing, candidate], portfolio.leverage);

        const result = await collection().insertOne(
            { userId: userObjectId, portfolioNumber, ...candidate },
            { session },
        );
        await rebuild(userObjectId, portfolioNumber, session);

        return toTradeRow({ _id: result.insertedId, userId: userObjectId, portfolioNumber, ...candidate });
    });
}

export async function updateTrade(
    userId: string,
    portfolioNumber: number,
    tradeId: string,
    input: TradeFields,
): Promise<TradeRow> {
    const userObjectId = new ObjectId(userId);
    const tradeObjectId = new ObjectId(tradeId);
    assertNotFuture(input.tradeDate);
    if (input.symbol !== null) await getAsset(input.symbol);

    return writePortfolio(userObjectId, portfolioNumber, async ({ session, portfolio }) => {
        const original = await getTrade(userObjectId, portfolioNumber, tradeObjectId, session);
        const existing = await readTrades(userObjectId, portfolioNumber, { session });
        const fields = settle(input, portfolio);
        const edited: ReplayTrade = { ...fields, createdAt: original.createdAt };
        await validateLog([...withoutTrade(existing, tradeObjectId), edited], portfolio.leverage);

        await collection().updateOne(
            { _id: tradeObjectId, userId: userObjectId, portfolioNumber },
            { $set: fields },
            { session },
        );
        await rebuild(userObjectId, portfolioNumber, session);

        return toTradeRow({ ...original, ...fields });
    });
}

export async function deleteTrade(userId: string, portfolioNumber: number, tradeId: string): Promise<void> {
    const userObjectId = new ObjectId(userId);
    const tradeObjectId = new ObjectId(tradeId);
    await writePortfolio(userObjectId, portfolioNumber, async ({ session, portfolio }) => {
        await getTrade(userObjectId, portfolioNumber, tradeObjectId, session);
        const existing = await readTrades(userObjectId, portfolioNumber, { session });
        await validateLog(withoutTrade(existing, tradeObjectId), portfolio.leverage);

        await collection().deleteOne({ _id: tradeObjectId, userId: userObjectId, portfolioNumber }, { session });
        await rebuild(userObjectId, portfolioNumber, session);
    });
}

/**
 * Replace the entire log — the import path.
 * All-or-nothing: the replacement is replayed before the old log is removed, and
 * the whole replacement is one transaction, so a file with one bad row, or a
 * failure halfway through writing it, leaves the existing portfolio untouched.
 * Settings land first, because leverage and the default commission are what the
 * incoming trades are judged by: importing a 2:1 book into a slot that happens
 * to hold a cash account would otherwise reject a file consistent with itself.
 * A declared performance record travels with the file too, and is applied after
 * the rebuild, so a portfolio imported from elsewhere reads as its owner
 * recorded it rather than as this engine would recompute it.
 */
export async function replaceTrades(
    userId: string,
    portfolioNumber: number,
    inputs: readonly TradeFields[],
    options: { settings?: PortfolioSettings; declared?: DeclaredState } = {},
): Promise<number> {
    const userObjectId = new ObjectId(userId);
    const { settings = {}, declared = {} } = options;

    if (inputs.length > config.limits.tradesPerPortfolio) {
        throw new AppError(422, 'TRADE_LIMIT_REACHED', 'import exceeds the trade limit', {
            params: { max: config.limits.tradesPerPortfolio },
        });
    }

    for (const input of inputs) assertNotFuture(input.tradeDate);

    const symbols = [...new Set(inputs.flatMap((input) => (input.symbol === null ? [] : [input.symbol])))];
    await Promise.all(symbols.map((symbol) => getAsset(symbol)));

    return writePortfolio(userObjectId, portfolioNumber, async ({ session }) => {
        await writeSettings(userObjectId, portfolioNumber, settings, session);
        const portfolio = await getPortfolio(userObjectId, portfolioNumber, { session });

        // `createdAt` follows the file's row order so that same-day rows replay in
        // the order they were exported, which is the order they originally settled.
        const base = Date.now();
        const candidates: ReplayTrade[] = inputs.map((input, index) => ({
            ...settle(input, portfolio),
            createdAt: new Date(base + index),
        }));
        await validateLog(candidates, portfolio.leverage);

        await collection().deleteMany({ userId: userObjectId, portfolioNumber }, { session });
        if (candidates.length > 0) {
            await collection().insertMany(
                candidates.map((trade) => ({ userId: userObjectId, portfolioNumber, ...trade })),
                { session },
            );
        }

        await rebuild(userObjectId, portfolioNumber, session);
        await applyDeclaredState(userObjectId, portfolioNumber, declared, session);

        return candidates.length;
    });
}

/** The wire shape of a stored trade: a string id, and none of the ownership fields. */
function toTradeRow(doc: WithId<TradeDoc>): TradeRow {
    return {
        id: doc._id.toHexString(),
        symbol: doc.symbol,
        action: doc.action,
        shares: doc.shares,
        price: doc.price,
        total: doc.total,
        commission: doc.commission,
        tradeDate: doc.tradeDate.toISOString(),
        createdAt: doc.createdAt.toISOString(),
    };
}

/**
 * Fill in what the client left to the portfolio to decide.
 * The default commission is resolved here, once, and stored on the row: the log
 * keeps concrete numbers, so changing the default later cannot re-price a trade
 * that has already settled, and an export replays to the same result anywhere.
 */
function settle(
    input: TradeFields,
    portfolio: Pick<PortfolioDoc, 'defaultCommission'>,
): Omit<ReplayTrade, 'createdAt'> {
    return {
        symbol: input.symbol,
        action: input.action,
        shares: input.shares,
        price: input.price,
        total: input.total,
        commission: input.commission ?? portfolio.defaultCommission,
        tradeDate: input.tradeDate,
    };
}

/**
 * Reject future-dated trades.
 * A trade dated tomorrow prices a portfolio against bars that do not exist and
 * makes the value history run past today, so it is refused at the boundary.
 */
function assertNotFuture(tradeDate: Date): void {
    if (tradeDate.getTime() > Date.now()) throw new AppError(422, 'INVALID_TRADE_DATE', 'trade date is in the future');
}

/** Drop one trade from a candidate log, matched by id rather than by value. */
function withoutTrade(trades: readonly WithId<TradeDoc>[], tradeId: ObjectId): WithId<TradeDoc>[] {
    return trades.filter((trade) => !trade._id.equals(tradeId));
}

async function getTrade(
    userId: ObjectId,
    portfolioNumber: number,
    tradeId: ObjectId,
    session: ClientSession,
): Promise<WithId<TradeDoc>> {
    const trade = await collection().findOne({ _id: tradeId, userId, portfolioNumber }, { session });
    if (trade === null) throw new AppError(404, 'TRADE_NOT_FOUND', `trade ${tradeId.toHexString()} not found`);
    return trade;
}

function collection(): Collection<TradeDoc> {
    return getDb().collection<TradeDoc>('Trades');
}
