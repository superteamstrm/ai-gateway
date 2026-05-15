import { Redis, type RedisOptions } from 'ioredis';

export type RedisClient = Redis;

export interface CreateRedisClientOptions {
  readonly url: string;
  readonly options?: RedisOptions;
}

export function createRedisClient(options: CreateRedisClientOptions): RedisClient {
  return new Redis(options.url, {
    maxRetriesPerRequest: 3,
    enableReadyCheck: true,
    lazyConnect: false,
    ...options.options,
  });
}
