import type {
  ProviderResultGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderResult,
} from '../../util/types'
import { isRecord } from './config'
import { cloneResponse, errorResult, isErrorResponse, isPositiveFinite } from './transform'

type LwbaData = {
  bid?: unknown
  ask?: unknown
  mid?: unknown
  bidSize?: unknown
  askSize?: unknown
}

export const validateQuote = (bid: unknown, ask: unknown, mid: unknown): string | undefined => {
  if (!isPositiveFinite(bid) || !isPositiveFinite(ask) || !isPositiveFinite(mid)) {
    return 'Inversion failed: bid, ask and mid must be finite positive numbers'
  }
  if (bid > ask || mid < bid || mid > ask) {
    return 'Inversion failed: bid, ask and mid must satisfy bid <= mid <= ask'
  }
  return undefined
}

export const invertQuote = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedProviderResult<T> => {
  if (isErrorResponse(result.response)) {
    return result
  }

  const originalData = (result.response as { data?: unknown }).data
  if (!isRecord(originalData)) {
    return errorResult(result, 'Inversion failed: data must be an object')
  }

  // Validate before cloning: JSON serialization turns NaN/Infinity into null, which would
  // otherwise make an invalid quote look like a missing mid and get synthesized.
  const { bid, ask, mid } = originalData as LwbaData
  const inputError = validateQuote(bid, ask, mid)
  if (inputError) {
    return errorResult(result, inputError)
  }

  let response: TimestampedAdapterResponse<T['Response']>
  try {
    response = cloneResponse(result.response)
  } catch {
    return errorResult(result, 'Inversion failed: response could not be cloned')
  }

  const data = (response as { data?: unknown }).data
  if (!isRecord(data)) {
    return errorResult(result, 'Inversion failed: data must be an object')
  }

  const { bidSize, askSize } = data as LwbaData
  const newBid = 1 / (ask as number)
  const newAsk = 1 / (bid as number)
  const newMid = 1 / (mid as number)

  const outputError = validateQuote(newBid, newAsk, newMid)
  if (outputError) {
    return errorResult(result, outputError)
  }

  const quote = data as LwbaData
  quote.bid = newBid
  quote.ask = newAsk
  quote.mid = newMid
  if (bidSize !== undefined || askSize !== undefined) {
    quote.bidSize = askSize
    quote.askSize = bidSize
  }

  return {
    params: result.params,
    response,
  }
}
