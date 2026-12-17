/**
 * market — the public market-data reads, none of which carry identity.
 * Five modules, one dataset each: reference data for an asset, candles, the
 * dashboard's aggregates, quotes, and the buckets the aggregator is still
 * building. They read what the worker and the aggregator write; none of them
 * writes anything.
 *
 * Owns: every read of market data: assets, bars, the live bucket, the overview
 * documents and quotes.
 * Does NOT own: writing any of it (the worker), or what a user keeps beside it
 * (services/chart, services/watchlist).
 */
export * from '@/services/market/market-assets.js';
export * from '@/services/market/market-bars.js';
export * from '@/services/market/market-live.js';
export * from '@/services/market/market-overview.js';
export * from '@/services/market/market-quotes.js';
