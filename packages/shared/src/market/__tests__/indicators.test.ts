import { describe, expect, it } from 'vitest';

import { emaSeries, smaSeries } from '#market/indicators.js';

describe('smaSeries', () => {
    it('averages each trailing window, starting at the first full one', () => {
        expect(smaSeries([10, 11, 12, 13, 14, 15], 3)).toEqual([11, 12, 13, 14]);
    });

    it('ends on the last value, so its last point is the latest average', () => {
        expect(smaSeries([1, 2, 3, 100], 2).at(-1)).toBe(51.5);
    });

    it('returns nothing when there are fewer values than the period', () => {
        expect(smaSeries([1, 2], 3)).toEqual([]);
    });

    it('returns nothing for a non-positive period rather than dividing by it', () => {
        expect(smaSeries([1, 2, 3], 0)).toEqual([]);
    });
});

describe('emaSeries', () => {
    it('starts from the average of the first period, not from the first value', () => {
        expect(emaSeries([30, 10, 10], 2)[0]).toBe(20);
    });

    it('weights each new value by 2 / (period + 1)', () => {
        expect(emaSeries([10, 12, 14, 18], 3)).toEqual([12, 15]);
    });

    it('emits one point per value from the first full window onwards', () => {
        expect(emaSeries([1, 2, 3, 4, 5, 6], 3)).toHaveLength(4);
    });

    it('returns nothing when there are fewer values than the period', () => {
        expect(emaSeries([1, 2], 3)).toEqual([]);
    });

    it('returns nothing for a non-positive period', () => {
        expect(emaSeries([1, 2, 3], 0)).toEqual([]);
    });
});
