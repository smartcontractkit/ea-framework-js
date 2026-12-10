import type {
  ProviderResultGenerics,
  ResponseGenerics,
  TimestampedAdapterResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../../util/types'
import { isRecord } from './config'

export type InversionTransform<T extends ProviderResultGenerics> = (
  result: TimestampedProviderResult<T>,
) => TimestampedProviderResult<T>

export const isPositiveFinite = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0

export const isErrorResponse = (
  response: TimestampedAdapterResponse<ResponseGenerics>,
): response is TimestampedProviderErrorResponse => Boolean(response.errorMessage)

export const inversionError = <T extends ProviderResultGenerics>(
  params: TimestampedProviderResult<T>['params'],
  timestamps: TimestampedProviderResult<T>['response']['timestamps'],
  message: string,
): TimestampedProviderResult<T> => ({
  params,
  response: {
    statusCode: 502,
    errorMessage: message,
    timestamps,
  },
})

export const errorResult = <T extends ProviderResultGenerics>(
  result: TimestampedProviderResult<T>,
  message: string,
): TimestampedProviderResult<T> =>
  inversionError(result.params, result.response.timestamps, message)

export const cloneResponse = <T>(response: T): T => JSON.parse(JSON.stringify(response)) as T

const QUOTE_FIELDS = ['bid', 'ask', 'mid', 'bidSize', 'askSize'] as const

/**
 * Removes quote fields from a response without touching result or any other field.
 * Used when an endpoint opts into quote fields and a variant did not ask for them.
 */
export const stripQuoteFields = <T>(response: T): T => {
  const data = (response as { data?: unknown }).data
  if (!isRecord(data)) {
    return response
  }
  if (!QUOTE_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(data, field))) {
    return response
  }

  const clone = cloneResponse(response) as { data?: Record<string, unknown> }
  if (isRecord(clone.data)) {
    for (const field of QUOTE_FIELDS) {
      delete clone.data[field]
    }
  }
  return clone as T
}
