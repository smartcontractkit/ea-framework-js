import test from 'ava'
import {
  Adapter,
  AdapterEndpoint,
  EndpointContext,
  PriceAdapter,
  PriceEndpoint,
  priceEndpointInputParametersDefinition,
} from '../../src/adapter'
import { AdapterConfig, EmptyCustomSettings } from '../../src/config'
import { metrics } from '../../src/metrics'
import { SubscriptionTransport } from '../../src/transports/abstract/subscription'
import {
  AdapterRequest,
  AdapterResponse,
  SingleNumberResultResponse,
  TimestampedProviderResult,
} from '../../src/util'
import { LoggerFactoryProvider } from '../../src/util/logger'
import { MockCache, TestAdapter } from '../../src/util/testing-utils'
import { InputParameters } from '../../src/validation'
import { TypeFromDefinition } from '../../src/validation/input-params'

type TestContext = {
  testAdapter: TestAdapter
}

const inputParameters = new InputParameters(priceEndpointInputParametersDefinition)

type TestGenerics = {
  Parameters: typeof inputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
}

type TestParams = TypeFromDefinition<TestGenerics['Parameters']>

const timestamps = {
  providerDataRequestedUnixMs: 0,
  providerDataReceivedUnixMs: 0,
  providerIndicatedTimeUnixMs: undefined,
}

const inverseConfig = { enabled: true }
const btcUsd = { base: 'BTC', quote: 'USD' } as TestParams
const cachePollingConfig = {
  CACHE_POLLING_MAX_RETRIES: 20,
  CACHE_POLLING_SLEEP_MS: 10,
}

const withInversion = <T extends Record<string, unknown>>(params: T): T =>
  ({ ...params, inversion: inverseConfig }) as T
const withBidAsk = <T extends Record<string, unknown>>(params: T): T =>
  ({ ...params, bidAsk: true }) as T

class TestTransport extends SubscriptionTransport<TestGenerics> {
  supportsInversion = true
  supportsBidAsk = true
  providerEntries: TestParams[] = []
  providerResponse: TimestampedProviderResult<TestGenerics>['response'] = {
    data: { result: 4 },
    result: 4,
    timestamps,
  }

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async backgroundHandler(
    _context: EndpointContext<TestGenerics>,
    entries: TestParams[],
  ): Promise<void> {
    this.providerEntries = entries
    await Promise.all(
      entries.map((entry) =>
        this.writeResults([{ params: entry, response: this.providerResponse }]),
      ),
    )
  }
}

class ForegroundTransport extends TestTransport {
  async foregroundExecute(
    _req: AdapterRequest<TestParams>,
  ): Promise<AdapterResponse<TestGenerics['Response']>> {
    return { data: { result: 4 }, result: 4, statusCode: 200, timestamps }
  }
}

const withoutSupport = (flag: 'supportsInversion' | 'supportsBidAsk'): TestTransport => {
  const transport = new TestTransport()
  transport[flag] = false
  return transport
}

const useQuoteResponse = (transport: TestTransport): void => {
  transport.providerResponse = {
    data: { result: 1.1, bid: 1, ask: 1.2, mid: 1.1, bidSize: 10, askSize: 20 },
    result: 1.1,
    timestamps,
  } as unknown as TimestampedProviderResult<TestGenerics>['response']
}

type AdapterOptions = {
  endpoint?: 'plain'
  includes?: ConstructorParameters<typeof PriceAdapter>[0]['includes']
  quoteFieldsMode?: 'preserve' | 'opt-in'
  supportsBidAsk?: boolean | 'omit'
  cacheKeyGenerator?: () => string
}

const buildAdapter = (transport: TestTransport, options: AdapterOptions = {}): Adapter => {
  const endpointParams = {
    name: 'test',
    inputParameters,
    transport,
    ...(options.cacheKeyGenerator ? { cacheKeyGenerator: options.cacheKeyGenerator } : {}),
  }
  const config = new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig })

  if (options.endpoint === 'plain') {
    return new Adapter({
      name: 'TEST',
      endpoints: [new AdapterEndpoint<TestGenerics>(endpointParams)],
      config,
    })
  }

  const supportsBidAsk =
    options.supportsBidAsk === 'omit' ? undefined : (options.supportsBidAsk ?? true)

  return new PriceAdapter({
    name: 'TEST',
    endpoints: [
      new PriceEndpoint<TestGenerics>({
        ...endpointParams,
        ...(supportsBidAsk === undefined ? {} : { supportsBidAsk }),
        ...(options.quoteFieldsMode ? { quoteFieldsMode: options.quoteFieldsMode } : {}),
      }),
    ],
    ...(options.includes ? { includes: options.includes } : {}),
    config,
  })
}

const getCached = async (
  cache: MockCache,
  transport: TestTransport,
  params: TestParams,
): Promise<AdapterResponse<SingleNumberResultResponse> | undefined> =>
  (await cache.get(transport.responseCache.getCacheKey(transport.name, params))) as
    AdapterResponse<SingleNumberResultResponse> | undefined

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test.serial('raw and inverse variants share one provider subscription', async (t) => {
  const transport = new TestTransport()
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildAdapter(transport),
    t.context as TestContext,
  )

  await testAdapter.request({ endpoint: 'test', ...btcUsd })
  await testAdapter.request({ endpoint: 'test', ...withInversion(btcUsd) })

  t.deepEqual(transport.providerEntries, [btcUsd])
  t.is((await getCached(testAdapter.mockCache, transport, btcUsd))?.result, 4)
  t.is((await getCached(testAdapter.mockCache, transport, withInversion(btcUsd)))?.result, 0.25)
})

test.serial('bidAsk modes produce the expected cache entries', async (t) => {
  const cases: {
    name: string
    mode: 'preserve' | 'opt-in'
    params: TestParams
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
      name: 'preserve raw',
      mode: 'preserve',
      params: btcUsd,
      expectedResult: 1.1,
      expectedBid: 1,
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
    const transport = new TestTransport()
    useQuoteResponse(transport)
    const testAdapter = await TestAdapter.startWithMockedCache(
      buildAdapter(transport, { quoteFieldsMode: item.mode }),
      t.context as TestContext,
    )

    await testAdapter.request({ endpoint: 'test', ...item.params })
    const cached = await getCached(testAdapter.mockCache, transport, item.params)
    const data = (cached?.data ?? {}) as Record<string, unknown>

    t.is(cached?.result, item.expectedResult, item.name)
    t.is(data['bid'], item.expectedBid, item.name)
    t.false(
      transport.providerEntries.some((entry) => 'bidAsk' in entry),
      item.name,
    )
    await testAdapter.api.close()
  }
})

test.serial('bidAsk validates quotes before caching', async (t) => {
  const transport = new TestTransport()
  transport.providerResponse = {
    data: { result: 1.3, bid: 1, ask: 1.2, mid: 1.1 },
    result: 1.3,
    timestamps,
  } as unknown as TimestampedProviderResult<TestGenerics>['response']
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildAdapter(transport),
    t.context as TestContext,
  )

  await testAdapter.request({ endpoint: 'test', ...withBidAsk(btcUsd) })

  const cached = await getCached(testAdapter.mockCache, transport, withBidAsk(btcUsd))
  t.is(cached?.statusCode, 502)
  t.true(cached?.errorMessage?.includes('Quote validation failed'))
})

test.serial('provider errors fan out to raw and inverse keys', async (t) => {
  const transport = new TestTransport()
  transport.providerResponse = {
    statusCode: 502,
    errorMessage: 'provider error',
    timestamps,
  }
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildAdapter(transport),
    t.context as TestContext,
  )

  await testAdapter.request({ endpoint: 'test', ...btcUsd })
  await testAdapter.request({ endpoint: 'test', ...withInversion(btcUsd) })

  const rawCached = await getCached(testAdapter.mockCache, transport, btcUsd)
  const inverseCached = await getCached(testAdapter.mockCache, transport, withInversion(btcUsd))
  t.is(rawCached?.statusCode, 502)
  t.is(inverseCached?.statusCode, 502)
  t.is(inverseCached?.errorMessage, rawCached?.errorMessage)
})

test.serial(
  'includes-inverse pairs reject bidAsk and still cancel explicit inversion',
  async (t) => {
    const adapter = buildAdapter(new TestTransport(), {
      includes: [
        {
          from: 'ETH',
          to: 'BTC',
          includes: [{ from: 'BTC', to: 'ETH', inverse: true }],
        },
      ],
    })
    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context as TestContext)

    const bidAskResponse = await testAdapter.request({
      endpoint: 'test',
      base: 'ETH',
      quote: 'BTC',
      bidAsk: true,
    })
    t.is(bidAskResponse.statusCode, 400)
    t.true(bidAskResponse.body.includes('bidAsk is not supported'))

    const inversionResponse = await testAdapter.request({
      endpoint: 'test',
      base: 'ETH',
      quote: 'BTC',
      inversion: inverseConfig,
    })
    t.is(inversionResponse.statusCode, 200)
    t.is(inversionResponse.json().result, 4)
  },
)

test.serial('unsupported inversion and bidAsk requests fail closed with 400', async (t) => {
  const cases: {
    name: string
    transport: TestTransport
    options?: AdapterOptions
    params: TestParams
    message: string
  }[] = [
    {
      name: 'inversion transport',
      transport: withoutSupport('supportsInversion'),
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'inversion foreground',
      transport: new ForegroundTransport(),
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'inversion custom key',
      transport: new TestTransport(),
      options: { cacheKeyGenerator: () => 'custom-key' },
      params: withInversion(btcUsd),
      message: 'custom cacheKeyGenerator',
    },
    {
      name: 'price endpoint without opt-in',
      transport: new TestTransport(),
      options: { supportsBidAsk: false },
      params: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
    {
      name: 'price endpoint default',
      transport: new TestTransport(),
      options: { supportsBidAsk: 'omit' },
      params: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
    {
      name: 'plain endpoint inversion',
      transport: new TestTransport(),
      options: { endpoint: 'plain' },
      params: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'bidAsk custom key',
      transport: new TestTransport(),
      options: { cacheKeyGenerator: () => 'custom-key' },
      params: withBidAsk(btcUsd),
      message: 'cannot use bidAsk with a custom cacheKeyGenerator',
    },
    {
      name: 'transport without bidAsk',
      transport: withoutSupport('supportsBidAsk'),
      params: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
  ]

  for (const item of cases) {
    const testAdapter = await TestAdapter.startWithMockedCache(
      buildAdapter(item.transport, item.options),
      t.context as TestContext,
    )
    const response = await testAdapter.request({ endpoint: 'test', ...item.params })
    t.is(response.statusCode, 400, item.name)
    t.true(response.body.includes(item.message), item.name)
    await testAdapter.api.close()
  }
})

test.serial('case-variant flag names are rejected, not dropped', async (t) => {
  const transport = new TestTransport()
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildAdapter(transport),
    t.context as TestContext,
  )

  const cases: [string, unknown, string][] = [
    ['bidask', true, 'bidAsk'],
    ['BidAsk', true, 'bidAsk'],
    ['BIDASK', true, 'bidAsk'],
    ['Inversion', { enabled: true }, 'inversion'],
    ['INVERSION', { enabled: true }, 'inversion'],
  ]

  for (const [key, value, canonical] of cases) {
    const response = await testAdapter.request({ endpoint: 'test', ...btcUsd, [key]: value })
    t.is(response.statusCode, 400, key)
    const body = response.json() as { error: { message: string } }
    t.true(body.error.message.includes(`use "${canonical}"`), key)
  }

  const response = await testAdapter.request({ endpoint: 'test', ...btcUsd })
  t.is(response.statusCode, 200)
})

test.serial('inversion false is a no-op and keeps legacy behavior', async (t) => {
  const transport = new TestTransport()
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildAdapter(transport),
    t.context as TestContext,
  )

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
    } as unknown as typeof inputParameters.definition)

    const adapter = new Adapter({
      name: 'TEST',
      endpoints: [
        new AdapterEndpoint<TestGenerics>({
          name: 'test',
          inputParameters: domainInputParameters as unknown as typeof inputParameters,
          transport: new ForegroundTransport(),
        }),
      ],
    })

    await t.throwsAsync(TestAdapter.start(adapter, t.context as TestContext), {
      message: new RegExp(`reserved name/alias "${name}"`, 'i'),
    })
  }
})
