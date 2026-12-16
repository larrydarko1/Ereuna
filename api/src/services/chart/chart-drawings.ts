/**
 * chart-drawings — the annotations saved against one (symbol, timeframe) chart.
 * Owns: reading, replacing and clearing a user's drawings on a chart.
 * Does NOT own: the chart's data (chart-data.ts).
 */
import { ObjectId, type Collection } from 'mongodb';

import type { ChartDrawingDoc, ChartDrawings, ChartTimeframe } from '@ereuna/shared';
import { DRAWING_KINDS } from '@ereuna/shared';

import { getDb } from '@/lib/db.js';

const EMPTY_DRAWINGS: ChartDrawings = {
    trendLines: [],
    boxes: [],
    textAnnotations: [],
    freehandPaths: [],
    priceLevels: [],
};

export async function getDrawings(userId: string, symbol: string, timeframe: ChartTimeframe): Promise<ChartDrawings> {
    const userObjectId = new ObjectId(userId);
    const doc = await collection().findOne({ userId: userObjectId, symbol, timeframe });
    return doc?.drawings ?? EMPTY_DRAWINGS;
}

export async function saveDrawings(
    userId: string,
    symbol: string,
    timeframe: ChartTimeframe,
    drawings: ChartDrawings,
): Promise<ChartDrawings> {
    const userObjectId = new ObjectId(userId);
    if (DRAWING_KINDS.every((kind) => drawings[kind].length === 0)) {
        await clearDrawings(userId, symbol, timeframe);
        return EMPTY_DRAWINGS;
    }

    const now = new Date();
    await collection().updateOne(
        { userId: userObjectId, symbol, timeframe },
        {
            $set: { drawings, updatedAt: now },
            $setOnInsert: { userId: userObjectId, symbol, timeframe, createdAt: now },
        },
        { upsert: true },
    );

    return drawings;
}

/** Idempotent: clearing a chart that has nothing saved is a no-op, not a 404. */
export async function clearDrawings(userId: string, symbol: string, timeframe: ChartTimeframe): Promise<void> {
    const userObjectId = new ObjectId(userId);
    await collection().deleteOne({ userId: userObjectId, symbol, timeframe });
}

function collection(): Collection<ChartDrawingDoc> {
    return getDb().collection<ChartDrawingDoc>('ChartDrawings');
}
