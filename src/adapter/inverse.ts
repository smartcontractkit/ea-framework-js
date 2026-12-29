import type { ProviderResultGenerics, TimestampedProviderResult } from '../util/types'
import {
  errorResult,
  hasOwn,
  inputError,
  INVERSION_PARAM,
  isErrorResponse,
  isPositiveFinite,
  isRecord,
  QUOTE_FIELDS,
  tryClone,
  validatePriceQuote,
} from './bid-ask'

export type InversionRequestConfig = { enabled: boolean }
export type InversionTransform<T extends ProviderResultGenerics> = (
  result: TimestampedProviderResult<T>,
) => TimestampedProviderResult<T>

export const validateInversionRequestConfig = (config: unknown): InversionRequestConfig => {
  if (config === false) {
    return { enabled: false }
  }
  if (!isRecord(config)) {
    throw inputError(`[Param: ${INVERSION_PARAM}] must be an object`)
  }
  const unknownKeys = Object.keys(config).filter((key) => key !== 'enabled')
  if (unknownKeys.length) {
    throw inputError(
      `[Param: ${INVERSION_PARAM}] contains unsupported keys: ${unknownKeys.join(', ')}`,
    )
  }
  if (typeof config['enabled'] !== 'boolean') {
    throw inputError(`[Param: ${INVERSION_PARAM}.enabled] must be a boolean`)
  }
  return { enabled: config['enabled'] }
}

export const hasInversionEnabled = (params: unknown): boolean => {
  if (!isRecord(params) || !hasOwn(params, INVERSION_PARAM)) {
    return false
  }
  const config = params[INVERSION_PARAM]
  return isRecord(config) && config['enabled'] === true
}

export const invertSingleValue = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedProviderResult<T> => {
  if (isErrorResponse(result.response)) {
    return result
  }
  const response = tryClone(result)
  if (!response) {
    return errorResult(result, 'Inversion failed: response could not be cloned')
  }
  const data = (response as { data?: unknown }).data
  if (!isRecord(data) || !isPositiveFinite(data['result'])) {
    return errorResult(result, 'Inversion failed: data.result must be a finite positive number')
  }
  const rawResult = data['result']
  const invertedResult = 1 / rawResult
  if (!isPositiveFinite(invertedResult)) {
    return errorResult(result, 'Inversion failed: inverted result is not a finite positive number')
  }
  data['result'] = invertedResult
  for (const field of QUOTE_FIELDS) {
    delete data[field]
  }
  Object.assign(response, { result: invertedResult })
  return { params: result.params, response }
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

const invertQuoteData = (data: Record<string, unknown>): string | undefined => {
  const { bid, ask, mid, bidSize, askSize } = data
  const newBid = 1 / (ask as number)
  const newAsk = 1 / (bid as number)
  const newMid = 1 / (mid as number)
  const error = validateQuote(newBid, newAsk, newMid)
  if (error) {
    return error
  }
  data['bid'] = newBid
  data['ask'] = newAsk
  data['mid'] = newMid
  if (bidSize !== undefined || askSize !== undefined) {
    data['bidSize'] = askSize
    data['askSize'] = bidSize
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
  const { bid, ask, mid } = originalData
  const quoteError = validateQuote(bid, ask, mid)
  if (quoteError) {
    return errorResult(result, quoteError)
  }
  const response = tryClone(result)
  if (!response) {
    return errorResult(result, 'Inversion failed: response could not be cloned')
  }
  const outputError = invertQuoteData(
    (response as { data?: unknown }).data as Record<string, unknown>,
  )
  if (outputError) {
    return errorResult(result, outputError)
  }
  return { params: result.params, response }
}

/** Inverts a price quote: `result' = 1/result`, `mid' = 1/mid`, `bid' = 1/ask`, `ask' = 1/bid`. */
export const invertPriceQuote = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedProviderResult<T> => {
  const validated = validatePriceQuote(result)
  if (isErrorResponse(validated.response)) {
    return validated
  }
  const response = tryClone(validated)
  if (!response) {
    return errorResult(result, 'Inversion failed: response could not be cloned')
  }
  const data = (response as { data?: unknown }).data as Record<string, unknown>
  const invertedResult = 1 / (data['result'] as number)
  if (!isPositiveFinite(invertedResult)) {
    return errorResult(result, 'Inversion failed: inverted result is not a finite positive number')
  }
  const outputError = invertQuoteData(data)
  if (outputError) {
    return errorResult(result, outputError)
  }
  data['result'] = invertedResult
  Object.assign(response, { result: invertedResult })
  return { params: result.params, response }
}
