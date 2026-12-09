import type {
  ProviderResultGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderResult,
} from '../../util/types'
import { isRecord } from './config'
import { validateQuote } from './quote'
import { cloneResponse, errorResult, isErrorResponse, isPositiveFinite } from './transform'

type PriceQuoteData = {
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

  const mid = data.mid === undefined || data.mid === null ? undefined : data.mid
  if (mid !== undefined && !isPositiveFinite(mid)) {
    return 'mid must be a finite positive number'
  }

  // Result is the price endpoint's mid. Keep both the result and any explicit mid
  // inside the quote so raw and inverted variants stay consistent.
  if (bid > ask || result < bid || result > ask) {
    return 'bid, mid and ask must satisfy bid <= mid <= ask'
  }
  if (mid !== undefined && (mid < bid || mid > ask)) {
    return 'bid, mid and ask must satisfy bid <= mid <= ask'
  }

  return undefined
}

/**
 * Validates a single-value price response that opted into quote fields.
 * Returns a 502 result when bid/ask are missing or inconsistent.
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
  return error ? errorResult(result, `Quote validation failed: ${error}`) : result
}

/**
 * Inverts a single-value price response and its bid/ask/mid quote fields.
 * bid' = 1 / ask, ask' = 1 / bid, mid' = 1 / mid or the inverted midpoint.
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
  const providerMid =
    quote.mid === undefined || quote.mid === null ? undefined : (quote.mid as number)
  const { bidSize, askSize } = quote

  const invertedResult = 1 / rawResult
  if (!isPositiveFinite(invertedResult)) {
    return errorResult(result, 'Inversion failed: inverted result is not a finite positive number')
  }

  const newBid = 1 / rawAsk
  const newAsk = 1 / rawBid
  const newMid = providerMid !== undefined ? 1 / providerMid : (newBid + newAsk) / 2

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
