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

/**
 * Keeps flagged subscriptions in a separate set so older writer pods (which only read the
 * base set) never consume them. Newer pods see the union: `getAll` is used for TTL refreshes
 * and metrics as well as the background handler, so exposing the union here keeps those paths
 * correct without touching every caller.
 */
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
    const [baseEntries, variantEntries] = await Promise.all([
      this.baseSet.getAll(),
      this.variantSet.getAll(),
    ])
    const seen = new Set<string>()
    return [...baseEntries, ...variantEntries].filter((entry) => {
      const serialized = JSON.stringify(entry) ?? ''
      if (seen.has(serialized)) {
        return false
      }
      seen.add(serialized)
      return true
    })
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
        // Identifier key used for the subscription set in redis. Flagged entries live in a
        // sibling key so older writers, which only read the base key, never consume them.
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
