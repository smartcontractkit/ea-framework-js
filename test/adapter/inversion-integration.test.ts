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

class ForegroundPriceTransport extends SubscriptionTransport<TestGenerics> {
  supportsInversion = true

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async backgroundHandler(): Promise<void> {
    return
  }

  async foregroundExecute(
    _req: AdapterRequest<TestParams>,
  ): Promise<AdapterResponse<TestGenerics['Response']>> {
    return { data: { result: 4 }, result: 4, statusCode: 200, timestamps }
  }
}

class UnsupportedInversionTransport extends ForegroundPriceTransport {
  override supportsInversion = false
}

class CacheTestTransport extends SubscriptionTransport<TestGenerics> {
  supportsInversion = true
  supportsBidAsk = true
  providerEntries: Record<string, unknown>[] = []

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async backgroundHandler(
    _context: EndpointContext<TestGenerics>,
    entries: TestParams[],
  ): Promise<void> {
    this.providerEntries = entries as Record<string, unknown>[]
  }
}

class CacheBackedTransport extends SubscriptionTransport<TestGenerics> {
  supportsInversion = true
  supportsBidAsk = true
  providerEntries: Record<string, unknown>[] = []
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
    this.providerEntries = entries as Record<string, unknown>[]
    await Promise.all(
      entries.map((entry) =>
        this.writeResults([{ params: entry, response: this.providerResponse }]),
      ),
    )
  }
}

class UnsupportedBidAskTransport extends CacheBackedTransport {
  override supportsBidAsk = false
}

const useQuoteResponse = (transport: CacheBackedTransport): void => {
  transport.providerResponse = {
    data: { result: 1.1, bid: 1, ask: 1.2, mid: 1.1, bidSize: 10, askSize: 20 },
    result: 1.1,
    timestamps,
  } as unknown as TimestampedProviderResult<TestGenerics>['response']
}

const buildPriceAdapter = (
  transport: SubscriptionTransport<TestGenerics>,
  options: {
    includes?: ConstructorParameters<typeof PriceAdapter>[0]['includes']
    quoteFieldsMode?: 'preserve' | 'opt-in'
    supportsBidAsk?: boolean
  } = {},
): Adapter =>
  new PriceAdapter({
    name: 'TEST',
    endpoints: [
      new PriceEndpoint<TestGenerics>({
        name: 'test',
        inputParameters,
        transport,
        supportsBidAsk: options.supportsBidAsk ?? true,
        ...(options.quoteFieldsMode ? { quoteFieldsMode: options.quoteFieldsMode } : {}),
      }),
    ],
    ...(options.includes ? { includes: options.includes } : {}),
    config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
  })

const getCached = async (
  cache: MockCache,
  transport: SubscriptionTransport<TestGenerics>,
  params: TestParams,
): Promise<AdapterResponse<SingleNumberResultResponse> | undefined> =>
  (await cache.get(transport.responseCache.getCacheKey(transport.name, params))) as
    AdapterResponse<SingleNumberResultResponse> | undefined

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test.serial('raw and inverse variants share one provider subscription', async (t) => {
  const transport = new CacheBackedTransport()
  const testAdapter = await TestAdapter.startWithMockedCache(
    buildPriceAdapter(transport),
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
      expectedBid: 1,
    },
  ]

  for (const item of cases) {
    const transport = new CacheBackedTransport()
    useQuoteResponse(transport)
    const testAdapter = await TestAdapter.startWithMockedCache(
      buildPriceAdapter(transport, { quoteFieldsMode: item.mode }),
      t.context as TestContext,
    )

    await testAdapter.request({ endpoint: 'test', ...item.params })
    const cached = await getCached(testAdapter.mockCache, transport, item.params)
    const data = (cached?.data ?? {}) as Record<string, unknown>

    t.is(cached?.result, item.expectedResult, item.name)
    t.is(data['bid'], item.expectedBid, item.name)
    await testAdapter.api.close()
  }
})

test.serial(
  'includes-inverse pairs reject bidAsk and still cancel explicit inversion',
  async (t) => {
    const adapter = buildPriceAdapter(new CacheBackedTransport(), {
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
    adapter: () => Adapter
    data: Record<string, unknown>
    message: string
  }[] = [
    {
      name: 'inversion transport',
      adapter: () =>
        new PriceAdapter({
          name: 'TEST',
          endpoints: [
            new PriceEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new UnsupportedInversionTransport(),
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'inversion foreground',
      adapter: () =>
        new PriceAdapter({
          name: 'TEST',
          endpoints: [
            new PriceEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new ForegroundPriceTransport(),
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withInversion(btcUsd),
      message: 'does not support inversion',
    },
    {
      name: 'inversion custom key',
      adapter: () =>
        new PriceAdapter({
          name: 'TEST',
          endpoints: [
            new PriceEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new CacheTestTransport(),
              cacheKeyGenerator: () => 'custom-key',
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withInversion(btcUsd),
      message: 'custom cacheKeyGenerator',
    },
    {
      name: 'plain endpoint bidAsk',
      adapter: () =>
        new Adapter({
          name: 'TEST',
          endpoints: [
            new AdapterEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new CacheTestTransport(),
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
    {
      name: 'price endpoint without opt-in',
      adapter: () =>
        new PriceAdapter({
          name: 'TEST',
          endpoints: [
            new PriceEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new CacheTestTransport(),
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
    {
      name: 'transport without bidAsk',
      adapter: () =>
        new PriceAdapter({
          name: 'TEST',
          endpoints: [
            new PriceEndpoint<TestGenerics>({
              name: 'test',
              inputParameters,
              transport: new UnsupportedBidAskTransport(),
              supportsBidAsk: true,
            }),
          ],
          config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
        }),
      data: withBidAsk(btcUsd),
      message: 'does not support bidAsk',
    },
  ]

  for (const item of cases) {
    const testAdapter = await TestAdapter.startWithMockedCache(
      item.adapter(),
      t.context as TestContext,
    )
    const response = await testAdapter.request({ endpoint: 'test', ...item.data })
    t.is(response.statusCode, 400, item.name)
    t.true(response.body.includes(item.message), item.name)
    await testAdapter.api.close()
  }
})

test.serial('reserved inversion and bidAsk input params fail startup', async (t) => {
  for (const name of ['inversion', 'bidAsk']) {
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
          transport: new ForegroundPriceTransport(),
        }),
      ],
    })

    await t.throwsAsync(TestAdapter.start(adapter, t.context as TestContext), {
      message: new RegExp(`reserved name/alias "${name}"`),
    })
  }
})
