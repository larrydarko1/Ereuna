import type { MongoClientOptions } from 'mongodb';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { INDEXES } from '@ereuna/shared';

import { fakeDb, type DbStub } from '@/__tests__/support/mongo.js';

vi.mock('@/lib/logger.js', () => ({
    logger: { info: (): void => {}, warn: (): void => {}, error: (): void => {}, debug: (): void => {} },
}));

const state: {
    connectError: Error | null;
    closed: number;
    lastUri: string | null;
    lastOptions: MongoClientOptions | undefined;
    db: DbStub;
} = {
    connectError: null,
    closed: 0,
    lastUri: null,
    lastOptions: undefined,
    db: fakeDb(),
};
const { config } = await import('@/lib/config.js');

// The driver's own client, which the mock below replaces: a session from it runs
// an empty transaction without a server, because nothing reaches one until the
// first operation
const actual = await vi.importActual<typeof import('mongodb')>('mongodb');

/** The connection is module state, so each test gets an unopened module. */
let db: typeof import('@/lib/db.js');

// Partial: the Mongo double this suite seeds the client with mints real
// ObjectIds, so replacing the whole module would take that export away with it.
vi.mock('mongodb', async (importOriginal) => ({
    ...(await importOriginal<typeof import('mongodb')>()),
    MongoClient: class {
        readonly uri: string;

        constructor(uri: string, options?: MongoClientOptions) {
            this.uri = uri;
            state.lastUri = uri;
            state.lastOptions = options;
        }
        connect(): Promise<void> {
            return state.connectError === null ? Promise.resolve() : Promise.reject(state.connectError);
        }
        db(name: string): DbStub | { command: () => Promise<{ setName: string }> } {
            return name === 'admin' ? { command: () => Promise.resolve({ setName: 'rs0' }) } : state.db;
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
    state.lastOptions = undefined;
    state.db = fakeDb();
    vi.resetModules();
    db = await import('@/lib/db.js');
});

describe('getDb', () => {
    it('refuses to hand out a database before the connection is open', () => {
        expect(() => db.getDb()).toThrow('DB not initialised');
    });

    it('hands back the connected database', async () => {
        await db.connectDb();
        expect(db.getDb()).toBe(state.db);
    });
});

describe('connectDb', () => {
    it('opens the configured uri', async () => {
        await db.connectDb();
        expect(state.lastUri).toBe(config.mongo.uri);
    });

    it('waits out a replica set election before giving up on the primary', async () => {
        await db.connectDb();
        // MongoDB's docs put a typical election at up to 12 seconds
        expect(state.lastOptions?.serverSelectionTimeoutMS).toBeGreaterThan(12_000);
    });

    it('applies every index in the manifest before it resolves', async () => {
        await db.connectDb();
        const applied = INDEXES.map((spec) => spec.collection);
        for (const collection of new Set(applied)) expect(state.db.of(collection).createIndex).toHaveBeenCalled();
    });

    it('passes no index or command options for an index that declares none', async () => {
        await db.connectDb();
        const bare = INDEXES.find((spec) => spec.options === undefined);
        expect(bare).toBeDefined();
        expect(state.db.of(bare?.collection ?? '').createIndex).toHaveBeenCalledWith(
            expect.anything(),
            undefined,
            undefined,
        );
    });

    it('rejects rather than binding a port with no database behind it', async () => {
        state.connectError = new Error('server selection timed out');
        await expect(db.connectDb()).rejects.toThrow('server selection timed out');
        expect(() => db.getDb()).toThrow('DB not initialised');
    });

    it('rejects when an index could not be built — the API applies its own manifest at boot', async () => {
        state.db = fakeDb();
        state.db.of(INDEXES[0]?.collection ?? '').createIndex.mockRejectedValueOnce(new Error('duplicate key'));
        await expect(db.connectDb()).rejects.toThrow('duplicate key');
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

describe('inTransaction', () => {
    const sessions: import('mongodb').ClientSession[] = [];

    beforeEach(async () => {
        const client = new actual.MongoClient('mongodb://localhost:1');
        const real = client.startSession.bind(client);
        state.db = Object.assign(fakeDb(), {
            client: {
                startSession: () => {
                    const session = real();
                    sessions.push(session);
                    return session;
                },
            },
        });
        sessions.length = 0;
        await db.connectDb();
    });

    it('runs the work in a transaction and answers with what it returned', async () => {
        await expect(db.inTransaction((session) => Promise.resolve(session.inTransaction()))).resolves.toBe(true);
    });

    it('ends the session when the work succeeds', async () => {
        await db.inTransaction(() => Promise.resolve());
        expect(sessions.map((session) => session.hasEnded)).toEqual([true]);
    });

    it('passes the failure on, and still ends the session', async () => {
        await expect(db.inTransaction(() => Promise.reject(new Error('refused')))).rejects.toThrow('refused');
        expect(sessions.map((session) => session.hasEnded)).toEqual([true]);
    });
});
