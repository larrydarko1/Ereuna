/**
 * Moving-average overlays for chart data: the shared averages, each point
 * given the time of the bar its window ends on and rounded to cents.
 * Pure: a close series in, a point series out.
 */
import { emaSeries, smaSeries, type SeriesPoint } from '@ereuna/shared';

type ClosePoint = {
    time: string;
    close: number;
};

/** Simple moving average. */
export function sma(bars: readonly ClosePoint[], period: number): SeriesPoint[] {
    return toPoints(bars, smaSeries(closes(bars), period), period);
}

/** Exponential moving average, started from the simple average of the first window. */
export function ema(bars: readonly ClosePoint[], period: number): SeriesPoint[] {
    return toPoints(bars, emaSeries(closes(bars), period), period);
}

function closes(bars: readonly ClosePoint[]): number[] {
    return bars.map((bar) => bar.close);
}

function toPoints(bars: readonly ClosePoint[], values: readonly number[], period: number): SeriesPoint[] {
    return values.map((value, index) => ({
        time: bars[index + period - 1]?.time ?? '',
        value: Math.round(value * 100) / 100,
    }));
}
