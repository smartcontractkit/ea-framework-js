import untypedTest, { TestFn } from 'ava'
import {
  Adapter,
  AdapterEndpoint,
  EndpointContext,
  LwbaEndpoint,
  LwbaEndpointInputParametersDefinition,
  lwbaEndpointInputParametersDefinition,
  LwbaResponseDataFields,
  PriceAdapter,
  PriceEndpoint,
  priceEndpointInputParametersDefinition,
} from '../../src/adapter'
import {
  invertPrice,
  invertPriceQuote,
  invertQuote,
  invertSingleValue,
  validatePriceQuote,
} from '../../src/adapter/inverse'
import { calculateFeedId } from '../../src/cache'
import { AdapterConfig, buildAdapterSettings, EmptyCustomSettings } from '../../src/config'
import { metrics } from '../../src/metrics'
import { SubscriptionTransport } from '../../src/transports/abstract/subscription'
import { TransportGenerics } from '../../src/transports'
import { SingleNumberResultResponse, TimestampedProviderResult } from '../../src/util'
import { LoggerFactoryProvider } from '../../src/util/logger'
import { MockCache, TestAdapter } from '../../src/util/testing-utils'
import { InputParameters } from '../../src/validation'
import { TypeFromDefinition } from '../../src/validation/input-params'

type TestContext = { testAdapter: TestAdapter }
const test = untypedTest as TestFn<TestContext>
const priceInputParameters = new InputParameters(priceEndpointInputParametersDefinition)
const lwbaInputParameters = new InputParameters(lwbaEndpointInputParametersDefinition)

type PriceGenerics = {
  Parameters: typeof priceInputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
}
type LwbaGenerics = {
  Parameters: LwbaEndpointInputParametersDefinition
  Response: LwbaResponseDataFields
  Settings: EmptyCustomSettings
}
type PriceParams = TypeFromDefinition<PriceGenerics['Parameters']>

const timestamps = {
  providerDataRequestedUnixMs: 0,
  providerDataReceivedUnixMs: 0,
  providerIndicatedTimeUnixMs: undefined,
}
const cacheConfig = { CACHE_POLLING_MAX_RETRIES: 20, CACHE_POLLING_SLEEP_MS: 10 }
const btcUsd = { base: 'BTC', quote: 'USD' } as PriceParams
const quoteFields = ['result', 'bid', 'mid', 'ask']
const withInversion = <T extends Record<string, unknown>>(p: T): T =>
  ({ ...p, inverseResponseFields: ['result'] }) as T
const withInverseQuote = <T extends Record<string, unknown>>(p: T): T =>
  ({ ...p, inverseResponseFields: quoteFields }) as T

class TestTransport<T extends TransportGenerics> extends SubscriptionTransport<T> {
  supportsInversion = true
  providerEntries: TypeFromDefinition<T['Parameters']>[] = []
  providerResponse = {
    data: { result: 4 },
    result: 4,
    timestamps,
  } as TimestampedProviderResult<T>['response']

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async backgroundHandler(
    _context: EndpointContext<T>,
    entries: TypeFromDefinition<T['Parameters']>[],
  ): Promise<void> {
    this.providerEntries = entries
    await Promise.all(
      entries.map((entry) =>
        this.writeResults([{ params: entry, response: this.providerResponse }]),
      ),
    )
  }
}

const success = (data: Record<string, unknown>, result: unknown = data['result']) =>
  ({ data, result, timestamps }) as TimestampedProviderResult<PriceGenerics>['response']
const lwbaSuccess = (data: Record<string, unknown>) =>
  ({ data, result: null, timestamps }) as TimestampedProviderResult<LwbaGenerics>['response']

type PriceOptions = {
  endpoint?: 'plain'
  includes?: ConstructorParameters<typeof PriceAdapter>[0]['includes']
  resultOnly?: true
  cacheKeyGenerator?: () => string
}

const buildPriceAdapter = (
  transport: TestTransport<PriceGenerics>,
  options: PriceOptions = {},
): Adapter => {
  const endpointParams = {
    name: 'test',
    inputParameters: priceInputParameters,
    transport,
    ...(options.cacheKeyGenerator ? { cacheKeyGenerator: options.cacheKeyGenerator } : {}),
  }
  const config = new AdapterConfig({}, { envDefaultOverrides: cacheConfig })
  if (options.endpoint === 'plain') {
    return new Adapter({
      name: 'TEST',
      endpoints: [new AdapterEndpoint<PriceGenerics>(endpointParams)],
      config,
    })
  }
  return new PriceAdapter({
    name: 'TEST',
    endpoints: [
      new PriceEndpoint<PriceGenerics>({
        ...endpointParams,
        ...(options.resultOnly ? {} : { invertibleFields: ['result', 'bid', 'mid', 'ask'] }),
      }),
    ],
    ...(options.includes ? { includes: options.includes } : {}),
    config,
  })
}

const buildLwbaAdapter = (transport: TestTransport<LwbaGenerics>): Adapter =>
  new Adapter({
    name: 'TEST',
    endpoints: [
      new LwbaEndpoint<LwbaGenerics>({
        name: 'test',
        inputParameters: lwbaInputParameters,
        transport,
      }),
    ],
    config: new AdapterConfig({}, { envDefaultOverrides: cacheConfig }),
  })

const startPrice = (
  context: TestContext,
  transport: TestTransport<PriceGenerics>,
  options: PriceOptions = {},
) => TestAdapter.startWithMockedCache(buildPriceAdapter(transport, options), context)
const startLwba = (context: TestContext, transport: TestTransport<LwbaGenerics>) =>
  TestAdapter.startWithMockedCache(buildLwbaAdapter(transport), context)
type Cached = {
  result?: number
  data?: Record<string, unknown>
  statusCode?: number
  errorMessage?: string
}
const getCached = (
  cache: MockCache,
  transport: TestTransport<PriceGenerics>,
  params: PriceParams,
) =>
  cache.get(transport.responseCache.getCacheKey(transport.name, params)) as Promise<
    Cached | undefined
  >

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test.serial('raw and inverse variants keep legacy identity and share a subscription', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = success({ result: 4, bid: 3, ask: 5, mid: 4 })
  const testAdapter = await startPrice(t.context, transport)
  await testAdapter.request({ endpoint: 'test', ...btcUsd })
  await testAdapter.request({ endpoint: 'test', ...withInversion(btcUsd) })
  t.deepEqual(transport.providerEntries, [btcUsd])
  t.is(
    transport.responseCache.getCacheKey('test', btcUsd),
    'TEST-test-test-{"base":"btc","quote":"usd"}',
  )
  t.is(
    calculateFeedId({ adapterSettings: buildAdapterSettings({}) }, btcUsd),
    '{"base":"btc","quote":"usd"}',
  )
  const raw = await getCached(testAdapter.mockCache, transport, btcUsd)
  t.is(raw?.result, 4)
  t.is(raw?.data?.['bid'], 3)
  const inverseParams = withInversion(btcUsd) as PriceParams
  t.is((await getCached(testAdapter.mockCache, transport, inverseParams))?.result, 0.25)
  // The list is part of the cache key and of the feed ID
  t.is(
    transport.responseCache.getCacheKey('test', inverseParams),
    'TEST-test-test-{"base":"btc","inverseResponseFields":["result"],"quote":"usd"}',
  )
  t.is(
    calculateFeedId({ adapterSettings: buildAdapterSettings({}) }, inverseParams),
    '{"base":"btc","inverseResponseFields":["result"],"quote":"usd"}',
  )
  // An empty list asks for no inversion: it is the raw request
  const cacheSize = testAdapter.mockCache.cache.size
  const empty = await testAdapter.request({
    endpoint: 'test',
    ...btcUsd,
    inverseResponseFields: [],
  })
  t.is(empty.statusCode, 200)
  t.is(empty.json().result, 4)
  t.is(testAdapter.mockCache.cache.size, cacheSize)
})

test.serial('inverse variants return the listed fields, in any order', async (t) => {
  const inverseQuote = withInverseQuote(btcUsd)
  const cases: [string, Record<string, unknown>, Record<string, unknown>, number, number?][] = [
    ['raw keeps the quote', btcUsd, btcUsd, 1.1, 1],
    ['inverse result only', withInversion(btcUsd), withInversion(btcUsd), 1 / 1.1, undefined],
    ['inverse quote', inverseQuote, inverseQuote, 1 / 1.1, 1 / 1.2],
    [
      'other order and a duplicate',
      { ...btcUsd, inverseResponseFields: ['ask', 'bid', 'mid', 'result', 'bid'] },
      inverseQuote,
      1 / 1.1,
      1 / 1.2,
    ],
  ]
  for (const [name, params, cacheParams, result, bid] of cases) {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success({ result: 1.1, bid: 1, ask: 1.2, mid: 1.1 })
    const testAdapter = await startPrice(t.context, transport)
    await testAdapter.request({ endpoint: 'test', ...params })
    const cached = await getCached(testAdapter.mockCache, transport, cacheParams as PriceParams)
    t.is(cached?.result, result, name)
    t.is(cached?.data?.['bid'], bid, name)
    t.false(
      transport.providerEntries.some((entry) => 'inverseResponseFields' in entry),
      name,
    )
    await testAdapter.api.close()
  }
})

test.serial('an inverse quote rejects an inconsistent quote', async (t) => {
  const quotes: [string, Record<string, number>][] = [
    ['mid above ask', { result: 1.1, bid: 1, ask: 1.2, mid: 1.3 }],
    ['no mid and result above ask', { result: 1.3, bid: 1, ask: 1.2 }],
    ['bid above ask', { result: 1.1, bid: 1.2, ask: 1, mid: 1.1 }],
  ]
  for (const [name, quote] of quotes) {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success(quote)
    const testAdapter = await startPrice(t.context, transport)
    const params = withInverseQuote(btcUsd) as PriceParams
    await testAdapter.request({ endpoint: 'test', ...params })
    t.is((await getCached(testAdapter.mockCache, transport, params))?.statusCode, 502, name)
    // The framework does not check the raw variant: it is what the adapter wrote
    const raw = await testAdapter.request({ endpoint: 'test', ...btcUsd })
    t.deepEqual(raw.json().data, quote, name)
    await testAdapter.api.close()
  }
})

test.serial('a mid that differs from result is kept, and both are inverted', async (t) => {
  const quote = { result: 1.3, bid: 1, ask: 1.2, mid: 1.1 }
  const cases: [string, Record<string, unknown>, Record<string, number>][] = [
    ['raw', btcUsd, quote],
    ['inverse', withInverseQuote(btcUsd), { result: 1 / 1.3, bid: 1 / 1.2, ask: 1, mid: 1 / 1.1 }],
  ]
  for (const [name, params, expected] of cases) {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success(quote)
    const testAdapter = await startPrice(t.context, transport)
    const cacheParams = params as PriceParams
    await testAdapter.request({ endpoint: 'test', ...params })
    const cached = await getCached(testAdapter.mockCache, transport, cacheParams)
    t.is(cached?.result, expected['result'], name)
    t.deepEqual(cached?.data, expected, name)
    await testAdapter.api.close()
  }
})

test.serial(
  'includes-inverse pairs reject an inverse quote and compose with inversion',
  async (t) => {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success({ result: 4, bid: 3, ask: 5, mid: 4 })
    const testAdapter = await startPrice(t.context, transport, {
      includes: [{ from: 'ETH', to: 'BTC', includes: [{ from: 'BTC', to: 'ETH', inverse: true }] }],
    })
    const legacy = await testAdapter.request({ endpoint: 'test', base: 'ETH', quote: 'BTC' })
    t.is(legacy.statusCode, 200)
    t.is(legacy.json().result, 0.25)
    t.is(legacy.json().data.result, 0.25)
    t.is(legacy.json().data.bid, 3)
    const inverseQuote = await testAdapter.request({
      endpoint: 'test',
      base: 'ETH',
      quote: 'BTC',
      inverseResponseFields: quoteFields,
    })
    t.is(inverseQuote.statusCode, 400)
    t.true(inverseQuote.body.includes('are not supported for includes-inverse pair'))
    const inversion = await testAdapter.request({
      endpoint: 'test',
      base: 'ETH',
      quote: 'BTC',
      inverseResponseFields: ['result'],
    })
    t.is(inversion.statusCode, 200)
    t.is(inversion.json().result, 4)
  },
)

test.serial('LwbaEndpoint keeps raw quotes, inverts quotes and rejects missing mid', async (t) => {
  const transport = new TestTransport<LwbaGenerics>()
  transport.providerResponse = lwbaSuccess({ bid: 1, mid: 1.1, ask: 1.2 })
  const testAdapter = await startLwba(t.context, transport)
  const raw = await testAdapter.request({ endpoint: 'test', base: 'BTC', quote: 'USD' })
  t.deepEqual(raw.json().data, { bid: 1, mid: 1.1, ask: 1.2 })
  const lwbaFields = ['bid', 'mid', 'ask']
  const inverseResponse = await testAdapter.request({
    endpoint: 'test',
    base: 'BTC',
    quote: 'USD',
    inverseResponseFields: lwbaFields,
  })
  const data = inverseResponse.json().data as { bid: number; mid: number; ask: number }
  t.is(data.bid, 1 / 1.2)
  t.is(data.mid, 1 / 1.1)
  t.is(data.ask, 1)
  for (const [fields, message] of [
    [['result'], 'cannot invert: result'],
    [['bid', 'ask'], 'together'],
  ] as [string[], string][]) {
    const rejected = await testAdapter.request({
      endpoint: 'test',
      base: 'BTC',
      quote: 'USD',
      inverseResponseFields: fields,
    })
    t.is(rejected.statusCode, 400, message)
    t.true(rejected.body.includes(message), message)
  }
  await testAdapter.api.close()

  const missingMid = new TestTransport<LwbaGenerics>()
  missingMid.providerResponse = lwbaSuccess({ bid: 1, ask: 1.2 })
  const missingAdapter = await startLwba(t.context, missingMid)
  for (const request of [
    { endpoint: 'test', base: 'BTC', quote: 'USD' },
    { endpoint: 'test', base: 'BTC', quote: 'USD', inverseResponseFields: lwbaFields },
  ]) {
    t.is((await missingAdapter.request(request)).statusCode, 502)
  }
})

test.serial('unsupported requests and reserved input params fail closed', async (t) => {
  const cases: [
    string,
    TestTransport<PriceGenerics>,
    PriceOptions | undefined,
    Record<string, unknown>,
    string,
  ][] = [
    [
      'plain endpoint inversion',
      new TestTransport(),
      { endpoint: 'plain' },
      withInversion(btcUsd),
      'does not support inversion',
    ],
    [
      'transport without inversion',
      Object.assign(new TestTransport<PriceGenerics>(), { supportsInversion: false }),
      undefined,
      withInversion(btcUsd),
      'does not support inversion',
    ],
    [
      'custom cache key',
      new TestTransport(),
      { cacheKeyGenerator: () => 'custom-key' },
      withInversion(btcUsd),
      'cannot use inversion with a custom cacheKeyGenerator',
    ],
    [
      'name in another case',
      new TestTransport(),
      undefined,
      { ...btcUsd, inverseresponsefields: ['result'] },
      'use "inverseResponseFields"',
    ],
    [
      'not a list',
      new TestTransport(),
      undefined,
      { ...btcUsd, inverseResponseFields: 'result' },
      'must be an array of field names',
    ],
    [
      'unknown field',
      new TestTransport(),
      undefined,
      { ...btcUsd, inverseResponseFields: ['result', 'last'] },
      'unsupported fields: last',
    ],
    [
      'part of a quote',
      new TestTransport(),
      undefined,
      { ...btcUsd, inverseResponseFields: ['result', 'bid', 'ask'] },
      'must list bid, mid, ask together',
    ],
    [
      'quote without result',
      new TestTransport(),
      undefined,
      { ...btcUsd, inverseResponseFields: ['bid', 'mid', 'ask'] },
      'must include result',
    ],
    [
      'endpoint without a quote',
      new TestTransport(),
      { resultOnly: true },
      withInverseQuote(btcUsd),
      'cannot invert: bid, mid, ask',
    ],
  ]
  for (const [name, transport, options, params, message] of cases) {
    const testAdapter = await startPrice(t.context, transport, options)
    const response = await testAdapter.request({ endpoint: 'test', ...params })
    t.is(response.statusCode, 400, name)
    const body = response.json() as { error?: { message?: string } }
    t.true((body.error?.message ?? response.body).includes(message), name)
    await testAdapter.api.close()
  }

  // A reserved name is rejected as a param name and as an alias, without regard to case
  const reservedMessage = /reserved name\/alias "inverseResponseFields"/
  const reservedDefinitions: [Record<string, unknown>, RegExp][] = [
    [{ InverseResponseFields: { type: 'string', description: 'domain param' } }, reservedMessage],
    [
      { mode: { type: 'string', description: 'domain param', aliases: ['INVERSERESPONSEFIELDS'] } },
      reservedMessage,
    ],
  ]
  for (const [definition, message] of reservedDefinitions) {
    const domainParams = new InputParameters({
      base: { type: 'string', description: 'base', required: true },
      quote: { type: 'string', description: 'quote', required: true },
      ...definition,
    } as unknown as typeof priceInputParameters.definition)
    const adapter = new Adapter({
      name: 'TEST',
      endpoints: [
        new AdapterEndpoint<PriceGenerics>({
          name: 'test',
          inputParameters: domainParams as unknown as typeof priceInputParameters,
          transport: new TestTransport(),
        }),
      ],
    })
    await t.throwsAsync(TestAdapter.start(adapter, t.context), { message })
  }
})

test.serial('no-flag writes skip validator for errors and isolate throws', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = success({ result: 4 })
  const testAdapter = await startPrice(t.context, transport)
  const seen: string[] = []
  transport.responseCache.resultValidator = (result) => {
    const params = result.params as { base?: string }
    seen.push(params.base ?? '')
    if (params.base === 'THROW') {
      throw new Error('validator boom')
    }
    return result
  }
  const okParams = { base: 'BTC', quote: 'USD' }
  const errorParams = { base: 'ERR', quote: 'USD' }
  const throwParams = { base: 'THROW', quote: 'USD' }
  await transport.responseCache.write(transport.name, [
    { params: okParams as never, response: success({ result: 4 }) },
    {
      params: errorParams as never,
      response: { statusCode: 502, errorMessage: 'provider error', timestamps },
    } as TimestampedProviderResult<PriceGenerics>,
    { params: throwParams as never, response: success({ result: 5 }) },
  ])
  t.is((await getCached(testAdapter.mockCache, transport, okParams))?.result, 4)
  const error = await getCached(testAdapter.mockCache, transport, errorParams)
  t.is(error?.statusCode, 502)
  t.is(error?.errorMessage, 'provider error')
  const throwing = await getCached(testAdapter.mockCache, transport, throwParams)
  t.is(throwing?.statusCode, 502)
  t.true(throwing?.errorMessage?.includes('validator boom'))
  t.deepEqual(seen, ['BTC', 'THROW'])

  transport.responseCache.inversionTransform = () => {
    throw new Error('transform boom')
  }
  const inverseParams = withInversion(okParams) as PriceParams
  await transport.responseCache.write(transport.name, [
    { params: okParams as never, response: success({ result: 4 }) },
    { params: inverseParams as never, response: success({ result: 4 }) },
  ])
  t.is((await getCached(testAdapter.mockCache, transport, okParams))?.result, 4)
  const variant = await getCached(testAdapter.mockCache, transport, inverseParams)
  t.is(variant?.statusCode, 502)
  t.true(variant?.errorMessage?.includes('transform boom'))
})

test('inverse helpers invert fields and reject invalid quotes', (t) => {
  const single = (value: unknown) =>
    ({
      params: btcUsd,
      response: { data: { result: value }, result: value, timestamps },
    }) as unknown as TimestampedProviderResult<PriceGenerics>
  const quote = (bid: unknown, ask: unknown, fields = {}) =>
    ({
      params: btcUsd,
      response: { result: null, data: { bid, ask, ...fields }, timestamps },
    }) as unknown as TimestampedProviderResult<LwbaGenerics>
  const priceQuote = (value: unknown, fields = {}) =>
    ({
      params: btcUsd,
      response: { result: value, data: { result: value, ...fields }, timestamps },
    }) as unknown as TimestampedProviderResult<PriceGenerics>
  const expect502 = (results: { response: unknown }[]) =>
    t.deepEqual(
      results.map((result) => (result.response as { statusCode?: number }).statusCode),
      results.map(() => 502),
    )

  const input = single(4)
  t.is((invertSingleValue<PriceGenerics>(input).response as { result: number }).result, 0.25)
  t.is((input.response as { result: number }).result, 4)
  const missingData = single(4)
  delete (missingData.response as { data?: unknown }).data
  expect502(
    [single(0), single(Number.NaN), missingData].map((item) =>
      invertSingleValue<PriceGenerics>(item),
    ),
  )

  const quoteOutput = invertQuote<LwbaGenerics>(
    quote(1, 1.2, { mid: 1.1, bidSize: 10, askSize: 20 }),
  )
  t.deepEqual((quoteOutput.response as { data: unknown }).data, {
    bid: 1 / 1.2,
    ask: 1,
    mid: 1 / 1.1,
    bidSize: 20,
    askSize: 10,
  })
  expect502(
    [quote(1.2, 1, { mid: 1.1 }), quote(1, 1.2)].map((item) => invertQuote<LwbaGenerics>(item)),
  )

  const priceOutput = invertPriceQuote<PriceGenerics>(
    priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.1, bidSize: 10, askSize: 20 }),
  )
  t.is((priceOutput.response as { result: number }).result, 1 / 1.1)
  t.deepEqual((priceOutput.response as { data: unknown }).data, {
    result: 1 / 1.1,
    bid: 1 / 1.2,
    ask: 1,
    mid: 1 / 1.1,
    bidSize: 20,
    askSize: 10,
  })
  t.is(
    (
      validatePriceQuote<PriceGenerics>(priceQuote(1.1, { bid: 1, ask: 1.2 }))
        .response as unknown as {
        data: { mid: number }
      }
    ).data.mid,
    1.1,
  )
  // The default inverter of a price endpoint follows the listed fields
  const full = priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.1 })
  t.deepEqual((invertPrice<PriceGenerics>(full, ['result']).response as { data: unknown }).data, {
    result: 1 / 1.1,
  })
  t.deepEqual(
    (
      invertPrice<PriceGenerics>(full, ['result', 'bid', 'mid', 'ask']).response as {
        data: unknown
      }
    ).data,
    { result: 1 / 1.1, bid: 1 / 1.2, ask: 1, mid: 1 / 1.1 },
  )
  // A provided mid may differ from result: each one is inverted on its own
  const separateOutput = invertPriceQuote<PriceGenerics>(
    priceQuote(1.3, { bid: 1, ask: 1.2, mid: 1.1 }),
  )
  t.deepEqual((separateOutput.response as { data: unknown }).data, {
    result: 1 / 1.3,
    bid: 1 / 1.2,
    ask: 1,
    mid: 1 / 1.1,
  })
  expect502(
    [
      priceQuote(1.1),
      priceQuote(1.1, { bid: 1.2, ask: 1, mid: 1.1 }),
      priceQuote(1.1, { bid: 1, ask: 1.2, mid: 1.3 }),
      priceQuote(1.3, { bid: 1, ask: 1.2 }),
    ].map((item) => validatePriceQuote<PriceGenerics>(item)),
  )
})
