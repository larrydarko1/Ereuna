/**
 * portfolio-write — one change to a portfolio, made as a transaction.
 *
 * Owns: running a write path in a transaction, creating the slot on first use,
 * the version every write bumps, and refusing a write that waited too long.
 * Does NOT own: what a write changes (portfolio-trades.ts, portfolio-crud.ts),
 * replaying the log (portfolio-rebuild.ts).
 */
import { MongoServerError, type ClientSession, type ObjectId, type WithId } from 'mongodb';

import type { PortfolioDoc } from '@ereuna/shared';

import { AppError } from '@/lib/app-error.js';
import { getDb, inTransaction } from '@/lib/db.js';
import { DEFAULT_LEVERAGE } from '@/utils/portfolio-replay.js';

export type PortfolioWrite = { session: ClientSession; portfolio: WithId<PortfolioDoc> };

// How long a write waits for another one on the same portfolio before it gives up
const BUSY_AFTER_MS = 5_000;

const WRITE_CONFLICT = 112;

/**
 * Run `work` against the slot, in one transaction, creating the slot on first
 * use. The slot's version is bumped before `work` runs. MongoDB fails the second
 * of two transactions that write one document, so two saves at once cannot both
 * check the log as it was before either: the driver runs the second again on
 * the log the first left, and it is refused there if it no longer fits. Bumping
 * first is what makes the second find out before it does any work.
 */
export async function writePortfolio<T>(
    userId: ObjectId,
    number: number,
    work: (write: PortfolioWrite) => Promise<T>,
): Promise<T> {
    return runPortfolioTransaction(async (session) =>
        work({ session, portfolio: await claimPortfolio(userId, number, session) }),
    );
}

/**
 * Run `work` in one transaction on a portfolio, the slot's own document among
 * its writes. The driver runs `work` again each time it collides with another
 * write; one still colliding five seconds after it started is refused as busy,
 * which the dialog shows so the save can be tried again. Any other failure the
 * driver retries is left to its own limit.
 */
export async function runPortfolioTransaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T> {
    const deadline = Date.now() + BUSY_AFTER_MS;
    let lastFailure: unknown = null;

    return inTransaction(async (session) => {
        if (isWriteConflict(lastFailure) && Date.now() > deadline) {
            throw new AppError(409, 'PORTFOLIO_BUSY', `another write held the portfolio for ${BUSY_AFTER_MS} ms`);
        }
        try {
            return await work(session);
        } catch (err: unknown) {
            lastFailure = err;
            throw err;
        }
    });
}

function isWriteConflict(err: unknown): boolean {
    return err instanceof MongoServerError && err.code === WRITE_CONFLICT;
}

/** The slot as this write found it, version bumped, created when it did not exist. */
async function claimPortfolio(userId: ObjectId, number: number, session: ClientSession): Promise<WithId<PortfolioDoc>> {
    const now = new Date();
    const doc = await getDb()
        .collection<PortfolioDoc>('Portfolios')
        .findOneAndUpdate(
            { userId, number },
            {
                $setOnInsert: {
                    userId,
                    number,
                    cash: 0,
                    baseValue: 0,
                    leverage: DEFAULT_LEVERAGE,
                    defaultCommission: 0,
                    benchmarks: [],
                    stats: null,
                    valueHistory: [],
                    createdAt: now,
                    updatedAt: now,
                },
                $inc: { version: 1 },
            },
            { upsert: true, returnDocument: 'after', session },
        );

    if (doc === null) throw new AppError(404, 'PORTFOLIO_NOT_FOUND', `portfolio ${number} could not be opened`);
    return doc;
}
