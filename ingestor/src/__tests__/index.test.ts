import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('dotenv/config', () => ({}));
vi.mock('@/lib/config.js', () => ({
    config: { probe: { port: 9092, token: undefined }, pollIntervalMs: 10_000, shutdownTimeoutMs: 300 },
}));
/**
 * The entry point runs on import: it connects, starts the probes, enters the
 * session loop and installs the signal handlers. So each test re-imports it and
 * asserts on what that import did.
 */
const calls: string[] = [];

vi.mock('@/lib/redis.js', () => ({
    closeRedis: () => {
        calls.push('closeRedis');
        return Promise.resolve();
    },
}));
vi.mock('@ereuna/shared/service/probes', () => ({
    startProbeServer: () => {
        calls.push('startProbeServer');
        return {
            close: (): void => {
                calls.push('closeProbes');
            },
        };
    },
}));
const logged: { errors: unknown[]; fatal: unknown[]; warnings: unknown[] } = {
    errors: [],
    fatal: [],
    warnings: [],
};
vi.mock('@/lib/logger.js', () => ({
    logger: {
        error: (payload: unknown): void => {
            logged.errors.push(payload);
        },
        fatal: (payload: unknown): void => {
            logged.fatal.push(payload);
        },
        warn: (payload: unknown): void => {
            logged.warnings.push(payload);
        },
        info: (): void => {},
        debug: (): void => {},
    },
}));
const state: {
    connectError: Error | null;
    holidays: string[];
    isHoliday: boolean;
    open: boolean;
    universe: string[];
    sessions: number;
    holdSession: boolean;
} = {
    connectError: null,
    holidays: [],
    isHoliday: false,
    open: true,
    universe: ['AAPL'],
    sessions: 0,
    holdSession: false,
};
vi.mock('@/lib/db.js', () => ({
    connectDb: () => {
        calls.push('connectDb');
        return state.connectError === null ? Promise.resolve() : Promise.reject(state.connectError);
    },
    closeDb: () => {
        calls.push('closeDb');
        return Promise.resolve();
    },
}));
vi.mock('@/ingest/calendar.js', () => ({
    getHolidays: () => {
        calls.push('getHolidays');
        return Promise.resolve(state.holidays);
    },
    isHoliday: () => state.isHoliday,
    isMarketHours: () => state.open,
}));
vi.mock('@/ingest/universe.js', () => ({
    loadUniverse: () => {
        calls.push('loadUniverse');
        return Promise.resolve(state.universe);
    },
}));
/** A session the test ends by hand, standing in for one still unsubscribing upstream. */
const held: { end: (() => void) | null; shouldStop: (() => boolean) | null } = { end: null, shouldStop: null };
vi.mock('@/ingest/tiingo.js', () => ({
    runSession: (_symbols: readonly string[], shouldStop: () => boolean) => {
        calls.push('runSession');
        state.sessions += 1;
        if (!state.holdSession) return Promise.resolve();
        held.shouldStop = shouldStop;
        return new Promise<void>((resolve) => {
            held.end = (): void => {
                calls.push('sessionEnded');
                resolve();
            };
        });
    },
}));

/**
 * `process.exit` is stubbed for the whole file rather than per test: the
 * shutdown chain settles a tick after the signal, and restoring the spy between
 * tests would leave a late `.then(exit)` landing on the real one.
 */
const exit = vi.spyOn(process, 'exit').mockImplementation(() => {
    // process.exit is typed `never` because it ends the process; a stub that records the call and
    // returns cannot satisfy that without a cast, and throwing instead would reject the shutdown under test
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the stub must return so shutdown() can finish
    return undefined as never;
});

/** Import the entry point and let it reach its first loop iteration. */
async function boot(): Promise<void> {
    vi.resetModules();
    await import('@/index.js');
    await vi.waitFor(() => expect(calls).toContain('getHolidays'));
}

beforeAll(() => {
    exit.mockClear();
});

afterAll(() => {
    exit.mockRestore();
});

beforeEach(() => {
    calls.length = 0;
    logged.errors = [];
    logged.fatal = [];
    logged.warnings = [];
    state.connectError = null;
    state.holidays = [];
    state.isHoliday = false;
    state.open = true;
    state.universe = ['AAPL'];
    state.sessions = 0;
    state.holdSession = false;
    held.end = null;
    held.shouldStop = null;
    exit.mockClear();
});

// The loop runs until it is told to stop, so every test has to stop it. The
// wait is a poll rather than an assertion: a teardown is not a test, and
// `expect` outside one reports its failure against whichever test ran last.
afterEach(async () => {
    process.emit('SIGTERM');
    await vi.waitFor(() => {
        if (exit.mock.calls.length === 0) throw new Error('the ingestor has not shut down');
    });
    process.removeAllListeners('SIGTERM');
    process.removeAllListeners('SIGINT');
});

describe('startup', () => {
    it('serves probes before it connects, so a slow database is not mistaken for a dead process', async () => {
        await boot();
        expect(calls[0]).toBe('startProbeServer');
        expect(calls.indexOf('startProbeServer')).toBeLessThan(calls.indexOf('connectDb'));
    });

    it('connects before it opens a session', async () => {
        await boot();
        expect(calls.indexOf('connectDb')).toBeLessThan(calls.indexOf('getHolidays'));
    });

    it('kills the process with a reason when the database is unreachable', async () => {
        state.connectError = new Error('server selection timed out');
        vi.resetModules();
        await import('@/index.js');
        await vi.waitFor(() => expect(logged.fatal).toHaveLength(1));
        expect(exit).toHaveBeenCalledWith(1);
    });
});

describe('the session loop', () => {
    it('loads the universe fresh and runs a session while the market is open', async () => {
        await boot();
        await vi.waitFor(() => expect(state.sessions).toBeGreaterThan(0));
        expect(calls).toContain('loadUniverse');
    });

    it('checks the holiday calendar before it does anything expensive', async () => {
        await boot();
        await vi.waitFor(() => expect(calls).toContain('getHolidays'));
        expect(calls.indexOf('getHolidays')).toBeLessThan(calls.indexOf('loadUniverse'));
    });

    it('does not read the universe on a holiday', async () => {
        state.isHoliday = true;
        await boot();
        await vi.waitFor(() => expect(calls).toContain('getHolidays'));
        expect(calls).not.toContain('loadUniverse');
    });

    it('does not open a session outside market hours', async () => {
        state.open = false;
        await boot();
        await vi.waitFor(() => expect(calls).toContain('getHolidays'));
        expect(calls).not.toContain('runSession');
    });

    it('waits rather than subscribing to nothing when the universe is empty', async () => {
        state.universe = [];
        await boot();
        await vi.waitFor(() => expect(logged.warnings).toHaveLength(1));
        expect(calls).not.toContain('runSession');
    });
});

describe('shutdown', () => {
    it.each(['SIGTERM', 'SIGINT'] as const)('closes the connections and exits on %s', async (signal) => {
        await boot();
        calls.length = 0;

        process.emit(signal);
        await vi.waitFor(() => expect(calls).toContain('closeRedis'));

        expect(calls).toContain('closeProbes');
        expect(calls).toContain('closeDb');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    });

    it('lets an open session unsubscribe before it closes the connections and exits', async () => {
        state.holdSession = true;
        await boot();
        await vi.waitFor(() => expect(held.end).not.toBeNull());

        process.emit('SIGTERM');
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(held.shouldStop?.()).toBe(true);
        expect(calls).not.toContain('closeDb');
        expect(exit).not.toHaveBeenCalled();

        held.end?.();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(calls.indexOf('sessionEnded')).toBeLessThan(calls.indexOf('closeDb'));
    });

    it('shuts down once however many signals arrive while the session ends', async () => {
        state.holdSession = true;
        await boot();
        await vi.waitFor(() => expect(held.end).not.toBeNull());

        process.emit('SIGINT');
        process.emit('SIGINT');
        held.end?.();
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
        expect(calls.filter((call) => call === 'closeDb')).toHaveLength(1);
    });

    it('does not wait out the poll interval when stopped between sessions', async () => {
        state.open = false;
        await boot();
        await vi.waitFor(() => expect(calls).toContain('getHolidays'));

        process.emit('SIGTERM');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0), { timeout: 500 });
    });

    it('exits with a failure when the session outlasts the shutdown deadline', async () => {
        state.holdSession = true;
        await boot();
        await vi.waitFor(() => expect(held.end).not.toBeNull());

        process.emit('SIGTERM');
        await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(1));
        expect(logged.errors).toHaveLength(1);
        expect(calls).toContain('closeDb');
    });
});
