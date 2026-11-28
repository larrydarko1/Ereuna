import type { RequestHandler } from 'express';
import pino from 'pino';
import { register } from 'prom-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { asUser, json, serve, type Harness } from '@/__tests__/support/http.js';
import { clientErrorsRouter } from '@/routes/client-error/index.js';

const USER = '507f1f77bcf86cd799439011';
const NOTE = {
    message: 'x is undefined',
    stack: 'TypeError: x is undefined\n    at a.js:1:1',
    where: 'vue',
    path: '/charts/AAPL',
};

let logged: string[];
let harness: Harness;

/** A real logger that keeps its lines, so a test reads what the route wrote. */
const recordingLogger: RequestHandler = (req, _res, next) => {
    req.log = pino({ level: 'error' }, { write: (line: string) => logged.push(line) });
    next();
};

async function countOf(where: string): Promise<number> {
    const metric = await register.getSingleMetric('client_errors_total')?.get();
    return metric?.values.find((value) => value.labels['where'] === where)?.value ?? 0;
}

beforeEach(async () => {
    logged = [];
    harness = await serve((app) => app.use('/api/client-errors', recordingLogger, asUser(USER), clientErrorsRouter));
});

afterEach(async () => {
    await harness.close();
});

describe('POST /api/client-errors', () => {
    it('logs the crash at error, with who and where, and answers 204 with no body', async () => {
        const response = await harness.call('/api/client-errors', json({ ...NOTE, release: '2026.11.0' }));

        expect(response.status).toBe(204);
        expect(response.text).toBe('');
        expect(logged.map((line): unknown => JSON.parse(line))).toEqual([
            expect.objectContaining({
                level: 50,
                msg: 'Browser crash',
                op: 'client-error',
                where: 'vue',
                path: '/charts/AAPL',
                release: '2026.11.0',
                userId: USER,
                crash: { message: NOTE.message, stack: NOTE.stack },
            }),
        ]);
    });

    it('counts each note by where it was caught', async () => {
        const before = await countOf('promise');
        await harness.call('/api/client-errors', json({ ...NOTE, where: 'promise' }));

        expect(await countOf('promise')).toBe(before + 1);
    });

    it.each([
        ['a key the schema does not declare', { ...NOTE, formValues: 'secret' }],
        ['a message past 500 characters', { ...NOTE, message: 'x'.repeat(501) }],
        ['a source it does not know', { ...NOTE, where: 'worker' }],
        ['a full URL in place of a path', { ...NOTE, path: 'https://ereuna.example/charts?token=abc' }],
    ])('refuses %s without logging it', async (_case, body) => {
        const response = await harness.call('/api/client-errors', json(body));

        expect(response.status).toBe(422);
        expect(logged).toEqual([]);
    });
});
