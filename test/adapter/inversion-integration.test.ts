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
const inverse = { enabled: true }
const withInversion = <T extends Record<string, unknown>>(p: T): T =>
  ({ ...p, inversion: inverse }) as T
const withBidAsk = <T extends Record<string, unknown>>(p: T): T => ({ ...p, bidAsk: true }) as T

class TestTransport<T extends TransportGenerics> extends SubscriptionTransport<T> {
  supportsInversion = true
  supportsBidAsk = true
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
  quoteFieldsMode?: 'preserve' | 'opt-in'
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
        supportsBidAsk: true,
        ...(options.quoteFieldsMode ? { quoteFieldsMode: options.quoteFieldsMode } : {}),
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
})

test.serial('bidAsk modes produce the expected cache entries', async (t) => {
  const cases: [string, 'preserve' | 'opt-in', Record<string, unknown>, number, number?][] = [
    ['raw bidAsk', 'preserve', withBidAsk(btcUsd), 1.1, 1],
    ['inverse bidAsk', 'preserve', withBidAsk(withInversion(btcUsd)), 1 / 1.1, 1 / 1.2],
    ['opt-in raw', 'opt-in', btcUsd, 1.1, undefined],
  ]
  for (const [name, mode, params, result, bid] of cases) {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success({ result: 1.1, bid: 1, ask: 1.2, mid: 1.1 })
    const testAdapter = await startPrice(t.context, transport, { quoteFieldsMode: mode })
    const cacheParams = params as PriceParams
    await testAdapter.request({ endpoint: 'test', ...params })
    const cached = await getCached(testAdapter.mockCache, transport, cacheParams)
    t.is(cached?.result, result, name)
    t.is(cached?.data?.['bid'], bid, name)
    t.false(
      transport.providerEntries.some((entry) => 'bidAsk' in entry),
      name,
    )
    await testAdapter.api.close()
  }
})

test.serial('bidAsk validates raw quotes and rejects inconsistent quotes', async (t) => {
  const quotes: [string, Record<string, number>][] = [
    ['mid above ask', { result: 1.1, bid: 1, ask: 1.2, mid: 1.3 }],
    ['no mid and result above ask', { result: 1.3, bid: 1, ask: 1.2 }],
    ['bid above ask', { result: 1.1, bid: 1.2, ask: 1, mid: 1.1 }],
  ]
  for (const [name, quote] of quotes) {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = success(quote)
    const testAdapter = await startPrice(t.context, transport)
    const params = withBidAsk(btcUsd) as PriceParams
    await testAdapter.request({ endpoint: 'test', ...params })
    t.is((await getCached(testAdapter.mockCache, transport, params))?.statusCode, 502, name)
    await testAdapter.api.close()
  }
})

test.serial('bidAsk keeps a mid that differs from result and inverts both', async (t) => {
  const quote = { result: 1.3, bid: 1, ask: 1.2, mid: 1.1 }
  const cases: [string, Record<string, unknown>, Record<string, number>][] = [
    ['raw', withBidAsk(btcUsd), quote],
    [
      'inverse',
      withBidAsk(withInversion(btcUsd)),
      { result: 1 / 1.3, bid: 1 / 1.2, ask: 1, mid: 1 / 1.1 },
    ],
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

test.serial('includes-inverse pairs reject bidAsk and compose with inversion', async (t) => {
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
  const bidAsk = await testAdapter.request({
    endpoint: 'test',
    base: 'ETH',
    quote: 'BTC',
    bidAsk: true,
  })
  t.is(bidAsk.statusCode, 400)
  t.true(bidAsk.body.includes('bidAsk is not supported'))
  const inversion = await testAdapter.request({
    endpoint: 'test',
    base: 'ETH',
    quote: 'BTC',
    inversion: inverse,
  })
  t.is(inversion.statusCode, 200)
  t.is(inversion.json().result, 4)
})

test.serial('LwbaEndpoint keeps raw quotes, inverts quotes and rejects missing mid', async (t) => {
  const transport = new TestTransport<LwbaGenerics>()
  transport.providerResponse = lwbaSuccess({ bid: 1, mid: 1.1, ask: 1.2 })
  const testAdapter = await startLwba(t.context, transport)
  const raw = await testAdapter.request({ endpoint: 'test', base: 'BTC', quote: 'USD' })
  t.deepEqual(raw.json().data, { bid: 1, mid: 1.1, ask: 1.2 })
  const inverseResponse = await testAdapter.request({
    endpoint: 'test',
    base: 'BTC',
    quote: 'USD',
    inversion: inverse,
  })
  const data = inverseResponse.json().data as { bid: number; mid: number; ask: number }
  t.is(data.bid, 1 / 1.2)
  t.is(data.mid, 1 / 1.1)
  t.is(data.ask, 1)
  await testAdapter.api.close()

  const missingMid = new TestTransport<LwbaGenerics>()
  missingMid.providerResponse = lwbaSuccess({ bid: 1, ask: 1.2 })
  const missingAdapter = await startLwba(t.context, missingMid)
  for (const request of [
    { endpoint: 'test', base: 'BTC', quote: 'USD' },
    { endpoint: 'test', base: 'BTC', quote: 'USD', inversion: inverse },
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
      withBidAsk(btcUsd),
      'cannot use bidAsk with a custom cacheKeyGenerator',
    ],
    ['bidask typo', new TestTransport(), undefined, { ...btcUsd, bidask: true }, 'use "bidAsk"'],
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
  const reservedDefinitions: [Record<string, unknown>, RegExp][] = [
    [{ BidAsk: { type: 'string', description: 'domain param' } }, /reserved name\/alias "bidAsk"/i],
    [
      { mode: { type: 'string', description: 'domain param', aliases: ['INVERSION'] } },
      /reserved name\/alias "inversion"/i,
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
