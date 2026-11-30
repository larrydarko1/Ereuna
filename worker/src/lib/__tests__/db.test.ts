import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger.js', () => ({
    logger: { info: (): void => {}, warn: (): void => {}, error: (): void => {}, debug: (): void => {} },
}));

const state: {
    connectError: Error | null;
    connected: number;
    closed: number;
    lastUri: string | null;
    setName: string | undefined;
} = {
    connectError: null,
    connected: 0,
    closed: 0,
    lastUri: null,
    setName: 'rs0',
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
            state.connected += 1;
            return state.connectError === null ? Promise.resolve() : Promise.reject(state.connectError);
        }
        db(name: string): { name: string; command: () => Promise<{ setName?: string }> } {
            return {
                name,
                command: () => Promise.resolve(state.setName === undefined ? {} : { setName: state.setName }),
            };
        }
        close(): Promise<void> {
            state.closed += 1;
            return Promise.resolve();
        }
    },
}));

beforeEach(async () => {
    state.connectError = null;
    state.connected = 0;
    state.closed = 0;
    state.lastUri = null;
    state.setName = 'rs0';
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

    it('rejects rather than starting half-connected — there would be nowhere to put a candle', async () => {
        state.connectError = new Error('server selection timed out');
        await expect(db.connectDb()).rejects.toThrow('server selection timed out');
        expect(() => db.getDb()).toThrow('DB not initialised');
    });
});

describe('connectDb on a standalone server', () => {
    it('refuses it: the backup needs the oplog only a replica set keeps', async () => {
        state.setName = undefined;
        await expect(db.connectDb()).rejects.toThrow('MongoDB is running as a standalone server');
        expect(() => db.getDb()).toThrow('DB not initialised');
    });

    it('closes the client it opened before refusing', async () => {
        state.setName = undefined;
        await expect(db.connectDb()).rejects.toThrow('standalone');
        expect(state.closed).toBe(1);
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
