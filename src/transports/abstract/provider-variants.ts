/**
 * Keeps one provider subscription per provider-facing param set and fans each
 * result out to the active raw and inverse cache variants.
 */
import type { TransportGenerics } from '..'
import { hasBidAskEnabled, hasInversionEnabled, toProviderParams } from '../../adapter/inverse'
import type { TimestampedProviderResult } from '../../util/types'
import type { TypeFromDefinition } from '../../validation/input-params'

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
  private bidAskDemandChanged = false

  group(entries: TypeFromDefinition<T['Parameters']>[]): TypeFromDefinition<T['Parameters']>[] {
    const previousBidAskKeys = new Set(this.bidAskKeys)
    const hasInversion = entries.some((entry) => hasInversionEnabled(entry))
    const hasBidAsk = entries.some((entry) => hasBidAskEnabled(entry))

    if (!hasInversion && !hasBidAsk) {
      this.reset()
      this.setBidAskDemandChanged(previousBidAskKeys)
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

    this.setBidAskDemandChanged(previousBidAskKeys)
    return result
  }

  /**
   * Returns true exactly once per change in which provider pairs want bid/ask.
   * Streaming transports use this to force a resubscribe when quote fields start or stop
   * being requested for an already-open provider subscription.
   */
  consumeBidAskDemandChange(): boolean {
    const changed = this.bidAskDemandChanged
    this.bidAskDemandChanged = false
    return changed
  }

  private setBidAskDemandChanged(previous: Set<string>): void {
    this.bidAskDemandChanged =
      previous.size !== this.bidAskKeys.size ||
      [...previous].some((key) => !this.bidAskKeys.has(key))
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
        return [result]
      }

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
  }
}
