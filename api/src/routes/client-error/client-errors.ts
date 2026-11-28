/**
 * Crash notes from the browser — mounted at /api/client-errors (no authentication)
 * POST   /api/client-errors   — log a crash the frontend caught in itself
 * A browser keeps no log anyone can read later, so the frontend hands each crash
 * to its own API, which logs it beside the server's errors. Failed API calls are
 * never sent: the server logged those already, with their request id.
 * The schema caps every field and the report tier allows ten notes a minute, so a
 * flood of notes costs no more than the same flood at any other route.
 */
import { Router } from 'express';

import { clientErrorBody } from '@ereuna/shared';

import { countClientError } from '@/lib/metrics.js';
import type { AuthRequest } from '@/middleware/auth.js';
import { validated } from '@/middleware/validate.js';

export const router = Router();

router.post(
    '/',
    ...validated({ body: clientErrorBody }, (req, res): void => {
        const { message, stack, where, path, release } = req.body;
        const { userId } = req as AuthRequest;
        req.log.error({ op: 'client-error', where, path, release, userId, crash: { message, stack } }, 'Browser crash');
        countClientError(where);
        res.status(204).end();
    }),
);
