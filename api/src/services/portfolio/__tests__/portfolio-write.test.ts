import { MongoError, MongoServerError, ObjectId, type ClientSession } from 'mongodb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDb, unconnectedSession, type DbStub } from '@/__tests__/support/mongo.js';
import { recordAt } from '@/__tests__/support/values.js';
import { AppError } from '@/lib/app-error.js';

const db: { current: DbStub; session: ClientSession; transactions: number } = {
    current: fakeDb(),
    session: unconnectedSession(),
    transactions: 0,
};
// Retries the way the driver's withTransaction does: the whole callback again,
// for as long as it fails with an error labelled transient
vi.mock('@/lib/db.js', () => ({
    getDb: () => db.current,
    inTransaction: async <T>(work: (session: ClientSession) => Promise<T>): Promise<T> => {
        db.transactions += 1;
        for (;;) {
            try {
                return await work(db.session);
            } catch (err: unknown) {
                if (!(err instanceof MongoError) || !err.hasErrorLabel('TransientTransactionError')) throw err;
            }
        }
    },
}));

const { runPortfolioTransaction, writePortfolio } = await import('@/services/portfolio/portfolio-write.js');
const { DEFAULT_LEVERAGE } = await import('@/utils/portfolio-replay.js');

const USER_ID = new ObjectId('507f1f77bcf86cd799439011');
const SLOT = { _id: new ObjectId(), userId: USER_ID, number: 0, leverage: 1, version: 3 };

const claim = (): unknown[] => db.current.of('Portfolios').writes[0]?.args ?? [];

/** What a write in a transaction fails with while another holds the document, as seen on 9.0.4. */
function writeConflict(): MongoServerError {
    const conflict = new MongoServerError({ code: 112, codeName: 'WriteConflict', errmsg: 'Write conflict' });
    conflict.addErrorLabel('TransientTransactionError');
    return conflict;
}

/** Work that fails each attempt with `failures` in turn, moving the clock `stepMs` each time, then succeeds. */
function collidingWork(failures: Error[], stepMs: number): () => Promise<string> {
    const queue = [...failures];
    return () => {
        vi.setSystemTime(Date.now() + stepMs);
        const failure = queue.shift();
        return failure === undefined ? Promise.resolve('saved') : Promise.reject(failure);
    };
}

beforeEach(() => {
    db.current = fakeDb({ Portfolios: [SLOT] });
    db.transactions = 0;
    vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
    vi.useRealTimers();
});

describe('writePortfolio', () => {
    it('runs the work once, in one transaction, with the slot it claimed', async () => {
        const seen: unknown[] = [];
        await writePortfolio(USER_ID, 0, ({ session, portfolio }) => {
            seen.push(session, portfolio);
            return Promise.resolve();
        });

        expect(db.transactions).toBe(1);
        expect(seen).toEqual([db.session, SLOT]);
    });

    it('bumps the version before the work, so a second write at once collides on it', async () => {
        await writePortfolio(USER_ID, 0, () => {
            expect(db.current.of('Portfolios').writes.map((write) => write.method)).toEqual(['findOneAndUpdate']);
            return Promise.resolve();
        });

        const [filter, update, options] = claim();
        expect(filter).toEqual({ userId: USER_ID, number: 0 });
        expect(recordAt(update, '$inc')).toEqual({ version: 1 });
        expect(options).toEqual({ upsert: true, returnDocument: 'after', session: db.session });
    });

    it('creates the slot on first use, so a first deposit needs no separate create step', async () => {
        await writePortfolio(USER_ID, 0, () => Promise.resolve());
        expect(recordAt(claim()[1], '$setOnInsert')).toMatchObject({
            cash: 0,
            baseValue: 0,
            leverage: DEFAULT_LEVERAGE,
        });
    });

    it('sets nothing but the version on a slot that already exists', async () => {
        await writePortfolio(USER_ID, 0, () => Promise.resolve());
        expect(Object.keys(recordAt(claim(), 1))).toEqual(['$setOnInsert', '$inc']);
    });

    it('answers with what the work returned', async () => {
        await expect(writePortfolio(USER_ID, 0, () => Promise.resolve(42))).resolves.toBe(42);
    });

    it('throws when the upsert somehow returns nothing, before any work', async () => {
        db.current.of('Portfolios').results.findOneAndUpdate = null;
        const work = vi.fn(() => Promise.resolve());

        await expect(writePortfolio(USER_ID, 0, work)).rejects.toThrow(AppError);
        expect(work).not.toHaveBeenCalled();
    });
});

describe('runPortfolioTransaction', () => {
    it('runs a write that collided again, and saves it once the other has finished', async () => {
        const work = collidingWork([writeConflict(), writeConflict()], 1_000);
        await expect(runPortfolioTransaction(work)).resolves.toBe('saved');
    });

    it('refuses as busy a write still colliding with another five seconds on', async () => {
        const work = collidingWork(Array.from({ length: 10 }, writeConflict), 2_000);
        await expect(runPortfolioTransaction(work)).rejects.toMatchObject({ status: 409, code: 'PORTFOLIO_BUSY' });
    });

    it('waits for the whole five seconds before it calls a write busy', async () => {
        const work = collidingWork(Array.from({ length: 4 }, writeConflict), 1_200);
        await expect(runPortfolioTransaction(work)).resolves.toBe('saved');
    });

    it('leaves any other failure the driver retries to the driver, however long it takes', async () => {
        const unreachable = new MongoError('connection reset');
        unreachable.addErrorLabel('TransientTransactionError');
        const work = collidingWork([unreachable, unreachable, unreachable], 3_000);
        await expect(runPortfolioTransaction(work)).resolves.toBe('saved');
    });

    it('passes on a failure the driver does not retry, as it was', async () => {
        const refused = new AppError(422, 'INSUFFICIENT_BUYING_POWER', 'short');
        await expect(runPortfolioTransaction(collidingWork([refused], 0))).rejects.toBe(refused);
    });
});
