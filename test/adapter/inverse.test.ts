import test from 'ava'
import {
  hasBidAskEnabled,
  InversionTransform,
  invertPriceQuote,
  invertQuote,
  invertSingleValue,
  validateBidAskRequestConfig,
  validateInversionRequestConfig,
  validatePriceQuote,
} from '../../src/adapter/inverse'
import {
  LwbaEndpointInputParametersDefinition,
  LwbaResponseDataFields,
  PriceEndpointInputParametersDefinition,
  priceEndpointInputParametersDefinition,
} from '../../src/adapter'
import { AdapterDependencies } from '../../src/adapter/types'
import { SimpleResponseCache } from '../../src/cache/response-cache/simple'
import { buildAdapterSettings } from '../../src/config'
import {
  SingleNumberResultResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../../src/util'
import { LoggerFactoryProvider } from '../../src/util/logger'
import { InputParameters } from '../../src/validation'
import { TypeFromDefinition } from '../../src/validation/input-params'
import { MockCache } from '../../src/util/testing-utils'
import { AdapterInputError } from '../../src/validation/error'

test.before(() => {
  LoggerFactoryProvider.set()
})

type SingleValueGenerics = {
  Parameters: PriceEndpointInputParametersDefinition
  Response: SingleNumberResultResponse
}

type QuoteGenerics = {
  Parameters: LwbaEndpointInputParametersDefinition
  Response: LwbaResponseDataFields
}

type PriceQuoteGenerics = {
  Parameters: PriceEndpointInputParametersDefinition
  Response: {
    Result: number
    Data: {
      result: number
      bid?: number
      ask?: number
      mid?: number
      bidSize?: number
      askSize?: number
    }
  }
}

type AnyAttempt =
  | TimestampedProviderResult<SingleValueGenerics>
  | TimestampedProviderResult<QuoteGenerics>
  | TimestampedProviderResult<PriceQuoteGenerics>

const params = { base: 'BTC', quote: 'USD' }
const timestamps = {
  providerDataRequestedUnixMs: 0,
  providerDataReceivedUnixMs: 0,
  providerIndicatedTimeUnixMs: undefined,
}

const singleValue = (result: number): TimestampedProviderResult<SingleValueGenerics> =>
  ({
    params,
    response: { data: { result }, result, timestamps },
  }) as unknown as TimestampedProviderResult<SingleValueGenerics>

const quote = (
  bid: number,
  ask: number,
  fields: { mid?: number | null; bidSize?: number; askSize?: number } = {},
): TimestampedProviderResult<QuoteGenerics> =>
  ({
    params,
    response: { result: null, data: { bid, ask, ...fields }, timestamps },
  }) as unknown as TimestampedProviderResult<QuoteGenerics>

const priceQuote = (
  result: number,
  fields: { bid?: number; ask?: number; mid?: number; bidSize?: number; askSize?: number } = {},
): TimestampedProviderResult<PriceQuoteGenerics> =>
  ({
    params,
    response: { result, data: { result, ...fields }, timestamps },
  }) as unknown as TimestampedProviderResult<PriceQuoteGenerics>

const isError = (
  result: AnyAttempt,
): result is AnyAttempt & { response: TimestampedProviderErrorResponse } =>
  Boolean(result.response.errorMessage)

test('request flags are validated', (t) => {
  for (const config of [null, true, [], {}, { enabled: 'true' }, { enabled: true, x: true }]) {
    t.throws(() => validateInversionRequestConfig(config), { instanceOf: AdapterInputError })
  }
  t.deepEqual(validateInversionRequestConfig({ enabled: true }), { enabled: true })
  t.deepEqual(validateInversionRequestConfig({ enabled: false }), { enabled: false })
  t.false(validateInversionRequestConfig(false).enabled)

  for (const config of [null, 'true', 1, {}, []]) {
    t.throws(() => validateBidAskRequestConfig(config), { instanceOf: AdapterInputError })
  }
  t.true(validateBidAskRequestConfig(true))
  t.false(validateBidAskRequestConfig(false))
  t.true(hasBidAskEnabled({ bidAsk: true }))
  t.false(hasBidAskEnabled({ bidAsk: false }))
})

test('single-value inversion inverts valid results and rejects invalid results', (t) => {
  const input = singleValue(4)
  const output = invertSingleValue(input)
  t.false(isError(output))
  if (!isError(output)) {
    t.is((output.response as { result: number }).result, 0.25)
    t.is((output.response as { data: { result: number } }).data.result, 0.25)
  }
  t.is((input.response as { result: number }).result, 4)

  const missingData = singleValue(4)
  delete (missingData.response as { data?: unknown }).data

  for (const attempt of [singleValue(0), singleValue(-1), singleValue(Number.NaN), missingData]) {
    const result = invertSingleValue(attempt)
    t.true(isError(result))
    if (isError(result)) {
      t.is(result.response.statusCode, 502)
    }
  }
})

test('inversion transforms leave provider errors unchanged', (t) => {
  const providerError = { statusCode: 502, errorMessage: 'provider error', timestamps }
  const singleInput = {
    params,
    response: providerError,
  } as TimestampedProviderResult<SingleValueGenerics>
  const quoteInput = { params, response: providerError } as TimestampedProviderResult<QuoteGenerics>
  const priceQuoteInput = {
    params,
    response: providerError,
  } as TimestampedProviderResult<PriceQuoteGenerics>

  t.is(invertSingleValue(singleInput), singleInput)
  t.is(invertQuote(quoteInput), quoteInput)
  t.is(invertPriceQuote(priceQuoteInput), priceQuoteInput)
})

test('quote inversion swaps bid/ask and rejects invalid quotes', (t) => {
  const output = invertQuote(quote(1, 1.2, { mid: 1.1, bidSize: 10, askSize: 20 }))
  t.false(isError(output))
  if (!isError(output)) {
    const data = (output.response as { data: Record<string, unknown> }).data
    t.is(data['bid'], 1 / 1.2)
    t.is(data['ask'], 1)
    t.is(data['mid'], 1 / 1.1)
    t.is(data['bidSize'], 20)
    t.is(data['askSize'], 10)
  }

  for (const attempt of [
    quote(1.2, 1, { mid: 1.1 }),
    quote(1, 1.2, { mid: 1.3 }),
    quote(1, 1.2),
    quote(1, Number.NaN, { mid: 1.1 }),
  ]) {
    const result = invertQuote(attempt)
    t.true(isError(result))
    if (isError(result)) {
      t.is(result.response.statusCode, 502)
    }
  }
})

test('price quote inversion inverts the quote and validates consistency', (t) => {
  const input = priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.1, bidSize: 10, askSize: 20 })
  const output = invertPriceQuote(input)
  t.false(isError(output))
  if (!isError(output)) {
    const data = (output.response as { data: PriceQuoteGenerics['Response']['Data'] }).data
    t.is((output.response as { result: number }).result, 1 / 1.1)
    t.is(data.result, 1 / 1.1)
    t.is(data.bid, 1 / 1.2)
    t.is(data.ask, 1)
    t.is(data.mid, 1 / 1.1)
    t.is(data.bidSize, 20)
    t.is(data.askSize, 10)
  }

  const missingMid = priceQuote(1.1, { bid: 1, ask: 1.2 })
  const synthesized = validatePriceQuote(missingMid)
  t.false(isError(synthesized))
  if (!isError(synthesized)) {
    t.is((synthesized.response as { data: { mid: number } }).data.mid, 1.1)
  }

  for (const attempt of [
    priceQuote(1.1),
    priceQuote(1.1, { bid: 1.2, ask: 1, mid: 1.1 }),
    priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.11 }),
    priceQuote(1.3, { bid: 1, ask: 1.2, mid: 1.1 }),
    priceQuote(1.1, { bid: Number.NaN, ask: 1.2, mid: 1.1 }),
  ]) {
    const result = validatePriceQuote(attempt)
    t.true(isError(result))
    if (isError(result)) {
      t.is(result.response.statusCode, 502)
    }
  }
})

const inputParameters = new InputParameters(priceEndpointInputParametersDefinition)
const adapterSettings = buildAdapterSettings({})
type CacheParams = TypeFromDefinition<SingleValueGenerics['Parameters']>
const rawParams = { base: 'BTC', quote: 'USD' } as CacheParams
const inverseParams = { ...rawParams, inversion: { enabled: true } } as unknown as CacheParams

const providerResult = (
  entryParams: CacheParams,
  value: number,
): TimestampedProviderResult<SingleValueGenerics> => ({
  params: entryParams,
  response: { data: { result: value }, result: value, timestamps },
})

const buildCache = ({
  transform,
}: {
  transform?: InversionTransform<SingleValueGenerics>
} = {}) => {
  const cache = new MockCache(adapterSettings.CACHE_MAX_ITEMS)
  const responseCache = new SimpleResponseCache<SingleValueGenerics>({
    dependencies: { cache } as unknown as AdapterDependencies,
    adapterSettings,
    adapterName: 'TEST',
    endpointName: 'test',
    inputParameters,
  })
  responseCache.inversionTransform = transform ?? invertSingleValue<SingleValueGenerics>
  return { cache, responseCache }
}

test.serial(
  'a variant transform failure becomes 502 without affecting the raw variant',
  async (t) => {
    const { cache, responseCache } = buildCache({
      transform: () => {
        throw new Error('transform boom')
      },
    })

    await responseCache.write('test', [
      providerResult(rawParams, 4),
      providerResult(inverseParams, 4),
    ])

    t.is(
      ((await cache.get(responseCache.getCacheKey('test', rawParams))) as { result: number })
        .result,
      4,
    )
    const variant = (await cache.get(responseCache.getCacheKey('test', inverseParams))) as {
      statusCode: number
      errorMessage: string
    }
    t.is(variant.statusCode, 502)
    t.true(variant.errorMessage.includes('transform boom'))
  },
)
