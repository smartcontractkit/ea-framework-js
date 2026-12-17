import { ResponseCache } from './base'
import { AdapterResponse, ResponseGenerics, TimestampedProviderResult } from '../../util'
import { InputParametersDefinition } from '../../validation/input-params'
import * as cacheMetrics from '../metrics'

/**
 * Special type of cache to store responses for this adapter.
 */
export class SimpleResponseCache<
  T extends {
    Parameters: InputParametersDefinition
    Response: ResponseGenerics
  },
> extends ResponseCache<T> {
  // Serializes writes per cache key so two concurrent messages can never race
  // between the freshness check and the actual cache write.
  private writesByKey = new Map<string, Promise<void>>()

  /**
   * Returns false when the incoming response is demonstrably older than the cached response.
   * Provider-indicated time is authoritative when both sides have it; otherwise received time
   * is used as a fallback when both sides have it. Equal timestamps are allowed because some
   * providers only publish second-resolution timestamps.
   */
  private shouldReplace(
    next: AdapterResponse<T['Response']>,
    current: AdapterResponse<T['Response']>,
  ): boolean {
    const nextProviderTime = next.timestamps?.providerIndicatedTimeUnixMs
    const currentProviderTime = current.timestamps?.providerIndicatedTimeUnixMs
    if (
      typeof nextProviderTime === 'number' &&
      Number.isFinite(nextProviderTime) &&
      typeof currentProviderTime === 'number' &&
      Number.isFinite(currentProviderTime)
    ) {
      if (nextProviderTime < currentProviderTime) {
        return false
      }
    }

    const nextReceivedTime = next.timestamps?.providerDataReceivedUnixMs
    const currentReceivedTime = current.timestamps?.providerDataReceivedUnixMs
    if (
      typeof nextReceivedTime === 'number' &&
      Number.isFinite(nextReceivedTime) &&
      typeof currentReceivedTime === 'number' &&
      Number.isFinite(currentReceivedTime)
    ) {
      if (nextReceivedTime < currentReceivedTime) {
        return false
      }
    }

    return true
  }

  private async writeEntry(
    entry: {
      key: string
      value: AdapterResponse<T['Response']>
    },
    ttl: number,
  ): Promise<void> {
    const current = await this.cache.get(entry.key)
    if (current && !this.shouldReplace(entry.value, current)) {
      return
    }

    await this.cache.setMany([entry], ttl)

    // Only record metrics if feed Id is present, otherwise assuming value is not adapter response to record
    const response = entry.value as unknown as AdapterResponse
    const feedId = response.meta?.metrics?.feedId
    if (feedId) {
      const now = Date.now()
      const providerTime = response.timestamps?.providerIndicatedTimeUnixMs
      const timeDelta = providerTime ? now - providerTime : undefined

      // Record cache set count, max age, and staleness (set to 0 for cache set)
      const label = cacheMetrics.cacheMetricsLabel(entry.key, feedId, this.cache.type)
      cacheMetrics.cacheSet(label, ttl, timeDelta)
    }
  }

  private enqueueWrite(
    entry: {
      key: string
      value: AdapterResponse<T['Response']>
    },
    ttl: number,
  ): Promise<void> {
    const previous = this.writesByKey.get(entry.key) ?? Promise.resolve()
    const next = previous
      .catch(() => undefined)
      .then(() => this.writeEntry(entry, ttl))

    this.writesByKey.set(entry.key, next)
    return next.finally(() => {
      if (this.writesByKey.get(entry.key) === next) {
        this.writesByKey.delete(entry.key)
      }
    })
  }

  async writeEntries(
    entries: {
      key: string
      value: AdapterResponse<T['Response']>
    }[],
  ): Promise<void> {
    const ttl = this.adapterSettings.CACHE_MAX_AGE
    // Keep entries for distinct keys concurrent, but serialize writes to the same key.
    await Promise.all(entries.map((entry) => this.enqueueWrite(entry, ttl)))
  }

  protected async _write(
    transportName: string,
    results: TimestampedProviderResult<T>[],
  ): Promise<void> {
    const entries = results.map((r) => this.generateCacheEntry(transportName, transportName, r))
    await this.writeEntries(entries)
  }
}
