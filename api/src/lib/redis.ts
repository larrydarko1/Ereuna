/**
 * redis — lazily-initialised ioredis singleton, shared by the cache, the rate
 * limiter and the login throttle. Every Redis-backed control in this API fails
 * open, so an unreachable cache degrades behaviour rather than breaking it.
 * The market feed's subscriber is a separate connection, opened by the feed
 * itself through `createSubscriber`.
 */
import { Redis } from 'ioredis';

import { redisConnection } from '@ereuna/shared/service/connections';

import { config } from '@/lib/config.js';
import { logger } from '@/lib/logger.js';

export const { get: getRedis, close: closeRedis } = redisConnection(
    Redis,
    { ...config.redis, maxRetriesPerRequest: 3, lazyConnect: true },
    logger,
);

/**
 * A new connection for a pattern subscription, owned by the caller. A client in
 * subscriber mode may not issue ordinary commands, so it never shares `getRedis`'s,
 * and it waits for Redis however long it takes rather than failing a request.
 */
export function createSubscriber(): Redis {
    const client = new Redis({ ...config.redis, maxRetriesPerRequest: null });
    client.on('error', (err) => logger.error({ err }, 'Redis subscriber error'));
    return client;
}
