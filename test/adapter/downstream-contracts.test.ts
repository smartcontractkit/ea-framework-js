/**
 * Downstream compatibility contracts for inversion / bidAsk.
 *
 * Changed framework surface covered here:
 * - PriceEndpoint: legacy response, cache key and feed ID unchanged; quote fields preserved by default.
 * - LwbaEndpoint: raw response unchanged; invalid/missing mid is 502 for both raw and inverse.
 * - PriceAdapter includes-inverse read path: legacy result-only inversion unchanged.
 * - Custom AdapterEndpoint: inversionTransform can be supplied as an endpoint param.
 * - Streams shim: cache-key suffix and feed ID stay in lockstep for every variant.
 *
 * Covered by other suites:
 * - HTTP / WS / SSE provider request stripping and writeResults fan-out: test/transports/*.test.ts
 * - PriceEndpoint bidAsk modes, includes guard, endpoint/transport guards: test/adapter/inversion-integration.test.ts
 * - resultValidator / customOutputValidation legacy behavior: test/adapter/endpoint.test.ts, test/lwba.test.ts
 * - builder/streaming resubscribe deltas: test/transports/variant-demands.test.ts
 */
import test from 'ava'
import {
  Adapter,
  AdapterEndpoint,
  EndpointContext,
  LwbaEndpoint,
  LwbaEndpointInputParametersDefinition,
  LwbaResponseDataFields,
  PriceAdapter,
  PriceEndpoint,
  priceEndpointInputParametersDefinition,
  lwbaEndpointInputParametersDefinition,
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

const timestamps = {
  providerDataRequestedUnixMs: 0,
  providerDataReceivedUnixMs: 0,
  providerIndicatedTimeUnixMs: undefined,
}

const cachePollingConfig = {
  CACHE_POLLING_MAX_RETRIES: 20,
  CACHE_POLLING_SLEEP_MS: 10,
}

class TestTransport<T extends TransportGenerics> extends SubscriptionTransport<T> {
  supportsInversion = true
  supportsBidAsk = true
  providerResponse!: TimestampedProviderResult<T>['response']

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async backgroundHandler(
    _context: EndpointContext<T>,
    entries: TypeFromDefinition<T['Parameters']>[],
  ): Promise<void> {
    await Promise.all(
      entries.map((entry) =>
        this.writeResults([{ params: entry, response: this.providerResponse }]),
      ),
    )
  }
}

const priceTransport = (response: TimestampedProviderResult<PriceGenerics>['response']) => {
  const transport = new TestTransport<PriceGenerics>()
  transport.providerResponse = response
  return transport
}

const lwbaTransport = (response: TimestampedProviderResult<LwbaGenerics>['response']) => {
  const transport = new TestTransport<LwbaGenerics>()
  transport.providerResponse = response
  return transport
}

const priceSuccess = (
  data: Record<string, unknown>,
): TimestampedProviderResult<PriceGenerics>['response'] =>
  ({
    data,
    result: data['result'],
    timestamps,
  }) as TimestampedProviderResult<PriceGenerics>['response']

const lwbaSuccess = (
  data: Record<string, unknown>,
): TimestampedProviderResult<LwbaGenerics>['response'] =>
  ({
    data,
    result: null,
    timestamps,
  }) as TimestampedProviderResult<LwbaGenerics>['response']

const startPriceAdapter = async (
  context: TestContext,
  transport: TestTransport<PriceGenerics>,
  options: { includes?: ConstructorParameters<typeof PriceAdapter>[0]['includes'] } = {},
) => {
  const adapter = new PriceAdapter({
    name: 'TEST',
    endpoints: [
      new PriceEndpoint<PriceGenerics>({
        name: 'test',
        inputParameters: priceInputParameters,
        transport,
      }),
    ],
    ...(options.includes ? { includes: options.includes } : {}),
    config: new AdapterConfig({}, { envDefaultOverrides: cachePollingConfig }),
  })
  return TestAdapter.startWithMockedCache(adapter, context)
}

const getCached = async (
  cache: MockCache,
  transport: TestTransport<PriceGenerics>,
  params: Record<string, unknown>,
) =>
  cache.get(
    transport.responseCache.getCacheKey(
      transport.name,
      params as TypeFromDefinition<PriceGenerics['Parameters']>,
    ),
  )

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test.serial(
  'PriceEndpoint legacy response, key, feed ID and quote fields are unchanged',
  async (t) => {
    const transport = priceTransport(priceSuccess({ result: 4, bid: 3, ask: 5, mid: 4 }))
    const testAdapter = await startPriceAdapter(t.context as TestContext, transport)
    const params = { base: 'BTC', quote: 'USD' }

    const response = await testAdapter.request({ endpoint: 'test', ...params })
    const body = response.json() as { result: number; data: { bid: number } }
    t.is(response.statusCode, 200)
    t.is(body.result, 4)
    t.is(body.data.bid, 3)

    const key = transport.responseCache.getCacheKey('test', params as never)
    t.is(key, 'TEST-test-test-{"base":"btc","quote":"usd"}')
    const cached = await getCached(testAdapter.mockCache, transport, params)
    t.is((cached as { data: { bid: number } }).data.bid, 3)
  },
)

test.serial(
  'no-flag writes skip the validator for error results and isolate validator throws',
  async (t) => {
    const transport = priceTransport(priceSuccess({ result: 4 }))
    const testAdapter = await startPriceAdapter(t.context as TestContext, transport)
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

    const ok = await getCached(testAdapter.mockCache, transport, okParams)
    const error = await getCached(testAdapter.mockCache, transport, errorParams)
    const throwing = await getCached(testAdapter.mockCache, transport, throwingParams)

    t.is((ok as { result: number }).result, 4)
    t.is((error as { statusCode: number }).statusCode, 502)
    t.is((error as { errorMessage: string }).errorMessage, 'provider error')
    t.is((throwing as { statusCode: number }).statusCode, 502)
    t.true((throwing as { errorMessage: string }).errorMessage.includes('validator boom'))
    t.deepEqual(seen, ['BTC', 'THROW'])
  },
)

test.serial('LwbaEndpoint raw response is unchanged', async (t) => {
  const transport = lwbaTransport(lwbaSuccess({ bid: 1, mid: 1.1, ask: 1.2 }))
  const adapter = new Adapter({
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
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context as TestContext)
  const params = { base: 'BTC', quote: 'USD' }

  const response = await testAdapter.request({ endpoint: 'test', ...params })
  t.is(response.statusCode, 200)
  t.deepEqual(response.json().data, { bid: 1, mid: 1.1, ask: 1.2 })
  t.is(
    transport.responseCache.getCacheKey('test', params as never),
    'TEST-test-test-{"base":"btc","quote":"usd"}',
  )
})

test.serial('LwbaEndpoint missing mid is 502 for raw and inverse requests', async (t) => {
  const transport = lwbaTransport(
    lwbaSuccess({ bid: 1, ask: 1.2 }) as TimestampedProviderResult<LwbaGenerics>['response'],
  )
  const adapter = new Adapter({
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
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context as TestContext)

  const raw = await testAdapter.request({ endpoint: 'test', base: 'BTC', quote: 'USD' })
  const inverse = await testAdapter.request({
    endpoint: 'test',
    base: 'BTC',
    quote: 'USD',
    inversion: { enabled: true },
  })

  t.is(raw.statusCode, 502)
  t.is(inverse.statusCode, 502)
})

test.serial('LwbaEndpoint inverse inverts the full quote', async (t) => {
  const transport = lwbaTransport(lwbaSuccess({ bid: 1, mid: 1.1, ask: 1.2 }))
  const adapter = new Adapter({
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
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context as TestContext)

  const response = await testAdapter.request({
    endpoint: 'test',
    base: 'BTC',
    quote: 'USD',
    inversion: { enabled: true },
  })

  t.is(response.statusCode, 200)
  const data = response.json().data as { bid: number; mid: number; ask: number }
  t.is(data.bid, 1 / 1.2)
  t.is(data.mid, 1 / 1.1)
  t.is(data.ask, 1)
})

test.serial('includes-inverse read path keeps legacy result-only inversion', async (t) => {
  const transport = priceTransport(priceSuccess({ result: 4, bid: 3, ask: 5, mid: 4 }))
  const testAdapter = await startPriceAdapter(t.context as TestContext, transport, {
    includes: [
      {
        from: 'ETH',
        to: 'BTC',
        includes: [{ from: 'BTC', to: 'ETH', inverse: true }],
      },
    ],
  })

  const response = await testAdapter.request({ endpoint: 'test', base: 'ETH', quote: 'BTC' })

  t.is(response.statusCode, 200)
  t.is(response.json().result, 0.25)
  t.is(response.json().data.result, 0.25)
  t.is(response.json().data.bid, 3)
  t.is(response.json().data.ask, 5)
})

test.serial('custom AdapterEndpoint can supply inversionTransform as a param', async (t) => {
  const transport = priceTransport(priceSuccess({ result: 4 }))
  const adapter = new Adapter({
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
  })
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context as TestContext)

  const response = await testAdapter.request({
    endpoint: 'test',
    base: 'BTC',
    quote: 'USD',
    inversion: { enabled: true },
  })

  t.is(response.statusCode, 200)
  t.is(response.json().result, 0.25)
})

test('mid-only provider quotes are rejected until the EA synthesizes bid/ask', (t) => {
  const result = validatePriceQuote({
    params: { base: 'BTC', quote: 'USD' },
    response: {
      data: { result: 1.1, mid: 1.1 },
      result: 1.1,
      timestamps,
    },
  } as unknown as TimestampedProviderResult<PriceGenerics>)

  const response = result.response as { statusCode?: number; errorMessage?: string }
  t.is(response.statusCode, 502)
  t.true(response.errorMessage?.includes('bid and ask must be finite positive numbers'))
})

test.serial('Streams cache keys and feed IDs stay in lockstep for every variant', async (t) => {
  const transport = priceTransport(priceSuccess({ result: 4 }))
  await startPriceAdapter(t.context as TestContext, transport)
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
    {
      name: 'provider-facing TRY/USD',
      params: { base: 'TRY', quote: 'USD', inversion: { enabled: true }, bidAsk: true },
      expectedFeedId: '{"base":"try","bidAsk":true,"inversion":{"enabled":true},"quote":"usd"}',
    },
  ]

  for (const item of cases) {
    const feedId = calculateFeedId({ adapterSettings }, item.params)
    const cacheKey = transport.responseCache.getCacheKey('test', item.params as never)
    t.is(feedId, item.expectedFeedId, item.name)
    t.is(cacheKey, `TEST-test-test-${item.expectedFeedId}`, item.name)
  }
})
