/** Keeps one provider subscription per provider-facing params and fans results out to variants. */
import type { TransportGenerics } from '..'
import { hasBidAskEnabled, toProviderParams } from '../../adapter/bid-ask'
import { hasInversionEnabled } from '../../adapter/inverse'
import { calculateParamsKey } from '../../cache'
import { censorLogs, makeLogger } from '../../util'
import type { TimestampedProviderResult } from '../../util/types'
import type { TypeFromDefinition } from '../../validation/input-params'

const logger = makeLogger('ProviderVariantResolver')
const stableStringify = (value: unknown): string =>
  calculateParamsKey(value, Number.MAX_SAFE_INTEGER)
type Params<T extends TransportGenerics> = TypeFromDefinition<T['Parameters']>

/** Key for subscriptions sharing provider-facing params. */
export const calculateProviderParamsKey = (params: Record<string, unknown>): string =>
  stableStringify(toProviderParams(params))

export class ProviderVariantResolver<T extends TransportGenerics> {
  private variants = new Map<string, Params<T>[]>()
  private bidAskKeys = new Set<string>()
  private appliedBidAskKeys = new Set<string>()
  private bidAskDemandChanged = false
  private providerKeys = new Set<string>()
  private unmatchedKeys = new Set<string>()

  group(entries: Params<T>[]): Params<T>[] {
    const hasVariant = entries.some(
      (entry) => hasInversionEnabled(entry) || hasBidAskEnabled(entry),
    )
    this.reset()
    if (!hasVariant) {
      this.updateDemand()
      return entries
    }

    const groups = new Map<string, Params<T>[]>()
    for (const entry of entries) {
      const key = calculateProviderParamsKey(entry as Record<string, unknown>)
      groups.set(key, [...(groups.get(key) ?? []), entry])
    }
    this.providerKeys = new Set(groups.keys())
    const result: Params<T>[] = []
    for (const [key, group] of groups) {
      const wantsBidAsk = group.some((entry) => hasBidAskEnabled(entry))
      if (!wantsBidAsk && !group.some((entry) => hasInversionEnabled(entry))) {
        result.push(group[0])
        continue
      }
      this.variants.set(key, group)
      if (wantsBidAsk) {
        this.bidAskKeys.add(key)
      }
      result.push(toProviderParams(group[0] as Record<string, unknown>) as Params<T>)
    }
    this.updateDemand()
    return result
  }

  hasBidAskDemandChange(): boolean {
    return this.bidAskDemandChanged
  }

  acknowledgeBidAskDemandChange(): void {
    this.appliedBidAskKeys = new Set(this.bidAskKeys)
    this.bidAskDemandChanged = false
  }

  bidAskDemandChangeKeys(): Set<string> {
    return new Set(
      [...this.bidAskKeys, ...this.appliedBidAskKeys].filter(
        (key) => this.bidAskKeys.has(key) !== this.appliedBidAskKeys.has(key),
      ),
    )
  }

  wantsBidAsk(params: Params<T> | Record<string, unknown>): boolean {
    return this.bidAskKeys.has(calculateProviderParamsKey(params as Record<string, unknown>))
  }

  resolve(results: TimestampedProviderResult<T>[]): TimestampedProviderResult<T>[] {
    if (!this.variants.size) {
      return results
    }
    return results.flatMap((result) => {
      const key = calculateProviderParamsKey(result.params as Record<string, unknown>)
      const variants = this.variants.get(key)
      if (!variants) {
        this.warnUnmatched(key)
        return [result]
      }
      this.unmatchedKeys.delete(key)
      const unique = [...new Map(variants.map((v) => [stableStringify(v), v])).values()]
      return unique.map((variant) => ({ params: variant, response: result.response }))
    })
  }

  private reset(): void {
    this.variants.clear()
    this.bidAskKeys.clear()
    this.providerKeys.clear()
  }

  private updateDemand(): void {
    this.bidAskDemandChanged =
      this.appliedBidAskKeys.size !== this.bidAskKeys.size ||
      [...this.appliedBidAskKeys].some((key) => !this.bidAskKeys.has(key))
  }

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
