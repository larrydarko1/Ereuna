/**
 * user-preferences — the interface state stored on the user document.
 * Owns: language, theme, default symbol, hidden symbols, chart settings, saved
 * panel layouts, and the screener column selection.
 * Does NOT own: credentials or two-factor state (user-account.ts).
 */
import { ObjectId } from 'mongodb';

import type { Preferences, UserDoc } from '@ereuna/shared';

import { AppError } from '@/lib/app-error.js';
import { getDb } from '@/lib/db.js';
import { invalidateResults } from '@/services/screener/index.js';

/**
 * A patch as a validated request body arrives: Zod writes every optional key,
 * so a field the client omitted is present and explicitly undefined rather than
 * missing. `updatePreferences` treats the two the same, which is why this is
 * not `Partial<Preferences>` — under exactOptionalPropertyTypes that would
 * reject the very shape the router has in hand.
 */
type PreferencesPatch = { [K in keyof Preferences]?: Preferences[K] | undefined };

const PREFERENCE_FIELDS = [
    'language',
    'theme',
    'defaultSymbol',
    'hiddenSymbols',
    'chartSettings',
    'panels',
    'screenerColumns',
] as const satisfies readonly (keyof Preferences)[];

const PROJECTION = Object.fromEntries(PREFERENCE_FIELDS.map((field) => [field, 1]));

export async function getPreferences(userId: string): Promise<Preferences> {
    const userObjectId = new ObjectId(userId);
    const user = await getDb().collection<UserDoc>('Users').findOne({ _id: userObjectId }, { projection: PROJECTION });
    if (user === null) throw new AppError(404, 'USER_NOT_FOUND', `user ${userId} not found`);

    return {
        language: user.language,
        theme: user.theme,
        defaultSymbol: user.defaultSymbol,
        hiddenSymbols: user.hiddenSymbols,
        chartSettings: user.chartSettings,
        panels: user.panels,
        screenerColumns: user.screenerColumns,
    };
}

export async function updatePreferences(userId: string, patch: PreferencesPatch): Promise<Preferences> {
    const userObjectId = new ObjectId(userId);
    const update: Record<string, unknown> = { updatedAt: new Date() };
    for (const field of PREFERENCE_FIELDS) {
        if (patch[field] !== undefined) update[field] = patch[field];
    }

    const result = await getDb().collection<UserDoc>('Users').updateOne({ _id: userObjectId }, { $set: update });
    if (result.matchedCount === 0) throw new AppError(404, 'USER_NOT_FOUND', `user ${userId} not found`);

    // The column selection is part of the screener's projection, so a cached
    // page written before the change is missing the columns just asked for.
    if (patch.screenerColumns !== undefined) await invalidateResults(userObjectId);

    return getPreferences(userId);
}

/** Hide a symbol from screener results. Idempotent — `$addToSet` never duplicates. */
export async function hideSymbol(userId: string, symbol: string): Promise<string[]> {
    const userObjectId = new ObjectId(userId);
    await getDb()
        .collection<UserDoc>('Users')
        .updateOne({ _id: userObjectId }, { $addToSet: { hiddenSymbols: symbol }, $set: { updatedAt: new Date() } });
    await invalidateResults(userObjectId);
    return (await getPreferences(userId)).hiddenSymbols;
}

/**
 * Un-hide a symbol. Idempotent — pulling a symbol that is not there is a no-op.
 * Like `hideSymbol` this drops the cached result pages: the hidden list is an
 * input to every screener query, so leaving them would answer the next request
 * with the set that was cached before the symbol moved.
 */
export async function unhideSymbol(userId: string, symbol: string): Promise<string[]> {
    const userObjectId = new ObjectId(userId);
    await getDb()
        .collection<UserDoc>('Users')
        .updateOne({ _id: userObjectId }, { $pull: { hiddenSymbols: symbol }, $set: { updatedAt: new Date() } });
    await invalidateResults(userObjectId);
    return (await getPreferences(userId)).hiddenSymbols;
}
