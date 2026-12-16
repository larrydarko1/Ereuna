/**
 * auth — everything that establishes or ends a session.
 * Three concerns behind one barrel: `auth-tokens` issues and rotates the
 * access/refresh pair, `auth-totp` owns the second factor's enrolment and
 * verification, and `auth-recovery` the one-time codes that stand in for it.
 * They are split because a token rotation and a TOTP enrolment share nothing
 * but the user they act on.
 *
 * Owns: who a request comes from: signing in and out, the token pair, two-factor
 * and recovery codes.
 * Does NOT own: the account and its preferences (services/user), or the per-IP
 * limits in front of every route (lib/rate-limiters.ts).
 */
export * from '@/services/auth/auth-tokens.js';
export * from '@/services/auth/auth-totp.js';
export * from '@/services/auth/auth-recovery.js';
