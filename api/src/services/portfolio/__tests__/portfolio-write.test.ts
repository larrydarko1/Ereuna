import { ObjectId, type ClientSession } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { fakeDb, unconnectedSession, type DbStub } from '@/__tests__/support/mongo.js';
import { recordAt } from '@/__tests__/support/values.js';
import { AppError } from '@/lib/app-error.js';

const db: { current: DbStub; session: ClientSession; transactions: number } = {
    current: fakeDb(),
    session: unconnectedSession(),
    transactions: 0,
};
vi.mock('@/lib/db.js', () => ({
    getDb: () => db.current,
    inTransaction: <T>(work: (session: ClientSession) => Promise<T>) => {
        db.transactions += 1;
        return work(db.session);
    },
}));

const { writePortfolio } = await import('@/services/portfolio/portfolio-write.js');
const { DEFAULT_LEVERAGE } = await import('@/utils/portfolio-replay.js');

const USER_ID = new ObjectId('507f1f77bcf86cd799439011');
const SLOT = { _id: new ObjectId(), userId: USER_ID, number: 0, leverage: 1, version: 3 };

const claim = (): unknown[] => db.current.of('Portfolios').writes[0]?.args ?? [];

beforeEach(() => {
    db.current = fakeDb({ Portfolios: [SLOT] });
    db.transactions = 0;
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
