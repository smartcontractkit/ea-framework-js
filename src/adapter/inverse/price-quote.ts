import type {
  ProviderResultGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderResult,
} from '../../util/types'
import { isRecord } from './config'
import { validateQuote } from './quote'
import { cloneResponse, errorResult, isErrorResponse, isPositiveFinite } from './transform'

export type PriceQuoteData = {
  result?: unknown
  bid?: unknown
  ask?: unknown
  mid?: unknown
  bidSize?: unknown
  askSize?: unknown
}

const validatePriceQuoteData = (data: PriceQuoteData): string | undefined => {
  const result = data.result
  const bid = data.bid
  const ask = data.ask

  if (!isPositiveFinite(result)) {
    return 'result must be a finite positive number'
  }
  if (!isPositiveFinite(bid) || !isPositiveFinite(ask)) {
    return 'bid and ask must be finite positive numbers'
  }

  // Result is the price endpoint's canonical mid. An explicit mid must agree with it so raw
  // and inverted variants expose the same quote.
  const mid = data.mid === undefined || data.mid === null ? undefined : data.mid
  if (mid !== undefined) {
    if (!isPositiveFinite(mid)) {
      return 'mid must be a finite positive number'
    }
    if (mid !== result) {
      return 'mid must equal result'
    }
  }

  if (bid > ask || result < bid || result > ask) {
    return 'result must satisfy bid <= result <= ask'
  }

  return undefined
}

/**
 * Validates a single-value price response that opted into quote fields.
 * Returns a 502 result when bid/ask are missing or inconsistent, and fills in
 * `data.mid = data.result` when the provider omitted it.
 */
export const validatePriceQuote = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedProviderResult<T> => {
  if (isErrorResponse(result.response)) {
    return result
  }

  const data = (result.response as { data?: unknown }).data
  if (!isRecord(data)) {
    return errorResult(result, 'Quote validation failed: data must be an object')
  }

  const error = validatePriceQuoteData(data as PriceQuoteData)
  if (error) {
    return errorResult(result, `Quote validation failed: ${error}`)
  }

  if (data['mid'] !== undefined && data['mid'] !== null) {
    return result
  }

  try {
    const response = cloneResponse(result.response) as {
      data?: Record<string, unknown>
      result?: unknown
    }
    if (isRecord(response.data)) {
      response.data['mid'] = data['result']
    }
    return {
      params: result.params,
      response: response as TimestampedAdapterResponse<T['Response']>,
    }
  } catch {
    return errorResult(result, 'Quote validation failed: response could not be cloned')
  }
}

/**
 * Inverts a single-value price response and its bid/ask/mid quote fields.
 * bid' = 1 / ask, ask' = 1 / bid, mid' = 1 / result (the canonical mid).
 */
export const invertPriceQuote = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedProviderResult<T> => {
  const validated = validatePriceQuote(result)
  if (isErrorResponse(validated.response)) {
    return validated
  }

  let response: TimestampedAdapterResponse<T['Response']>
  try {
    response = cloneResponse(validated.response)
  } catch {
    return errorResult(result, 'Inversion failed: response could not be cloned')
  }

  const data = (response as { data?: unknown }).data
  if (!isRecord(data)) {
    return errorResult(result, 'Inversion failed: data must be an object')
  }

  const quote = data as PriceQuoteData
  const rawResult = quote.result as number
  const rawBid = quote.bid as number
  const rawAsk = quote.ask as number
  const { bidSize, askSize } = quote

  const invertedResult = 1 / rawResult
  if (!isPositiveFinite(invertedResult)) {
    return errorResult(result, 'Inversion failed: inverted result is not a finite positive number')
  }

  const newBid = 1 / rawAsk
  const newAsk = 1 / rawBid
  const newMid = invertedResult

  const outputError = validateQuote(newBid, newAsk, newMid)
  if (outputError) {
    return errorResult(result, outputError)
  }

  quote.result = invertedResult
  quote.bid = newBid
  quote.ask = newAsk
  quote.mid = newMid
  if (bidSize !== undefined || askSize !== undefined) {
    quote.bidSize = askSize
    quote.askSize = bidSize
  }

  const responseWithResult = response as { result?: unknown }
  responseWithResult.result = invertedResult

  return {
    params: result.params,
    response,
  }
}
