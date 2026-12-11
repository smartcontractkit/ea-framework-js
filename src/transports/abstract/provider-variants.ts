/**
 * Keeps one provider subscription per provider-facing param set and fans each
 * result out to the active raw and inverse cache variants.
 */
import type { TransportGenerics } from '..'
import { hasBidAskEnabled, hasInversionEnabled, toProviderParams } from '../../adapter/inverse'
import { censorLogs, makeLogger } from '../../util'
import type { TimestampedProviderResult } from '../../util/types'
import type { TypeFromDefinition } from '../../validation/input-params'

const logger = makeLogger('ProviderVariantResolver')

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const normalizeParams = (value: unknown): unknown => {
  if (typeof value === 'string') {
    return value.toLowerCase()
  }
  if (Array.isArray(value)) {
    return value.map(normalizeParams)
  }
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, normalizeParams(value[key])]),
    )
  }
  return value
}

const stableStringify = (value: unknown): string => JSON.stringify(normalizeParams(value))

/** Key for subscriptions sharing provider-facing params. */
export const calculateProviderParamsKey = (params: Record<string, unknown>): string =>
  stableStringify(toProviderParams(params))

export class ProviderVariantResolver<T extends TransportGenerics> {
  private variants = new Map<string, TypeFromDefinition<T['Parameters']>[]>()
  private bidAskKeys = new Set<string>()
  private appliedBidAskKeys = new Set<string>()
  private bidAskDemandChanged = false
  private providerKeys = new Set<string>()
  private unmatchedKeys = new Set<string>()

  group(entries: TypeFromDefinition<T['Parameters']>[]): TypeFromDefinition<T['Parameters']>[] {
    const hasInversion = entries.some((entry) => hasInversionEnabled(entry))
    const hasBidAsk = entries.some((entry) => hasBidAskEnabled(entry))

    if (!hasInversion && !hasBidAsk) {
      this.reset()
      this.setBidAskDemandChanged()
      return entries
    }

    const groups = entries.reduce((grouped, entry) => {
      const key = calculateProviderParamsKey(entry as Record<string, unknown>)
      const group = grouped.get(key)
      if (group) {
        group.push(entry)
      } else {
        grouped.set(key, [entry])
      }
      return grouped
    }, new Map<string, TypeFromDefinition<T['Parameters']>[]>())

    this.reset()
    this.providerKeys = new Set(groups.keys())

    const result = Array.from(groups, ([key, group]) => {
      const hasInversionVariant = group.some((entry) => hasInversionEnabled(entry))
      const hasBidAskVariant = group.some((entry) => hasBidAskEnabled(entry))
      if (!hasInversionVariant && !hasBidAskVariant) {
        return group[0]
      }

      this.variants.set(key, group)
      if (hasBidAskVariant) {
        this.bidAskKeys.add(key)
      }
      return toProviderParams(group[0] as Record<string, unknown>) as TypeFromDefinition<
        T['Parameters']
      >
    })

    this.setBidAskDemandChanged()
    return result
  }

  /**
   * Whether bid/ask demand differs from the last demand acknowledged by the transport.
   * Streaming transports check this before resubscribing and acknowledge only after the
   * resubscribe succeeds, so a failed attempt is retried.
   */
  hasBidAskDemandChange(): boolean {
    return this.bidAskDemandChanged
  }

  /** Marks the current bid/ask demand as successfully applied. */
  acknowledgeBidAskDemandChange(): void {
    this.appliedBidAskKeys = new Set(this.bidAskKeys)
    this.bidAskDemandChanged = false
  }

  /**
   * Provider keys whose bid/ask demand differs from the last acknowledged demand.
   * Streaming transports resubscribe only these keys instead of every open subscription.
   */
  bidAskDemandChangeKeys(): Set<string> {
    return new Set(
      [...this.bidAskKeys, ...this.appliedBidAskKeys].filter(
        (key) => this.bidAskKeys.has(key) !== this.appliedBidAskKeys.has(key),
      ),
    )
  }

  /**
   * Returns true exactly once per change in which provider pairs want bid/ask.
   * Prefer `hasBidAskDemandChange` + `acknowledgeBidAskDemandChange` when the caller can fail.
   */
  consumeBidAskDemandChange(): boolean {
    const changed = this.bidAskDemandChanged
    if (changed) {
      this.acknowledgeBidAskDemandChange()
    }
    return changed
  }

  private setBidAskDemandChanged(): void {
    this.bidAskDemandChanged =
      this.appliedBidAskKeys.size !== this.bidAskKeys.size ||
      [...this.appliedBidAskKeys].some((key) => !this.bidAskKeys.has(key))
  }

  /**
   * Whether any active variant for these provider-facing params asked for bid/ask.
   * Transports can use this to avoid extracting quote fields for result-only pairs.
   */
  wantsBidAsk(params: TypeFromDefinition<T['Parameters']> | Record<string, unknown>): boolean {
    return this.bidAskKeys.has(calculateProviderParamsKey(params as Record<string, unknown>))
  }

  resolve(results: TimestampedProviderResult<T>[]): TimestampedProviderResult<T>[] {
    if (!this.variants.size) {
      return results
    }

    return results.flatMap((result) => {
      const params = result.params as Record<string, unknown>
      const key = calculateProviderParamsKey(params)
      const variants = this.variants.get(key)

      if (!variants) {
        this.warnUnmatched(key)
        return [result]
      }
      this.unmatchedKeys.delete(key)

      const seen = new Set<string>()
      return variants
        .filter((variant) => {
          const variantKey = stableStringify(variant)
          if (seen.has(variantKey)) {
            return false
          }
          seen.add(variantKey)
          return true
        })
        .map((variant) => ({
          params: variant,
          response: result.response,
        }))
    })
  }

  private reset(): void {
    this.variants.clear()
    this.bidAskKeys.clear()
    this.providerKeys.clear()
  }

  /**
   * A transport that rebuilds result params instead of echoing subscription params would
   * otherwise leave the variant cache entries empty until the request times out. Log once per
   * unknown key so the mismatch is diagnosable.
   */
  private warnUnmatched(key: string): void {
    if (this.providerKeys.has(key) || this.unmatchedKeys.has(key)) {
      return
    }
    this.unmatchedKeys.add(key)
    const detail = key.length > 200 ? `${key.slice(0, 200)}...` : key
    censorLogs(() =>
      logger.warn(
        `Provider result params do not match any active subscription; variants will not be written: ${detail}`,
      ),
    )
  }
}
