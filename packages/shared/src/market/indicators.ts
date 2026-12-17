/**
 * Moving averages, the one implementation the chart and the screener share.
 * Two copies drifted apart once: the chart started its EMA from the average of
 * the first period and the screener from the first close, so the two showed
 * different numbers for the same symbol.
 * Each takes a series oldest first and returns one point per full window, so
 * point `k` is the average ending at `values[k + period - 1]` and the last point
 * ends on the last value. A caller that needs only the latest reads the last
 * point. Fewer values than the period gives an empty series: a partial window
 * is not an average of that period.
 */

/** Simple moving average, on a running sum so the series costs one pass. */
export function smaSeries(values: readonly number[], period: number): number[] {
    if (period <= 0 || values.length < period) return [];

    const points: number[] = [];
    let window = 0;
    for (let index = 0; index < values.length; index += 1) {
        window += values[index] ?? 0;
        if (index >= period) window -= values[index - period] ?? 0;
        if (index >= period - 1) points.push(window / period);
    }

    return points;
}

/**
 * Exponential moving average, started from the simple average of the first
 * `period` values. Starting from the first value instead makes the early points
 * depend almost entirely on one bar, and takes several periods to wear off.
 */
export function emaSeries(values: readonly number[], period: number): number[] {
    if (period <= 0 || values.length < period) return [];

    const multiplier = 2 / (period + 1);
    let value = 0;
    for (let index = 0; index < period; index += 1) value += values[index] ?? 0;
    value /= period;

    const points = [value];
    for (let index = period; index < values.length; index += 1) {
        value = (values[index] ?? 0) * multiplier + value * (1 - multiplier);
        points.push(value);
    }

    return points;
}
