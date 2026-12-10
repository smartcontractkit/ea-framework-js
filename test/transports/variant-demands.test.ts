import test from 'ava'
import { EndpointContext, priceEndpointInputParametersDefinition } from '../../src/adapter'
import { buildAdapterSettings, EmptyCustomSettings } from '../../src/config'
import { metrics } from '../../src/metrics'
import { TransportDependencies } from '../../src/transports'
import { ProviderVariantResolver } from '../../src/transports/abstract/provider-variants'
import { StreamingTransport, SubscriptionDeltas } from '../../src/transports/abstract/streaming'
import { SingleNumberResultResponse } from '../../src/util'
import { LoggerFactoryProvider } from '../../src/util/logger'
import { InputParameters } from '../../src/validation'
import { TypeFromDefinition } from '../../src/validation/input-params'

const inputParameters = new InputParameters(priceEndpointInputParametersDefinition)

type TestGenerics = {
  Parameters: typeof inputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
}

type TestParams = TypeFromDefinition<TestGenerics['Parameters']>

const rawParams = { base: 'BTC', quote: 'USD' } as TestParams
const bidAskParams = { ...rawParams, bidAsk: true } as unknown as TestParams

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

test('provider variant resolver reports bidAsk demand transitions', (t) => {
  const resolver = new ProviderVariantResolver<TestGenerics>()

  resolver.group([rawParams])
  t.false(resolver.consumeBidAskDemandChange())

  resolver.group([rawParams, bidAskParams])
  t.true(resolver.consumeBidAskDemandChange())
  t.false(resolver.consumeBidAskDemandChange())

  resolver.group([rawParams])
  t.true(resolver.consumeBidAskDemandChange())
})

class TestStreamingTransport extends StreamingTransport<TestGenerics> {
  calls: SubscriptionDeltas<TestParams>[] = []

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async streamHandler(
    _context: EndpointContext<TestGenerics>,
    subscriptions: SubscriptionDeltas<TestParams>,
  ): Promise<void> {
    this.calls.push(subscriptions)
  }
}

test.serial('streaming transport resubscribes when bidAsk demand changes', async (t) => {
  const transport = new TestStreamingTransport()
  const settings = buildAdapterSettings({})
  let entries: TestParams[] = [rawParams]

  const dependencies = {
    responseCache: {},
    subscriptionSetFactory: {
      buildSet: () => ({
        add: async () => {},
        getAll: async () => entries,
        get: () => undefined,
      }),
    },
  } as unknown as TransportDependencies<TestGenerics>

  await transport.initialize(dependencies, settings, 'test', 'test')
  transport.subscriptionSet = {
    getAll: async () => entries,
  } as unknown as typeof transport.subscriptionSet

  const context = {
    endpointName: 'test',
    inputParameters,
    adapterSettings: settings,
  } as EndpointContext<TestGenerics>

  await transport.backgroundExecute(context)
  t.is(transport.calls[0].new.length, 1)
  t.is(transport.calls[0].stale.length, 0)

  entries = [rawParams, bidAskParams]
  await transport.backgroundExecute(context)
  t.is(transport.calls[1].new.length, 1)
  t.is(transport.calls[1].stale.length, 1)

  entries = [rawParams]
  await transport.backgroundExecute(context)
  t.is(transport.calls[2].new.length, 1)
  t.is(transport.calls[2].stale.length, 1)
})
