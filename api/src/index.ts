/**
 * Entry point for the Ereuna API server.
 * Startup sequence:
 *  1. Load environment variables — must precede any module that reads config.
 *  2. Register middleware, in this order (order is load-bearing):
 *       helmet       — secure response headers
 *       requestId    — correlation id + request-scoped logger; before anything
 *                      that can fail, so every error, a body that would not
 *                      parse included, reaches the error handler with an id
 *                      and somewhere to log
 *       metrics      — times every request to its finish, refusals included
 *       cors         — the single allowed frontend origin
 *       json         — body parsing, with an explicit size cap
 *       cookieParser — the httpOnly refresh cookie
 *       sanitizer    — refuses $-prefixed, dotted and prototype keys in body and query
 *       optionalAuth — resolves the token BEFORE the limiters, so they key by user
 *       rate limits  — applied per route group below
 *  3. Connect to MongoDB and apply the index manifest.
 *  4. Attach the Socket.IO gateway to the same HTTP server — one port, not two.
 *  5. Bind the port only once the database and the gateway are up.
 */
import 'dotenv/config';
import { createServer } from 'http';

import cookieParser from 'cookie-parser';
import cors from 'cors';
import express from 'express';
import helmet from 'helmet';

import { closeSocket, initSocket } from '@/gateway/index.js';
import { AppError } from '@/lib/app-error.js';
import { config } from '@/lib/config.js';
import { closeDb, connectDb, getDb } from '@/lib/db.js';
import { logger } from '@/lib/logger.js';
import { initMetrics, metricsEndpoint, metricsMiddleware } from '@/lib/metrics.js';
import { assetLimiter, relaxedLimiter, reportLimiter, standardLimiter, strictLimiter } from '@/lib/rate-limiters.js';
import { closeRedis } from '@/lib/redis.js';
import { optionalAuth, requireAuth } from '@/middleware/auth.js';
import { errorHandler } from '@/middleware/error-handler.js';
import { requestId } from '@/middleware/request-id.js';
import { sanitizeRequest } from '@/middleware/sanitizer.js';
import { logosRouter } from '@/routes/asset/index.js';
import { chartsRouter } from '@/routes/chart/index.js';
import { clientErrorsRouter } from '@/routes/client-error/index.js';
import { accountRouter, authRouter, preferencesRouter } from '@/routes/identity/index.js';
import { marketRouter } from '@/routes/market/index.js';
import { notesRouter } from '@/routes/note/index.js';
import { portfoliosRouter, tradesRouter } from '@/routes/portfolio/index.js';
import { screenersRouter } from '@/routes/screener/index.js';
import { watchlistsRouter } from '@/routes/watchlist/index.js';

const app = express();
const server = createServer(app);

initMetrics();

/** A numeric hop count, never `true` — otherwise a client can spoof
 *  X-Forwarded-For and defeat every req.ip-keyed control. */
app.set('trust proxy', config.trustProxyHops);

/**
 * Protocol-attack timeouts. Both are set explicitly because the runtime
 * defaults have moved across Node majors, and `0` means "never time out".
 * 60 s of headers is what defeats slowloris; no legitimate client needs longer.
 */
server.headersTimeout = 60_000;
server.requestTimeout = 120_000;

app.use(
    helmet({
        contentSecurityPolicy: {
            directives: {
                defaultSrc: ["'self'"],
                // No third-party scripts. No unsafe-inline, no eval.
                scriptSrc: ["'self'"],
                // Vue's dynamic :style bindings render as inline style
                // attributes, which a nonce or hash cannot cover. Scoped to
                // styles only — inline styles cannot execute JavaScript.
                styleSrc: ["'self'", "'unsafe-inline'"],
                imgSrc: ["'self'", 'data:', 'blob:'],
                connectSrc: ["'self'", config.corsOrigin],
                frameSrc: ["'none'"],
                fontSrc: ["'self'"],
                objectSrc: ["'none'"],
                frameAncestors: ["'none'"],
                baseUri: ["'self'"],
                formAction: ["'self'"],
            },
        },
        frameguard: { action: 'deny' },
        referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
        noSniff: true,
        strictTransportSecurity: {
            maxAge: 31_536_000, // 1 year
            includeSubDomains: true,
            // Written explicitly rather than omitted: preload is hard to
            // reverse and forces HTTPS on every future subdomain, so switching
            // it on should be a reviewable one-line diff.
            preload: false,
        },
    }),
);

// helmet has no Permissions-Policy support — set it directly.
app.use((_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');
    next();
});

app.use(requestId);
app.use(metricsMiddleware());
app.use(cors({ origin: config.corsOrigin, credentials: true }));
app.use(express.json({ limit: '1mb' }));
app.use(cookieParser());
app.use(sanitizeRequest);
app.use(optionalAuth);

app.use('/api/auth', strictLimiter, authRouter);
app.use('/api/account', standardLimiter, requireAuth, accountRouter);
app.use('/api/preferences', standardLimiter, requireAuth, preferencesRouter);
app.use('/api/screeners', relaxedLimiter, requireAuth, screenersRouter);
app.use('/api/watchlists', standardLimiter, requireAuth, watchlistsRouter);
app.use('/api/portfolios/:number/trades', standardLimiter, requireAuth, tradesRouter);
app.use('/api/portfolios', standardLimiter, requireAuth, portfoliosRouter);
app.use('/api/charts', relaxedLimiter, requireAuth, chartsRouter);
app.use('/api/notes', standardLimiter, requireAuth, notesRouter);
app.use('/api/market', relaxedLimiter, requireAuth, marketRouter);

// The two unauthenticated route groups. An `<img src>` cannot carry a token
// (see routes/asset/logos.ts for what stands in for auth there), and a page
// can crash before anyone signs in.
app.use('/api/logos', assetLimiter, logosRouter);
app.use('/api/client-errors', reportLimiter, clientErrorsRouter);

// Not rate-limited, like the probes: a scraper polls on a fixed interval. The
// token is required in production; a wrong one is a 404, so a caller without
// it learns nothing about whether metrics are served here
app.get(
    '/metrics',
    (req: express.Request, _res: express.Response, next: express.NextFunction) => {
        if (config.metricsToken !== '' && req.headers.authorization !== `Bearer ${config.metricsToken}`) {
            next(new AppError(404, 'NOT_FOUND', 'Metrics scrape without the bearer token'));
            return;
        }
        next();
    },
    metricsEndpoint,
);

app.get('/healthz', async (_req: express.Request, res: express.Response) => {
    try {
        // Bounded, so a hung Mongo answers the probe with a 503 before kubelet gives up on it
        await getDb().command({ ping: 1 }, { signal: AbortSignal.timeout(5000) });
        res.json({ ok: true });
    } catch {
        // A kubelet probe, not a client-facing error — a bare ok/503, no AppError.
        // eslint-disable-next-line no-restricted-syntax -- the probe contract is a status code, and nothing localises it
        res.status(503).json({ ok: false });
    }
});

app.get('/livez', (_req: express.Request, res: express.Response) => {
    res.json({ ok: true });
});

// Must be registered after every route: Express finds it by its 4-arg signature.
app.use(errorHandler);

/**
 * Startup is all-or-nothing. A half-booted server that accepts requests with no
 * database behind it fails every one of them with a 500 that says nothing about
 * the cause, so a failure here kills the process with a logged reason instead.
 * One chained statement rather than a `const` nothing reads: the binding made
 * this look like state, which has to sort above the middleware and the route
 * table, when what it actually is is the last side effect in the file.
 */
connectDb()
    .then(() => initSocket(server))
    .then(() => {
        server.listen(config.port, () => logger.info({ port: config.port }, 'API listening'));
    })
    .catch((err: unknown) => {
        logger.fatal({ err }, 'API startup failed');
        process.exit(1);
    });

/**
 * Graceful shutdown: close the gateway first, then stop accepting connections,
 * then close Mongo and Redis so in-flight queries drain rather than being
 * severed mid-write.
 * The gateway goes first because `server.close` waits for open connections to
 * end, and a WebSocket never ends on its own — leaving it until afterwards is a
 * shutdown that hangs until the platform loses patience and sends SIGKILL.
 * `io.close()` takes the HTTP server with it, so the `server.close` below is
 * only load-bearing when the gateway never came up in the first place.
 */
for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.on(signal, () => {
        logger.info({ signal }, 'Shutting down');
        closeSocket()
            .catch((err: unknown) => logger.error({ err }, 'Gateway shutdown failed'))
            .then(() => {
                server.close(() => {
                    Promise.allSettled([closeDb(), closeRedis()])
                        .then(() => process.exit(0))
                        .catch(() => process.exit(1));
                });
            })
            .catch(() => process.exit(1));
    });
}
