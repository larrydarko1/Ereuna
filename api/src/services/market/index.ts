/**
 * market — the public market-data reads, none of which carry identity.
 * Five modules, one dataset each: reference data for an asset, candles, the
 * dashboard's aggregates, quotes, and the buckets the aggregator is still
 * building. They read what the worker and the aggregator write; none of them
 * writes anything.
 */
export * from '@/services/market/market-assets.js';
export * from '@/services/market/market-bars.js';
export * from '@/services/market/market-live.js';
export * from '@/services/market/market-overview.js';
export * from '@/services/market/market-quotes.js';
