/** Keeps one provider subscription per provider-facing params and fans results out to variants. */
import type { TransportGenerics } from '..'
import { hasInversionEnabled, toProviderParams } from '../../adapter/inverse'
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
  private providerKeys = new Set<string>()
  private unmatchedKeys = new Set<string>()

  group(entries: Params<T>[]): Params<T>[] {
    this.variants.clear()
    this.providerKeys.clear()
    if (!entries.some((entry) => hasInversionEnabled(entry))) {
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
      if (!group.some((entry) => hasInversionEnabled(entry))) {
        result.push(group[0])
        continue
      }
      this.variants.set(key, group)
      result.push(toProviderParams(group[0] as Record<string, unknown>) as Params<T>)
    }
    return result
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
