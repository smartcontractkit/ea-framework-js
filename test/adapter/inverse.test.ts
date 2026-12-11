import test from 'ava'
import {
  hasBidAskEnabled,
  hasInversionEnabled,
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
import { calculateFeedId } from '../../src/cache'
import { SimpleResponseCache } from '../../src/cache/response-cache/simple'
import { buildAdapterSettings } from '../../src/config'
import {
  SingleNumberResultResponse,
  TimestampedProviderErrorResponse,
  TimestampedProviderResult,
} from '../../src/util'
import { AdapterInputError } from '../../src/validation/error'
import { MockCache } from '../../src/util/testing-utils'
import { LoggerFactoryProvider } from '../../src/util/logger'
import { InputParameters } from '../../src/validation'
import { TypeFromDefinition } from '../../src/validation/input-params'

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
  fields: {
    bid?: number
    ask?: number
    mid?: number | null
    bidSize?: number
    askSize?: number
  } = {},
): TimestampedProviderResult<PriceQuoteGenerics> =>
  ({
    params,
    response: { result, data: { result, ...fields }, timestamps },
  }) as unknown as TimestampedProviderResult<PriceQuoteGenerics>

const isError = (
  result: AnyAttempt,
): result is AnyAttempt & { response: TimestampedProviderErrorResponse } =>
  Boolean(result.response.errorMessage)

test('inversion and bidAsk request config are validated', (t) => {
  for (const config of [
    undefined,
    null,
    true,
    [],
    {},
    { enabled: 'true' },
    { enabled: true, unexpected: true },
  ]) {
    t.throws(() => validateInversionRequestConfig(config), { instanceOf: AdapterInputError })
  }

  t.deepEqual(validateInversionRequestConfig({ enabled: true }), { enabled: true })
  t.deepEqual(validateInversionRequestConfig({ enabled: false }), { enabled: false })

  for (const config of [undefined, null, 'true', 1, {}, []]) {
    t.throws(() => validateBidAskRequestConfig(config), { instanceOf: AdapterInputError })
  }

  t.true(validateBidAskRequestConfig(true))
  t.false(validateBidAskRequestConfig(false))
  t.true(hasBidAskEnabled({ bidAsk: true }))
  t.false(hasBidAskEnabled({ bidAsk: false }))
  t.false(hasBidAskEnabled({}))
})

test('single-value inversion inverts valid results and rejects invalid results with 502', (t) => {
  const input = singleValue(4)
  const output = invertSingleValue(input)

  t.false(isError(output))
  if (!isError(output)) {
    t.is((output.response as { result: number }).result, 0.25)
    t.is((output.response as { data: { result: number } }).data.result, 0.25)
  }
  t.is((input.response as { result: number }).result, 4)
  t.is((input.response as { data: { result: number } }).data.result, 4)

  const withQuotes = singleValue(4)
  ;(withQuotes.response as { data: Record<string, unknown> }).data['bid'] = 3
  const stripped = invertSingleValue(withQuotes)
  t.false(isError(stripped))
  if (!isError(stripped)) {
    t.false('bid' in (stripped.response as { data: Record<string, unknown> }).data)
  }

  const missingData = singleValue(4)
  delete (missingData.response as { data?: unknown }).data
  const nullResult = singleValue(4)
  ;(nullResult.response as { data: Record<string, unknown> }).data['result'] = null
  const stringResult = singleValue(4)
  ;(stringResult.response as { data: Record<string, unknown> }).data['result'] = '4'

  for (const attempt of [
    singleValue(0),
    singleValue(-1),
    singleValue(Number.NaN),
    singleValue(Number.POSITIVE_INFINITY),
    singleValue(Number.MIN_VALUE),
    missingData,
    nullResult,
    stringResult,
  ]) {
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
    params: singleValue(1).params,
    response: providerError,
  } as TimestampedProviderResult<SingleValueGenerics>
  const quoteInput = {
    params: quote(1, 1.2).params,
    response: providerError,
  } as TimestampedProviderResult<QuoteGenerics>
  const priceQuoteInput = {
    params: priceQuote(1.1).params,
    response: providerError,
  } as TimestampedProviderResult<PriceQuoteGenerics>

  t.is(invertSingleValue(singleInput), singleInput)
  t.is(invertQuote(quoteInput), quoteInput)
  t.is(invertPriceQuote(priceQuoteInput), priceQuoteInput)
})

test('quote inversion swaps bid/ask, swaps sizes and requires a valid mid', (t) => {
  const output = invertQuote(quote(1, 1.2, { mid: 1.1, bidSize: 10, askSize: 20 }))
  t.false(isError(output))
  if (!isError(output)) {
    const data = (output.response as { data: Record<string, unknown> }).data
    t.is(data['bid'], 1 / 1.2)
    t.is(data['ask'], 1)
    t.is(data['mid'], 1 / 1.1)
    t.is(data['bidSize'], 20)
    t.is(data['askSize'], 10)
    t.false('midSource' in data)
  }
})

test('quote inversion rejects invalid quotes and overflow with 502', (t) => {
  const missingAsk = quote(1, 1.2, { mid: 1.1 })
  delete (missingAsk.response as { data: Record<string, unknown> }).data['ask']
  const malformedData = quote(1, 1.2, { mid: 1.1 })
  ;(malformedData.response as { data: unknown }).data = 'quote'

  const cases: [string, TimestampedProviderResult<QuoteGenerics>][] = [
    ['zero bid', quote(0, 1.2, { mid: 1.1 })],
    ['negative ask', quote(1, -1.2, { mid: 1.1 })],
    ['crossed bid/ask', quote(1.2, 1, { mid: 1.1 })],
    ['mid above ask', quote(1, 1.2, { mid: 1.3 })],
    ['mid below bid', quote(1, 1.2, { mid: 0.9 })],
    ['non-finite ask', quote(1, Number.NaN, { mid: 1.1 })],
    ['infinite bid', quote(Number.POSITIVE_INFINITY, 1.2, { mid: 1.1 })],
    ['missing mid', quote(1, 1.2)],
    ['null mid', quote(1, 1.2, { mid: null })],
    ['non-finite mid', quote(1, 1.2, { mid: Number.NaN })],
    ['overflowing inverse', quote(Number.MIN_VALUE, Number.MIN_VALUE, { mid: Number.MIN_VALUE })],
    ['missing ask', missingAsk],
    ['non-object data', malformedData],
    ['crossed without mid', quote(1.2, 1)],
    ['non-finite without mid', quote(Number.NaN, 1.2)],
  ]

  for (const [name, attempt] of cases) {
    const output = invertQuote(attempt)
    t.true(isError(output), name)
    if (isError(output)) {
      t.is(output.response.statusCode, 502, name)
    }
  }
})

test('price quote inversion inverts result and quote fields and swaps sizes', (t) => {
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

  const withoutMid = invertPriceQuote(priceQuote(1.1, { bid: 1, ask: 1.2 }))
  t.false(isError(withoutMid))
  if (!isError(withoutMid)) {
    const data = (withoutMid.response as { data: PriceQuoteGenerics['Response']['Data'] }).data
    t.is(data.mid, 1 / 1.1)
  }

  const inputData = (input.response as { data: PriceQuoteGenerics['Response']['Data'] }).data
  t.is(inputData.result, 1.1)
  t.is(inputData.bid, 1)
  t.is(inputData.ask, 1.2)
})

test('price quote validation rejects missing or inconsistent quote fields', (t) => {
  const valid = priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.1 })
  t.is(validatePriceQuote(valid), valid)

  const missingMid = priceQuote(1.1, { bid: 1, ask: 1.2 })
  const synthesized = validatePriceQuote(missingMid)
  t.false(isError(synthesized))
  if (!isError(synthesized)) {
    const data = (synthesized.response as { data: PriceQuoteGenerics['Response']['Data'] }).data
    t.is(data.mid, 1.1)
  }
  t.false('mid' in (missingMid.response as { data: Record<string, unknown> }).data)

  const missingData = priceQuote(1.1, { bid: 1, ask: 1.2 })
  delete (missingData.response as { data?: unknown }).data

  const cases: [string, TimestampedProviderResult<PriceQuoteGenerics>][] = [
    ['missing bid and ask', priceQuote(1.1)],
    ['zero bid', priceQuote(1.1, { bid: 0, ask: 1.2, mid: 1.1 })],
    ['negative ask', priceQuote(1.1, { bid: 1, ask: -1.2, mid: 1.1 })],
    ['crossed quote', priceQuote(1.1, { bid: 1.2, ask: 1, mid: 1.1 })],
    ['mid outside quote', priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.3 })],
    ['mid differs from result', priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.11 })],
    ['result outside quote', priceQuote(1.3, { bid: 1, ask: 1.2, mid: 1.1 })],
    ['non-finite bid', priceQuote(1.1, { bid: Number.NaN, ask: 1.2, mid: 1.1 })],
    ['missing data', missingData],
  ]

  for (const [name, attempt] of cases) {
    const output = validatePriceQuote(attempt)
    t.true(isError(output), name)
    if (isError(output)) {
      t.is(output.response.statusCode, 502, name)
    }
  }

  const overflow = invertPriceQuote(
    priceQuote(Number.MIN_VALUE, { bid: Number.MIN_VALUE, ask: Number.MIN_VALUE }),
  )
  t.true(isError(overflow))
})

const inputParameters = new InputParameters(priceEndpointInputParametersDefinition)
const adapterSettings = buildAdapterSettings({})

type CacheParams = TypeFromDefinition<SingleValueGenerics['Parameters']>

const rawParams = { base: 'BTC', quote: 'USD' } as CacheParams
const inverseParams = { ...rawParams, inversion: { enabled: true } } as unknown as CacheParams
const bidAskParams = { ...rawParams, bidAsk: true } as unknown as CacheParams

const providerResult = (
  entryParams: CacheParams,
  value: number,
): TimestampedProviderResult<SingleValueGenerics> => ({
  params: entryParams,
  response: { data: { result: value }, result: value, timestamps },
})

const buildCache = ({
  transform,
  resultValidator,
  bidAskResultValidator,
}: {
  transform?: InversionTransform<SingleValueGenerics>
  resultValidator?: (
    result: TimestampedProviderResult<SingleValueGenerics>,
  ) => TimestampedProviderResult<SingleValueGenerics>
  bidAskResultValidator?: (
    result: TimestampedProviderResult<SingleValueGenerics>,
  ) => TimestampedProviderResult<SingleValueGenerics>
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
  if (resultValidator) {
    responseCache.resultValidator = resultValidator
  }
  if (bidAskResultValidator) {
    responseCache.bidAskResultValidator = bidAskResultValidator
  }
  return { cache, responseCache }
}

test.serial('raw validator throws become 502 without dropping variants', async (t) => {
  const { cache, responseCache } = buildCache({
    resultValidator: (result) => {
      if (!hasInversionEnabled(result.params)) {
        throw new Error('raw validator boom')
      }
      return result
    },
  })

  await responseCache.write('test', [
    providerResult(rawParams, 4),
    providerResult(inverseParams, 4),
  ])

  const rawCached = await cache.get(responseCache.getCacheKey('test', rawParams))
  const inverseCached = await cache.get(responseCache.getCacheKey('test', inverseParams))

  t.is((rawCached as { statusCode: number }).statusCode, 502)
  t.true((rawCached as { errorMessage: string }).errorMessage.includes('raw validator boom'))
  t.is((inverseCached as { result: number }).result, 0.25)
})

test.serial(
  'raw and inverse variants use different keys and only invert configured entries',
  async (t) => {
    const { responseCache, cache } = buildCache()
    const rawKey = responseCache.getCacheKey('test', rawParams)
    const inverseKey = responseCache.getCacheKey('test', inverseParams)

    t.is(rawKey, 'TEST-test-test-{"base":"btc","quote":"usd"}')
    t.is(inverseKey, 'TEST-test-test-{"base":"btc","inversion":{"enabled":true},"quote":"usd"}')
    t.is(calculateFeedId({ adapterSettings }, rawParams), '{"base":"btc","quote":"usd"}')
    t.is(
      calculateFeedId({ adapterSettings }, inverseParams),
      '{"base":"btc","inversion":{"enabled":true},"quote":"usd"}',
    )

    await responseCache.write('test', [
      providerResult(rawParams, 4),
      providerResult(inverseParams, 4),
    ])

    t.is(((await cache.get(rawKey)) as { result: number }).result, 4)
    t.is(((await cache.get(inverseKey)) as { result: number }).result, 0.25)
  },
)

test.serial('variant failures become 502 without affecting the raw variant', async (t) => {
  const scenarios: {
    name: string
    params: CacheParams
    makeResult?: () => TimestampedProviderResult<SingleValueGenerics>
    configure?: (responseCache: SimpleResponseCache<SingleValueGenerics>) => void
    expectedMessage: string
  }[] = [
    {
      name: 'no transform',
      params: inverseParams,
      configure: (responseCache) => {
        responseCache.inversionTransform = undefined
      },
      expectedMessage: 'no inversion transform',
    },
    {
      name: 'clone failure',
      params: inverseParams,
      makeResult: () => {
        const result = providerResult(inverseParams, 4)
        ;(result.response as Record<string, unknown>)['self'] = result.response
        return result
      },
      expectedMessage: 'could not be cloned',
    },
    {
      name: 'transform throw',
      params: inverseParams,
      configure: (responseCache) => {
        responseCache.inversionTransform = () => {
          throw new Error('transform boom')
        }
      },
      expectedMessage: 'transform boom',
    },
    {
      name: 'result validator throw',
      params: inverseParams,
      configure: (responseCache) => {
        responseCache.resultValidator = (result) => {
          if (hasInversionEnabled(result.params)) {
            throw new Error('validator boom')
          }
          return result
        }
      },
      expectedMessage: 'validator boom',
    },
    {
      name: 'bidAsk validator throw',
      params: bidAskParams,
      configure: (responseCache) => {
        responseCache.bidAskResultValidator = () => {
          throw new Error('bid ask boom')
        }
      },
      expectedMessage: 'bid ask boom',
    },
  ]

  for (const scenario of scenarios) {
    const { cache, responseCache } = buildCache()
    scenario.configure?.(responseCache)
    const variantResult = scenario.makeResult?.() ?? providerResult(scenario.params, 4)

    await responseCache.write('test', [providerResult(rawParams, 4), variantResult])

    const rawCached = await cache.get(responseCache.getCacheKey('test', rawParams))
    const variantCached = await cache.get(responseCache.getCacheKey('test', scenario.params))

    t.is((rawCached as { result: number }).result, 4, scenario.name)
    t.is((variantCached as { statusCode: number }).statusCode, 502, scenario.name)
    t.true(
      (variantCached as { errorMessage: string }).errorMessage.includes(scenario.expectedMessage),
      scenario.name,
    )
  }
})
