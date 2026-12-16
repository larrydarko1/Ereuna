/**
 * user-account — password, username, and account deletion.
 * Owns: reading the account, changing its password or username, and deleting it.
 * Does NOT own: sessions and their revocation (services/auth), or the interface
 * preferences on the same document (user-preferences.ts).
 *
 * Two ways to set a password: `changePassword`, which re-authenticates with
 * the current one, and `setPasswordAfterRecovery`, which cannot — a recovery
 * login happens precisely because the password is gone. The second is allowed
 * only while `passwordResetRequired` is up, and both clear it.
 */
import argon2 from 'argon2';
import { ObjectId, type WithId } from 'mongodb';

import type {
    ChartDrawingDoc,
    NoteDoc,
    PortfolioDoc,
    PositionDoc,
    ScreenerDoc,
    SessionUser,
    TradeDoc,
    UserDoc,
    WatchlistDoc,
} from '@ereuna/shared';

import { AppError } from '@/lib/app-error.js';
import { invalidatePrefix } from '@/lib/cache.js';
import { config } from '@/lib/config.js';
import { getDb } from '@/lib/db.js';
import { revokeAllUserTokens, toSessionUser } from '@/services/auth/index.js';

export async function getAccount(userId: string): Promise<SessionUser> {
    const userObjectId = new ObjectId(userId);
    return toSessionUser(await getUser(userObjectId));
}

export async function changePassword(userId: string, currentPassword: string, newPassword: string): Promise<void> {
    const userObjectId = new ObjectId(userId);
    const user = await getUser(userObjectId);

    if (!(await argon2.verify(user.passwordHash, currentPassword))) {
        throw new AppError(401, 'INCORRECT_PASSWORD', 'Current password does not match', {
            logContext: { op: 'user.changePassword', userId },
            securityEvent: true,
        });
    }

    const now = new Date();
    await getDb()
        .collection<UserDoc>('Users')
        .updateOne(
            { _id: userObjectId },
            {
                $set: {
                    passwordHash: await argon2.hash(newPassword, config.argon2),
                    passwordResetRequired: false,
                    passwordChangedAt: now,
                    updatedAt: now,
                },
            },
        );

    await revokeAllUserTokens(userObjectId);
}

/**
 * Set a password without knowing the old one, for a session opened with a
 * recovery code. Gated on the flag that login raised and nothing else can:
 * without it this would be a password change that skips re-authentication,
 * which is the whole point of `changePassword` asking for one.
 */
export async function setPasswordAfterRecovery(userId: string, newPassword: string): Promise<void> {
    const userObjectId = new ObjectId(userId);
    const user = await getUser(userObjectId);

    if (!user.passwordResetRequired) {
        throw new AppError(403, 'PASSWORD_RESET_NOT_ALLOWED', 'No password reset is pending for this account');
    }

    const now = new Date();
    await getDb()
        .collection<UserDoc>('Users')
        .updateOne(
            { _id: userObjectId },
            {
                $set: {
                    passwordHash: await argon2.hash(newPassword, config.argon2),
                    passwordResetRequired: false,
                    passwordChangedAt: now,
                    updatedAt: now,
                },
            },
        );

    await revokeAllUserTokens(userObjectId);
}

export async function changeUsername(userId: string, password: string, newUsername: string): Promise<SessionUser> {
    const userObjectId = new ObjectId(userId);
    const user = await getUser(userObjectId);

    if (!(await argon2.verify(user.passwordHash, password))) {
        throw new AppError(401, 'INCORRECT_PASSWORD', 'Password does not match', {
            logContext: { op: 'user.changeUsername', userId },
            securityEvent: true,
        });
    }

    const users = getDb().collection<UserDoc>('Users');
    const usernameLower = newUsername.toLowerCase();

    const taken = await users.findOne({ usernameLower, _id: { $ne: userObjectId } }, { projection: { _id: 1 } });
    if (taken !== null) throw new AppError(409, 'USERNAME_TAKEN', `username ${newUsername} already registered`);

    const updated = await users.findOneAndUpdate(
        { _id: userObjectId },
        { $set: { username: newUsername, usernameLower, updatedAt: new Date() } },
        { returnDocument: 'after' },
    );

    if (updated === null) throw new AppError(404, 'USER_NOT_FOUND', `user ${userId} not found`);
    return toSessionUser(updated);
}

export async function deleteAccount(userId: string, password: string): Promise<void> {
    const userObjectId = new ObjectId(userId);
    const user = await getUser(userObjectId);

    if (!(await argon2.verify(user.passwordHash, password))) {
        throw new AppError(401, 'INCORRECT_PASSWORD', 'Password does not match', {
            logContext: { op: 'user.deleteAccount', userId },
            securityEvent: true,
        });
    }

    await revokeAllUserTokens(userObjectId);

    const db = getDb();
    await Promise.all([
        db.collection<ScreenerDoc>('Screeners').deleteMany({ userId: userObjectId }),
        db.collection<WatchlistDoc>('Watchlists').deleteMany({ userId: userObjectId }),
        db.collection<PortfolioDoc>('Portfolios').deleteMany({ userId: userObjectId }),
        db.collection<PositionDoc>('Positions').deleteMany({ userId: userObjectId }),
        db.collection<TradeDoc>('Trades').deleteMany({ userId: userObjectId }),
        db.collection<NoteDoc>('Notes').deleteMany({ userId: userObjectId }),
        db.collection<ChartDrawingDoc>('ChartDrawings').deleteMany({ userId: userObjectId }),
    ]);

    await db.collection<UserDoc>('Users').deleteOne({ _id: userObjectId });
    await invalidatePrefix(`u:${userId}:`);
}

async function getUser(userId: ObjectId): Promise<WithId<UserDoc>> {
    const user = await getDb().collection<UserDoc>('Users').findOne({ _id: userId });
    if (user === null) throw new AppError(404, 'USER_NOT_FOUND', `user ${userId.toHexString()} not found`);
    return user;
}
