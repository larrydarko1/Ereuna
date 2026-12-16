/**
 * Indicator maths. Pure, no I/O, no database.
 * Every function here takes a series in ASCENDING time order — oldest first,
 * newest last — and every caller sorts that way.
 */
import { emaSeries, smaSeries } from '@ereuna/shared';

type MacdOptions = {
    fast?: number;
    slow?: number;
    signalPeriod?: number;
};

type MacdSeries = {
    macd: number[];
    signal: number[];
};

export const MIN_CAGR_YEARS = 0.25;

/** The latest simple moving average, or null when there is no full window. */
export function latestSma(values: readonly number[], period: number): number | null {
    return smaSeries(values, period).at(-1) ?? null;
}

/**
 * Wilder's RSI over the whole series, which is the one every chart draws.
 * The average gain and loss are seeded on the first `period` changes and then
 * smoothed across every change after them, so each new bar moves the reading by
 * a fraction of itself instead of dropping a bar off the back of a window. The
 * windowed variant this replaced (Cutler's) is a different indicator wearing the
 * same name: it reads several points away from Wilder's on the same series, and
 * on a research app that means the number here disagrees with the number the
 * user is looking at on their broker's chart.
 * Both averages divide by `period` and not by the count of days that moved —
 * that part is common to both variants, and is what keeps a single large drop
 * among small gains from reading as balanced.
 */
export function rsi(closes: readonly number[], period = 14): number | null {
    if (closes.length < period + 1) return null;

    let averageGain = 0;
    let averageLoss = 0;
    for (let index = 1; index <= period; index += 1) {
        const change = (closes[index] ?? 0) - (closes[index - 1] ?? 0);
        if (change > 0) averageGain += change;
        else averageLoss -= change;
    }
    averageGain /= period;
    averageLoss /= period;

    for (let index = period + 1; index < closes.length; index += 1) {
        const change = (closes[index] ?? 0) - (closes[index - 1] ?? 0);
        averageGain = (averageGain * (period - 1) + Math.max(change, 0)) / period;
        averageLoss = (averageLoss * (period - 1) + Math.max(-change, 0)) / period;
    }

    // No down days: the index is pinned at its ceiling, not undefined
    if (averageLoss === 0) return averageGain === 0 ? 50 : 100;

    return 100 - 100 / (1 + averageGain / averageLoss);
}

/**
 * The MACD line and its signal, both ending on the last close.
 * The minimum is not `slow` bars but enough of them for the EMA warmup to have
 * burned off. `emaSeries` starts from the average of its first window, and that
 * start still carries `(1 - 2 / (period + 1)) ** n` of the weight n bars later,
 * so a crossover soon after it says more about where the series happened to
 * begin than about the market.
 */
export function macd(closes: readonly number[], options: MacdOptions = {}): MacdSeries | null {
    const { fast = 12, slow = 26, signalPeriod = 9 } = options;
    if (closes.length < warmupBars(slow) + signalPeriod) return null;

    const fastEma = emaSeries(closes, fast);
    const slowEma = emaSeries(closes, slow);
    // The fast leg has `slow - fast` more points; both end on the last close.
    const line = slowEma.map((value, index) => (fastEma[index + slow - fast] ?? 0) - value);

    return { macd: line, signal: emaSeries(line, signalPeriod) };
}

export function averageDailyVolatility(closes: readonly number[], period: number): number | null {
    if (closes.length < period + 1) return null;

    const window = closes.slice(closes.length - (period + 1));
    const returns: number[] = [];

    for (let index = 1; index < window.length; index += 1) {
        const previous = window[index - 1] ?? 0;
        if (previous === 0) continue;
        returns.push(((window[index] ?? 0) - previous) / previous);
    }

    if (returns.length < period) return null;
    const deviation = standardDeviation(returns);
    return deviation === null ? null : deviation * 100;
}

export function changeOver(closes: readonly number[], bars: number): number | null {
    if (closes.length <= bars) return null;
    const latest = closes[closes.length - 1];
    const earlier = closes[closes.length - 1 - bars];
    if (latest === undefined || earlier === undefined || earlier === 0) return null;
    return (latest - earlier) / earlier;
}

export function cagr(startPrice: number, endPrice: number, years: number): number | null {
    if (startPrice <= 0 || endPrice <= 0 || years < MIN_CAGR_YEARS) return null;
    const rate = (endPrice / startPrice) ** (1 / years) - 1;
    // A rate outside this band is bad reference data, not a return: it comes
    // from an unadjusted split or a placeholder price, never from the market
    return rate < -0.99 || rate > 50 ? null : rate;
}

/** Highest and lowest of a series, or nulls when it is empty. */
export function extremes(values: readonly number[]): { high: number | null; low: number | null } {
    if (values.length === 0) return { high: null, low: null };

    let high = -Infinity;
    let low = Infinity;
    for (const value of values) {
        if (value > high) high = value;
        if (value < low) low = value;
    }

    return { high, low };
}

/** `value` rounded to `places` decimals, preserving null. */
export function round(value: number | null, places: number): number | null {
    if (value === null || !Number.isFinite(value)) return null;
    const factor = 10 ** places;
    return Math.round(value * factor) / factor;
}

function standardDeviation(values: readonly number[]): number | null {
    if (values.length === 0) return null;
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const variance = values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length;
    return Math.sqrt(variance);
}

/** Bars until an EMA's starting value carries under 1% of the weight. */
function warmupBars(period: number): number {
    return Math.ceil(Math.log(0.01) / Math.log(1 - 2 / (period + 1)));
}
