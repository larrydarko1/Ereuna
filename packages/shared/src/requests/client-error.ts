/**
 * Request schema for /api/client-errors: a crash note the browser sends about
 * itself. See requests/identity.ts for how the API and the frontend share them.
 * The route takes writes from anyone on the internet, so every field is capped.
 */
import { z } from 'zod';

/** Where the browser caught it: a Vue component, a `window` error, or a promise nobody awaited. */
export const CRASH_SOURCES = ['vue', 'window', 'promise'] as const;

/** POST /client-errors */
export const clientErrorBody = z.object({
    message: z.string().max(500),
    stack: z.string().max(4000).optional(),
    where: z.enum(CRASH_SOURCES),
    // The pathname only: a query string can carry tokens and search terms
    path: z.string().max(200).startsWith('/'),
    release: z.string().max(40).optional(),
});
