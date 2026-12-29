import type {
  ProviderResultGenerics,
  ResponseGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../util/types'
import { AdapterInputError } from '../validation/error'

export const BID_ASK_PARAM = 'bidAsk'
export const INVERSION_PARAM = 'inversion'

export const QUOTE_FIELDS = ['bid', 'ask', 'mid', 'bidSize', 'askSize'] as const
export const hasOwn = (value: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(value, key)
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
export const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
export const isErrorResponse = (
  response: TimestampedAdapterResponse<ResponseGenerics>,
): response is TimestampedProviderErrorResponse => Boolean(response.errorMessage)
export const tryClone = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
): TimestampedAdapterResponse<T['Response']> | undefined => {
  try {
    return JSON.parse(JSON.stringify(result.response)) as TimestampedAdapterResponse<T['Response']>
  } catch {
    return undefined
  }
}
export const inputError = (message: string): AdapterInputError =>
  new AdapterInputError({ statusCode: 400, message })

/** Replaces a provider result with a 502 error entry for the same params. */
export const errorResult = <T extends ProviderResultGenerics>(
  result: Pick<TimestampedProviderResult<T>, 'params'> & {
    response: Pick<TimestampedProviderResult<T>['response'], 'timestamps'>
  },
  message: string,
): TimestampedProviderResult<T> => ({
  params: result.params,
  response: { statusCode: 502, errorMessage: message, timestamps: result.response.timestamps },
})

export const validateBidAskRequestConfig = (value: unknown): boolean => {
  if (typeof value !== 'boolean') {
    throw inputError(`[Param: ${BID_ASK_PARAM}] must be a boolean`)
  }
  return value
}

export const hasBidAskEnabled = (params: unknown): boolean =>
  isRecord(params) && hasOwn(params, BID_ASK_PARAM) && params[BID_ASK_PARAM] === true

/** Removes framework-only request flags so they never reach the provider or its subscription key. */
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

type PriceQuoteData = { result?: unknown; bid?: unknown; ask?: unknown; mid?: unknown }

// `result` and `mid` are validated independently: `result` may legitimately differ from the
// book mid (e.g. last traded price). Only a missing `mid` is tied to `result`.
const validatePriceQuoteData = (data: PriceQuoteData): string | undefined => {
  const { result, bid, ask } = data
  if (!isPositiveFinite(result)) {
    return 'result must be a finite positive number'
  }
  if (!isPositiveFinite(bid) || !isPositiveFinite(ask)) {
    return 'bid and ask must be finite positive numbers'
  }
  const mid = data.mid ?? result
  if (!isPositiveFinite(mid)) {
    return 'mid must be a finite positive number'
  }
  if (bid > ask || mid < bid || mid > ask) {
    return 'bid, ask and mid must satisfy bid <= mid <= ask'
  }
  return undefined
}

/** Validates a price quote; a missing `mid` is filled from `result`. */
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
