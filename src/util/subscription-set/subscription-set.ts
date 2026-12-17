import Redis from 'ioredis'
import { PromiseOrValue } from '..'
import { AdapterSettings } from '../../config'
import { ExpiringSortedSet } from './expiring-sorted-set'
import { RedisSubscriptionSet } from './redis-sorted-set'

/**
 * Set to hold items to subscribe to from a provider (regardless of protocol)
 */
export interface SubscriptionSet<T> {
  /** Add a new subscription to the set */
  add(value: T, ttl: number, key?: string): PromiseOrValue<void>

  /** Get all subscriptions from the set as a list */
  getAll(): PromiseOrValue<T[]>

  get: (key: string) => T | undefined
}

/** Keeps flagged entries separate so older writers only reading the base set never consume them. */
export class VariantSubscriptionSet<T> implements SubscriptionSet<T> {
  constructor(
    private baseSet: SubscriptionSet<T>,
    private variantSet: SubscriptionSet<T>,
  ) {}

  add(value: T, ttl: number, key?: string): PromiseOrValue<void> {
    const flagged =
      typeof value === 'object' &&
      value !== null &&
      !Array.isArray(value) &&
      (Object.prototype.hasOwnProperty.call(value, 'inversion') ||
        Object.prototype.hasOwnProperty.call(value, 'bidAsk'))
    return flagged ? this.variantSet.add(value, ttl, key) : this.baseSet.add(value, ttl, key)
  }

  async getAll(): Promise<T[]> {
    const entries = [...(await this.baseSet.getAll()), ...(await this.variantSet.getAll())]
    return [...new Map(entries.map((entry) => [JSON.stringify(entry) ?? '', entry])).values()]
  }

  get(key: string): T | undefined {
    return this.baseSet.get(key) ?? this.variantSet.get(key)
  }
}

export class SubscriptionSetFactory {
  private cacheType: AdapterSettings['CACHE_TYPE']
  private redisClient?: Redis
  private adapterName?: string
  private capacity: AdapterSettings['SUBSCRIPTION_SET_MAX_ITEMS']
  private cachePrefix: AdapterSettings['CACHE_PREFIX']

  constructor(adapterSettings: AdapterSettings, adapterName: string, redisClient?: Redis) {
    this.cacheType = adapterSettings.CACHE_TYPE
    this.redisClient = redisClient
    this.adapterName = adapterName
    this.capacity = adapterSettings.SUBSCRIPTION_SET_MAX_ITEMS
    this.cachePrefix = adapterSettings.CACHE_PREFIX
  }

  buildSet<T>(endpointName: string, transportName: string): SubscriptionSet<T> {
    switch (this.cacheType) {
      case 'local':
        return new ExpiringSortedSet<T>(this.capacity)
      case 'redis': {
        if (!this.redisClient) {
          throw new Error('Redis client undefined. Cannot create Redis subscription set')
        }
        // Flagged entries live in a sibling key so older writers never consume them.
        const cachePrefix = this.cachePrefix ? `${this.cachePrefix}-` : ''
        const subscriptionSetKey = `${cachePrefix}${this.adapterName}-${endpointName}-${transportName}-subscriptionSet`
        return new VariantSubscriptionSet<T>(
          new RedisSubscriptionSet<T>(this.redisClient, subscriptionSetKey),
          new RedisSubscriptionSet<T>(this.redisClient, `${subscriptionSetKey}-variants`),
        )
      }
    }
  }
}
