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
import { invertSingleValue, validatePriceQuote } from '../../src/adapter/inverse'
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

const cachePollingConfig = {
  CACHE_POLLING_MAX_RETRIES: 20,
  CACHE_POLLING_SLEEP_MS: 10,
}

const btcUsd = { base: 'BTC', quote: 'USD' } as PriceParams
const inverseConfig = { enabled: true }

const withInversion = <T extends Record<string, unknown>>(params: T): T =>
  ({ ...params, inversion: inverseConfig }) as T
const withBidAsk = <T extends Record<string, unknown>>(params: T): T =>
  ({ ...params, bidAsk: true }) as T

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

class ForegroundTransport extends TestTransport<PriceGenerics> {
  async foregroundExecute(): Promise<unknown> {
    return { data: { result: 4 }, result: 4, statusCode: 200, timestamps }
  }
}

const priceSuccess = (data: Record<string, unknown>, result = data['result']) =>
  ({
    data,
    result,
    timestamps,
  }) as TimestampedProviderResult<PriceGenerics>['response']

const lwbaSuccess = (data: Record<string, unknown>) =>
  ({
    data,
    result: null,
    timestamps,
  }) as TimestampedProviderResult<LwbaGenerics>['response']

const useQuoteResponse = (transport: TestTransport<PriceGenerics>): void => {
  transport.providerResponse = priceSuccess({ result: 1.1, bid: 1, ask: 1.2, mid: 1.1 })
}

type PriceAdapterOptions = {
  endpoint?: 'plain'
  includes?: ConstructorParameters<typeof PriceAdapter>[0]['includes']
  quoteFieldsMode?: 'preserve' | 'opt-in'
  supportsBidAsk?: boolean | 'omit'
  cacheKeyGenerator?: () => string
}

const buildPriceAdapter = (
  transport: TestTransport<PriceGenerics>,
  options: PriceAdapterOptions = {},
): Adapter => {
  const endpointParams = {
    name: 'test',
    inputParameters: priceInputParameters,
    transport,
    ...(options.cacheKeyGenerator ? { cacheKeyGenerator: options.cacheKeyGenerator } : {}),
  }
  const config = new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig })

  if (options.endpoint === 'plain') {
    return new Adapter({
      name: 'TEST',
      endpoints: [new AdapterEndpoint<PriceGenerics>(endpointParams)],
      config,
    })
  }

  const supportsBidAsk =
    options.supportsBidAsk === 'omit' ? undefined : (options.supportsBidAsk ?? true)

  return new PriceAdapter({
    name: 'TEST',
    endpoints: [
      new PriceEndpoint<PriceGenerics>({
        ...endpointParams,
        ...(supportsBidAsk === undefined ? {} : { supportsBidAsk }),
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
    config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
  })

const startPrice = async (
  context: TestContext,
  transport: TestTransport<PriceGenerics>,
  options: PriceAdapterOptions = {},
) => TestAdapter.startWithMockedCache(buildPriceAdapter(transport, options), context)

const startLwba = async (context: TestContext, transport: TestTransport<LwbaGenerics>) =>
  TestAdapter.startWithMockedCache(buildLwbaAdapter(transport), context)

const getCached = async (
  cache: MockCache,
  transport: TestTransport<PriceGenerics>,
  params: PriceParams,
) =>
  (await cache.get(transport.responseCache.getCacheKey(transport.name, params))) as
    | {
        result?: number
        data?: Record<string, unknown>
        statusCode?: number
        errorMessage?: string
      }
    | undefined

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test.serial(
  'PriceEndpoint legacy response, key, feed ID and quote fields are unchanged',
  async (t) => {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = priceSuccess({ result: 4, bid: 3, ask: 5, mid: 4 })
    const testAdapter = await startPrice(t.context, transport)

    const response = await testAdapter.request({ endpoint: 'test', ...btcUsd })
    const body = response.json() as { result: number; data: { bid: number } }
    t.is(response.statusCode, 200)
    t.is(body.result, 4)
    t.is(body.data['bid'], 3)

    t.is(
      transport.responseCache.getCacheKey('test', btcUsd),
      'TEST-test-test-{"base":"btc","quote":"usd"}',
    )
    t.is(
      calculateFeedId({ adapterSettings: buildAdapterSettings({}) }, btcUsd),
      '{"base":"btc","quote":"usd"}',
    )
    t.is((await getCached(testAdapter.mockCache, transport, btcUsd))?.data?.['bid'], 3)
  },
)

test.serial('raw and inverse variants share one provider subscription', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  const testAdapter = await startPrice(t.context, transport)

  await testAdapter.request({ endpoint: 'test', ...btcUsd })
  await testAdapter.request({ endpoint: 'test', ...withInversion(btcUsd) })

  t.deepEqual(transport.providerEntries, [btcUsd])
  t.is((await getCached(testAdapter.mockCache, transport, btcUsd))?.result, 4)
  t.is(
    (await getCached(testAdapter.mockCache, transport, withInversion(btcUsd) as PriceParams))
      ?.result,
    0.25,
  )
})

test.serial('bidAsk modes produce the expected cache entries', async (t) => {
  const cases: {
    name: string
    mode: 'preserve' | 'opt-in'
    params: PriceParams
    expectedResult: number
    expectedBid: number | undefined
  }[] = [
    {
      name: 'raw bidAsk',
      mode: 'preserve',
      params: withBidAsk(btcUsd),
      expectedResult: 1.1,
      expectedBid: 1,
    },
    {
      name: 'inverse bidAsk',
      mode: 'preserve',
      params: withBidAsk(withInversion(btcUsd)),
      expectedResult: 1 / 1.1,
      expectedBid: 1 / 1.2,
    },
    {
      name: 'opt-in raw',
      mode: 'opt-in',
      params: btcUsd,
      expectedResult: 1.1,
      expectedBid: undefined,
    },
    {
      name: 'inversion only',
      mode: 'preserve',
      params: withInversion(btcUsd),
      expectedResult: 1 / 1.1,
      expectedBid: undefined,
    },
  ]

  for (const item of cases) {
    const transport = new TestTransport<PriceGenerics>()
    useQuoteResponse(transport)
    const testAdapter = await startPrice(t.context, transport, { quoteFieldsMode: item.mode })
    await testAdapter.request({ endpoint: 'test', ...item.params })
    const cached = await getCached(testAdapter.mockCache, transport, item.params)

    t.is(cached?.result, item.expectedResult, item.name)
    t.is(cached?.data?.['bid'], item.expectedBid, item.name)
    t.false(
      transport.providerEntries.some((entry) => 'bidAsk' in entry),
      item.name,
    )
    await testAdapter.api.close()
  }
})

test.serial('bidAsk validates raw quotes and rejects mid-only ticks', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = priceSuccess({ result: 1.3, bid: 1, ask: 1.2, mid: 1.1 })
  const testAdapter = await startPrice(t.context, transport)
  await testAdapter.request({ endpoint: 'test', ...withBidAsk(btcUsd) })
  t.is(
    (await getCached(testAdapter.mockCache, transport, withBidAsk(btcUsd) as PriceParams))
      ?.statusCode,
    502,
  )
  await testAdapter.api.close()

  const midOnly = validatePriceQuote({
    params: { base: 'BTC', quote: 'USD' },
    response: { data: { result: 1.1, mid: 1.1 }, result: 1.1, timestamps },
  } as unknown as TimestampedProviderResult<PriceGenerics>)
  const error = midOnly.response as { statusCode?: number; errorMessage?: string }
  t.is(error.statusCode, 502)
  t.true(error.errorMessage?.includes('bid and ask must be finite positive numbers'))
})

test.serial('provider errors fan out to raw and inverse keys', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = { statusCode: 502, errorMessage: 'provider error', timestamps }
  const testAdapter = await startPrice(t.context, transport)

  await testAdapter.request({ endpoint: 'test', ...btcUsd })
  await testAdapter.request({ endpoint: 'test', ...withInversion(btcUsd) })

  const raw = await getCached(testAdapter.mockCache, transport, btcUsd)
  const inverse = await getCached(
    testAdapter.mockCache,
    transport,
    withInversion(btcUsd) as PriceParams,
  )
  t.is(raw?.statusCode, 502)
  t.is(inverse?.statusCode, 502)
  t.is(inverse?.errorMessage, raw?.errorMessage)
})

test.serial(
  'includes-inverse pairs reject bidAsk and keep legacy result-only inversion',
  async (t) => {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = priceSuccess({ result: 4, bid: 3, ask: 5, mid: 4 })
    const testAdapter = await startPrice(t.context, transport, {
      includes: [{ from: 'ETH', to: 'BTC', includes: [{ from: 'BTC', to: 'ETH', inverse: true }] }],
    })

    const legacy = await testAdapter.request({ endpoint: 'test', base: 'ETH', quote: 'BTC' })
    t.is(legacy.statusCode, 200)
    t.is(legacy.json().result, 0.25)
    t.is(legacy.json().data.result, 0.25)
    t.is(legacy.json().data.bid, 3)
    t.is(legacy.json().data.ask, 5)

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
      inversion: inverseConfig,
    })
    t.is(inversion.statusCode, 200)
    t.is(inversion.json().result, 4)
  },
)

test.serial(
  'LwbaEndpoint keeps raw quotes, inverts the full quote and rejects missing mid',
  async (t) => {
    const quoteTransport = new TestTransport<LwbaGenerics>()
    quoteTransport.providerResponse = lwbaSuccess({ bid: 1, mid: 1.1, ask: 1.2 })
    const quoteAdapter = await startLwba(t.context, quoteTransport)

    const raw = await quoteAdapter.request({ endpoint: 'test', base: 'BTC', quote: 'USD' })
    t.deepEqual(raw.json().data, { bid: 1, mid: 1.1, ask: 1.2 })

    const inverse = await quoteAdapter.request({
      endpoint: 'test',
      base: 'BTC',
      quote: 'USD',
      inversion: inverseConfig,
    })
    const data = inverse.json().data as { bid: number; mid: number; ask: number }
    t.is(data.bid, 1 / 1.2)
    t.is(data.mid, 1 / 1.1)
    t.is(data.ask, 1)
    await quoteAdapter.api.close()

    const missingMid = new TestTransport<LwbaGenerics>()
    missingMid.providerResponse = lwbaSuccess({ bid: 1, ask: 1.2 })
    const missingAdapter = await startLwba(t.context, missingMid)
    t.is(
      (await missingAdapter.request({ endpoint: 'test', base: 'BTC', quote: 'USD' })).statusCode,
      502,
    )
    t.is(
      (
        await missingAdapter.request({
          endpoint: 'test',
          base: 'BTC',
          quote: 'USD',
          inversion: inverseConfig,
        })
      ).statusCode,
      502,
    )
  },
)

test.serial('custom AdapterEndpoint can supply inversionTransform as a param', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = priceSuccess({ result: 4 })
  const testAdapter = await TestAdapter.startWithMockedCache(
    new Adapter({
      name: 'TEST',
      endpoints: [
        new AdapterEndpoint<PriceGenerics>({
          name: 'test',
          inputParameters: priceInputParameters,
          transport,
          inversionTransform: invertSingleValue,
        }),
      ],
      config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
    }),
    t.context,
  )

  const response = await testAdapter.request({
    endpoint: 'test',
    ...btcUsd,
    inversion: inverseConfig,
  })
  t.is(response.statusCode, 200)
  t.is(response.json().result, 0.25)
})

test.serial('unsupported inversion and bidAsk requests fail closed with 400', async (t) => {
  const cases: {
    name: string
    transport: TestTransport<PriceGenerics>
    options?: PriceAdapterOptions
    params: Record<string, unknown>
    message: string
  }[] = [
    {
      name: 'plain endpoint inversion',
      transport: new TestTransport<PriceGenerics>(),
      options: { endpoint: 'plain' },
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'transport without inversion',
      transport: Object.assign(new TestTransport<PriceGenerics>(), { supportsInversion: false }),
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'foreground transport',
      transport: new ForegroundTransport() as TestTransport<PriceGenerics>,
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'custom cache key',
      transport: new TestTransport<PriceGenerics>(),
      options: { cacheKeyGenerator: () => 'custom-key' },
      params: withBidAsk(btcUsd),
      message: 'cannot use bidAsk with a custom cacheKeyGenerator',
    },
    {
      name: 'endpoint without bidAsk',
      transport: new TestTransport<PriceGenerics>(),
      options: { supportsBidAsk: false },
      params: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
  ]

  for (const item of cases) {
    const testAdapter = await startPrice(t.context, item.transport, item.options)
    const response = await testAdapter.request({ endpoint: 'test', ...item.params })
    t.is(response.statusCode, 400, item.name)
    t.true(response.body.includes(item.message), item.name)
    await testAdapter.api.close()
  }
})

test.serial('case-variant flag names are rejected, not dropped', async (t) => {
  const testAdapter = await startPrice(t.context, new TestTransport<PriceGenerics>())

  const cases: [string, unknown, string][] = [
    ['bidask', true, 'bidAsk'],
    ['BidAsk', true, 'bidAsk'],
    ['Inversion', { enabled: true }, 'inversion'],
  ]

  for (const [key, value, canonical] of cases) {
    const response = await testAdapter.request({ endpoint: 'test', ...btcUsd, [key]: value })
    t.is(response.statusCode, 400, key)
    const body = response.json() as { error: { message: string } }
    t.true(body.error.message.includes(`use "${canonical}"`), key)
  }

  t.is((await testAdapter.request({ endpoint: 'test', ...btcUsd })).statusCode, 200)
})

test.serial('inversion false is a no-op and keeps legacy behavior', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  const testAdapter = await startPrice(t.context, transport)

  for (const inversion of [false, { enabled: false }]) {
    const response = await testAdapter.request({ endpoint: 'test', ...btcUsd, inversion })
    t.is(response.statusCode, 200)
    t.is(response.json().result, 4)
  }

  t.false(transport.providerEntries.some((entry) => 'inversion' in entry))
})

test.serial('reserved inversion and bidAsk input params fail startup', async (t) => {
  for (const name of ['inversion', 'bidAsk', 'BidAsk']) {
    const domainInputParameters = new InputParameters({
      base: { type: 'string', description: 'base', required: true },
      quote: { type: 'string', description: 'quote', required: true },
      [name]: { type: 'string', description: 'domain param' },
    } as unknown as typeof priceInputParameters.definition)

    const adapter = new Adapter({
      name: 'TEST',
      endpoints: [
        new AdapterEndpoint<PriceGenerics>({
          name: 'test',
          inputParameters: domainInputParameters as unknown as typeof priceInputParameters,
          transport: new ForegroundTransport() as TestTransport<PriceGenerics>,
        }),
      ],
    })

    await t.throwsAsync(TestAdapter.start(adapter, t.context), {
      message: new RegExp(`reserved name/alias "${name}"`, 'i'),
    })
  }
})

test.serial(
  'no-flag writes skip the validator for error results and isolate validator throws',
  async (t) => {
    const transport = new TestTransport<PriceGenerics>()
    transport.providerResponse = priceSuccess({ result: 4 })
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
    const throwingParams = { base: 'THROW', quote: 'USD' }
    await transport.responseCache.write(transport.name, [
      { params: okParams as never, response: priceSuccess({ result: 4 }) },
      {
        params: errorParams as never,
        response: { statusCode: 502, errorMessage: 'provider error', timestamps },
      } as TimestampedProviderResult<PriceGenerics>,
      { params: throwingParams as never, response: priceSuccess({ result: 5 }) },
    ])

    t.is((await getCached(testAdapter.mockCache, transport, okParams))?.result, 4)
    const error = await getCached(testAdapter.mockCache, transport, errorParams)
    t.is(error?.statusCode, 502)
    t.is(error?.errorMessage, 'provider error')
    const throwing = await getCached(testAdapter.mockCache, transport, throwingParams)
    t.is(throwing?.statusCode, 502)
    t.true(throwing?.errorMessage?.includes('validator boom'))
    t.deepEqual(seen, ['BTC', 'THROW'])
  },
)

test.serial('Streams cache keys and feed IDs stay in lockstep for every variant', async (t) => {
  const transport = new TestTransport<PriceGenerics>()
  await startPrice(t.context, transport)
  const adapterSettings = buildAdapterSettings({})

  const cases: { name: string; params: Record<string, unknown>; expectedFeedId: string }[] = [
    {
      name: 'raw',
      params: { base: 'BTC', quote: 'USD' },
      expectedFeedId: '{"base":"btc","quote":"usd"}',
    },
    {
      name: 'inverse',
      params: { base: 'BTC', quote: 'USD', inversion: { enabled: true } },
      expectedFeedId: '{"base":"btc","inversion":{"enabled":true},"quote":"usd"}',
    },
    {
      name: 'bidAsk',
      params: { base: 'BTC', quote: 'USD', bidAsk: true },
      expectedFeedId: '{"base":"btc","bidAsk":true,"quote":"usd"}',
    },
    {
      name: 'inverse bidAsk',
      params: { base: 'BTC', quote: 'USD', inversion: { enabled: true }, bidAsk: true },
      expectedFeedId: '{"base":"btc","bidAsk":true,"inversion":{"enabled":true},"quote":"usd"}',
    },
  ]

  for (const item of cases) {
    const feedId = calculateFeedId({ adapterSettings }, item.params)
    t.is(feedId, item.expectedFeedId, item.name)
    t.is(
      transport.responseCache.getCacheKey('test', item.params as never),
      `TEST-test-test-${item.expectedFeedId}`,
      item.name,
    )
  }
})
