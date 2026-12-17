import type {
  ProviderResultGenerics,
  ResponseGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../util/types'
import { AdapterInputError } from '../validation/error'

export const INVERSION_PARAM = 'inversion'
export const BID_ASK_PARAM = 'bidAsk'
export type InversionRequestConfig = { enabled: boolean }
export type InversionTransform<T extends ProviderResultGenerics> = (
  result: TimestampedProviderResult<T>,
) => TimestampedProviderResult<T>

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

export const validateBidAskRequestConfig = (value: unknown): boolean => {
  if (typeof value !== 'boolean') {
    throw inputError(`[Param: ${BID_ASK_PARAM}] must be a boolean`)
  }
  return value
}

export const hasBidAskEnabled = (params: unknown): boolean =>
  isRecord(params) && hasOwn(params, BID_ASK_PARAM) && params[BID_ASK_PARAM] === true

export const hasInversionEnabled = (params: unknown): boolean => {
  if (!isRecord(params) || !hasOwn(params, INVERSION_PARAM)) {
    return false
  }
  const config = params[INVERSION_PARAM]
  return isRecord(config) && config['enabled'] === true
}

export const toProviderParams = <T extends Record<string, unknown>>(params: T): T => {
  if (!hasOwn(params, INVERSION_PARAM) && !hasOwn(params, BID_ASK_PARAM)) {
    return params
  }
  const copy = { ...params }
  delete copy[INVERSION_PARAM]
  delete copy[BID_ASK_PARAM]
  return copy
}

export const stripQuoteFields = <T>(response: T): T => {
  const data = (response as { data?: unknown }).data
  if (!isRecord(data) || !QUOTE_FIELDS.some((field) => hasOwn(data, field))) {
    return response
  }
  const stripped = { ...data }
  for (const field of QUOTE_FIELDS) {
    delete stripped[field]
  }
  return { ...response, data: stripped } as T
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
  const mid = data.mid ?? undefined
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
  data['mid'] = invertedResult
  Object.assign(response, { result: invertedResult })
  return { params: result.params, response }
}
