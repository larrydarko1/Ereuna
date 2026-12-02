/**
 * API error codes — the contract between the Ereuna API and the frontend.
 * The API sends a stable, machine-readable `code` on the wire and never
 * user-facing English; the human `message` stays server-side for logs. The
 * frontend maps each code to a localised string via its `errors.*` i18n
 * namespace, so adding a code here requires a translation in every locale.
 * Codes are thrown from the API via `AppError` (api/src/lib/app-error.ts),
 * except `VALIDATION_FAILED` (validate middleware), `RATE_LIMITED` (rate
 * limiter), and `MALFORMED_REQUEST` / `REQUEST_TOO_LARGE` (the error handler,
 * for a body the JSON parser refused), which are emitted directly but are still
 * part of this contract.
 * One code means one HTTP status. The first throw of a code fixes its status;
 * a case that deserves a different status deserves a different code.
 */
import { z } from 'zod';

export type ErrorCode = (typeof ERROR_CODES)[number];

/**
 * @public — production imports the `ErrorCode` type and `isErrorCode`, never the
 * array, so the value looks test-only. It is the contract itself:
 * the error-handling gate parses this exact declaration as the single source of
 * truth, and holds every code to a throw site in the API and to an `errors.*`
 * entry in all 18 locales. Unexporting it would leave that contract unenforced.
 */
export const ERROR_CODES = [
    // Infrastructure
    'VALIDATION_FAILED',
    'RATE_LIMITED',
    'INTERNAL',
    'NOT_FOUND',
    'FORBIDDEN',
    'MALFORMED_REQUEST',
    'REQUEST_TOO_LARGE',

    // Authentication
    'MISSING_TOKEN',
    'INVALID_TOKEN',
    'INVALID_TOKEN_TYPE',
    'NO_REFRESH_TOKEN',
    'INVALID_REFRESH_TOKEN',
    'REFRESH_TOKEN_EXPIRED',
    'INVALID_CREDENTIALS',
    'INCORRECT_PASSWORD',
    'USERNAME_TAKEN',
    'USER_NOT_FOUND',

    // Two-factor authentication
    'TWO_FA_TOKEN_INVALID',
    'TWO_FA_ALREADY_ENABLED',
    'TWO_FA_NOT_ENABLED',
    'TWO_FA_NOT_PENDING',
    'INVALID_TWO_FA_CODE',
    'INVALID_RECOVERY_CODE',
    'PASSWORD_RESET_NOT_ALLOWED',

    // Screeners
    'SCREENER_NOT_FOUND',
    'SCREENER_NAME_TAKEN',
    'SCREENER_LIMIT_REACHED',
    'UNKNOWN_SCREENER_FILTER',
    'FILTER_RANGE_INVALID',
    'FILTER_BOUND_UNAVAILABLE',
    'INVALID_FILTER_OPTION',

    // Watchlists
    'WATCHLIST_NOT_FOUND',
    'WATCHLIST_NAME_TAKEN',
    'WATCHLIST_LIMIT_REACHED',
    'WATCHLIST_TICKER_EXISTS',
    'WATCHLIST_TICKER_NOT_FOUND',
    'WATCHLIST_FULL',

    // Portfolio
    'PORTFOLIO_NOT_FOUND',
    'TRADE_NOT_FOUND',
    'INSUFFICIENT_BUYING_POWER',
    'INSUFFICIENT_SHARES',
    'POSITION_SIDE_CONFLICT',
    'INVALID_TRADE_DATE',
    'BENCHMARK_LIMIT_REACHED',
    'TRADE_LIMIT_REACHED',
    'POSITION_LIMIT_REACHED',
    'PORTFOLIO_BUSY',

    // Notes
    'NOTE_NOT_FOUND',
    'NOTE_LIMIT_REACHED',

    // Market data
    'ASSET_NOT_FOUND',
] as const;

/**
 * The body of every answer the API refuses with, whoever sends it: the error
 * handler, the validator, the limiter or a route. Both test suites hold error
 * answers to it, so a code missing from the list fails a test, whether an API
 * route sends it or a frontend mock invents it.
 */
export const errorBodySchema = z.object({
    error: z.enum(ERROR_CODES, { error: (issue): string => `${JSON.stringify(issue.input)} is not in ERROR_CODES` }),
    params: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
    errors: z.array(z.object({ field: z.string(), message: z.string() })).optional(),
});

/** Runtime guard — true when `value` is a known error code. */
export function isErrorCode(value: unknown): value is ErrorCode {
    return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}
