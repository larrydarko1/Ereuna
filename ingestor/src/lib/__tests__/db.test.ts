import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger.js', () => ({
    logger: { info: (): void => {}, warn: (): void => {}, error: (): void => {}, debug: (): void => {} },
}));

const state: { connectError: Error | null; closed: number; lastUri: string | null } = {
    connectError: null,
    closed: 0,
    lastUri: null,
};
const { config } = await import('@/lib/config.js');

/** The connection is module state, so each test gets an unopened module. */
let db: typeof import('@/lib/db.js');

vi.mock('mongodb', () => ({
    MongoClient: class {
        readonly uri: string;

        constructor(uri: string) {
            this.uri = uri;
            state.lastUri = uri;
        }
        connect(): Promise<void> {
            return state.connectError === null ? Promise.resolve() : Promise.reject(state.connectError);
        }
        db(name: string): { name: string; command: () => Promise<{ setName: string }> } {
            return { name, command: () => Promise.resolve({ setName: 'rs0' }) };
        }
        close(): Promise<void> {
            state.closed += 1;
            return Promise.resolve();
        }
    },
}));

beforeEach(async () => {
    state.connectError = null;
    state.closed = 0;
    state.lastUri = null;
    vi.resetModules();
    db = await import('@/lib/db.js');
});

describe('getDb', () => {
    it('refuses to hand out a database before the connection is open', () => {
        expect(() => db.getDb()).toThrow('DB not initialised');
    });

    it('hands back the database once connected', async () => {
        const connected = await db.connectDb();
        expect(db.getDb()).toBe(connected);
    });
});

describe('connectDb', () => {
    it('opens the configured uri and selects the configured database', async () => {
        await expect(db.connectDb()).resolves.toMatchObject({ name: config.mongo.db });
        expect(state.lastUri).toBe(config.mongo.uri);
    });

    it('rejects rather than leaving a loop with no ticker universe to read', async () => {
        state.connectError = new Error('server selection timed out');
        await expect(db.connectDb()).rejects.toThrow('server selection timed out');
        expect(() => db.getDb()).toThrow('DB not initialised');
    });
});

describe('closeDb', () => {
    it('closes an open client', async () => {
        await db.connectDb();
        await db.closeDb();
        expect(state.closed).toBe(1);
    });

    it('is a no-op when nothing was ever opened', async () => {
        await expect(db.closeDb()).resolves.toBeUndefined();
        expect(state.closed).toBe(0);
    });
});
