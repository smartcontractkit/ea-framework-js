import type {
  ProviderResultGenerics,
  ResponseGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../util/types'
import { AdapterInputError } from '../validation/error'

export const INVERSE_RESPONSE_FIELDS_PARAM = 'inverseResponseFields'
/** The response fields that a request can ask for inverted, in the order used for cache keys. */
export const INVERSE_RESPONSE_FIELDS = ['result', 'bid', 'mid', 'ask'] as const
export type InverseResponseField = (typeof INVERSE_RESPONSE_FIELDS)[number]
/** Inverts a provider result. `fields` is the validated `inverseResponseFields` of the request. */
export type InversionTransform<T extends ProviderResultGenerics> = (
  result: TimestampedProviderResult<T>,
  fields: readonly InverseResponseField[],
) => TimestampedProviderResult<T>

// A quote inverts as a whole (bid' = 1/ask), so a request lists these together or not at all
const QUOTE_GROUP = ['bid', 'mid', 'ask'] as const
const QUOTE_FIELDS = ['bid', 'ask', 'mid', 'bidSize', 'askSize'] as const
const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
const isErrorResponse = (
  response: TimestampedAdapterResponse<ResponseGenerics>,
): response is TimestampedProviderErrorResponse => Boolean(response.errorMessage)
const cloneResponse = <T>(response: T): T => JSON.parse(JSON.stringify(response)) as T
const tryClone = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedAdapterResponse<T['Response']> | undefined => {
  try {
    return cloneResponse(result.response)
  } catch {
    return undefined
  }
}
const inputError = (message: string): AdapterInputError =>
  new AdapterInputError({ statusCode: 400, message })

export const inversionError = <T extends ProviderResultGenerics>(
  params: TimestampedProviderResult<T>['params'],
  timestamps: TimestampedProviderResult<T>['response']['timestamps'],
  message: string,
): TimestampedProviderResult<T> => ({
  params,
  response: { statusCode: 502, errorMessage: message, timestamps },
})
const errorResult = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
  message: string,
): TimestampedProviderResult<T> =>
  inversionError(result.params, result.response.timestamps, message)

/**
 * Validates the `inverseResponseFields` of a request.
 * Returns the fields without duplicates and in a fixed order, so the order in the request does not change the cache key.
 * An empty list means no inversion.
 */
export const validateInverseResponseFields = (value: unknown): InverseResponseField[] => {
  const param = `[Param: ${INVERSE_RESPONSE_FIELDS_PARAM}]`
  if (!Array.isArray(value) || value.some((field) => typeof field !== 'string')) {
    throw inputError(`${param} must be an array of field names`)
  }
  const known: readonly string[] = INVERSE_RESPONSE_FIELDS
  const unknownFields = value.filter((field) => !known.includes(field))
  if (unknownFields.length) {
    throw inputError(
      `${param} contains unsupported fields: ${unknownFields.join(', ')}. Supported fields: ${known.join(', ')}`,
    )
  }
  const fields = INVERSE_RESPONSE_FIELDS.filter((field) => value.includes(field))
  const quoteFields = QUOTE_GROUP.filter((field) => fields.includes(field))
  if (quoteFields.length && quoteFields.length !== QUOTE_GROUP.length) {
    throw inputError(`${param} must list ${QUOTE_GROUP.join(', ')} together`)
  }
  return fields
}

/** The validated `inverseResponseFields` of request params; empty when the request has none. */
export const getInverseResponseFields = (params: unknown): readonly InverseResponseField[] => {
  if (!isRecord(params) || !hasOwn(params, INVERSE_RESPONSE_FIELDS_PARAM)) {
    return []
  }
  const fields = params[INVERSE_RESPONSE_FIELDS_PARAM]
  return Array.isArray(fields) ? (fields as InverseResponseField[]) : []
}

export const hasInversionEnabled = (params: unknown): boolean =>
  getInverseResponseFields(params).length > 0

/** The params without `inverseResponseFields`: what the provider is asked for. */
export const toProviderParams = <T extends Record<string, unknown>>(params: T): T => {
  if (!hasOwn(params, INVERSE_RESPONSE_FIELDS_PARAM)) {
    return params
  }
  const copy = { ...params }
  delete copy[INVERSE_RESPONSE_FIELDS_PARAM]
  return copy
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

type PriceQuoteData = {
  result?: unknown
  bid?: unknown
  ask?: unknown
  mid?: unknown
  bidSize?: unknown
  askSize?: unknown
}

const validatePriceQuoteData = (data: PriceQuoteData): string | undefined => {
  const { result, bid, ask } = data
  if (!isPositiveFinite(result)) {
    return 'result must be a finite positive number'
  }
  if (!isPositiveFinite(bid) || !isPositiveFinite(ask)) {
    return 'bid and ask must be finite positive numbers'
  }
  // An omitted mid is filled from result. A provided mid may differ from result, e.g. a last traded price.
  const mid = data.mid ?? result
  if (!isPositiveFinite(mid)) {
    return 'mid must be a finite positive number'
  }
  if (bid > ask || mid < bid || mid > ask) {
    return 'bid, ask and mid must satisfy bid <= mid <= ask'
  }
  return undefined
}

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
  const response = tryClone(result)
  if (!response) {
    return errorResult(result, 'Quote validation failed: response could not be cloned')
  }
  const responseData = (response as { data?: unknown }).data
  if (isRecord(responseData)) {
    responseData['mid'] = data['result']
  }
  return { params: result.params, response }
}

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

/** Default inverter of a PriceEndpoint: the result alone, or the result with its quote. */
export const invertPrice = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
  fields: readonly InverseResponseField[],
): TimestampedProviderResult<T> => {
  return fields.includes('bid') ? invertPriceQuote(result) : invertSingleValue(result)
}
