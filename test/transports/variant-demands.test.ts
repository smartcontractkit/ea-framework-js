import test from 'ava'
import { EndpointContext, priceEndpointInputParametersDefinition } from '../../src/adapter'
import { buildAdapterSettings, EmptyCustomSettings } from '../../src/config'
import { metrics } from '../../src/metrics'
import { TransportDependencies } from '../../src/transports'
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

class TestStreamingTransport extends StreamingTransport<TestGenerics> {
  calls: SubscriptionDeltas<TestParams>[] = []
  failures = 0

  getSubscriptionTtlFromConfig(): number {
    return 1000
  }

  async streamHandler(
    _context: EndpointContext<TestGenerics>,
    subscriptions: SubscriptionDeltas<TestParams>,
  ): Promise<void> {
    this.calls.push(subscriptions)
    if (this.failures > 0) {
      this.failures -= 1
      throw new Error('stream failure')
    }
  }
}

const initializeTransport = async (
  transport: TestStreamingTransport,
  getEntries: () => TestParams[],
): Promise<EndpointContext<TestGenerics>> => {
  const settings = buildAdapterSettings({})
  const dependencies = {
    responseCache: {},
    subscriptionSetFactory: {
      buildSet: () => ({
        add: async () => {},
        getAll: async () => getEntries(),
        get: () => undefined,
      }),
    },
  } as unknown as TransportDependencies<TestGenerics>

  await transport.initialize(dependencies, settings, 'test', 'test')
  transport.subscriptionSet = {
    getAll: async () => getEntries(),
  } as unknown as typeof transport.subscriptionSet

  return {
    endpointName: 'test',
    inputParameters,
    adapterSettings: settings,
  } as EndpointContext<TestGenerics>
}

test.serial('streaming transport resubscribes when bidAsk demand changes', async (t) => {
  const transport = new TestStreamingTransport()
  let entries: TestParams[] = [rawParams]
  const context = await initializeTransport(transport, () => entries)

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

test.serial('failed bidAsk resubscribe is retried', async (t) => {
  const transport = new TestStreamingTransport()
  let entries: TestParams[] = [rawParams]
  const context = await initializeTransport(transport, () => entries)

  await transport.backgroundExecute(context)

  entries = [rawParams, bidAskParams]
  transport.failures = 1
  await transport.backgroundExecute(context)
  t.is(transport.calls[1].new.length, 1)
  t.is(transport.calls[1].stale.length, 1)

  transport.retryTime = 0
  await transport.backgroundExecute(context)
  t.is(transport.calls[2].new.length, 1)
  t.is(transport.calls[2].stale.length, 1)
})

test.serial('bidAsk demand changes resubscribe only the affected pair', async (t) => {
  const ethUsd = { base: 'ETH', quote: 'USD' } as TestParams
  const ethBidAsk = { ...ethUsd, bidAsk: true } as unknown as TestParams
  const transport = new TestStreamingTransport()
  let entries: TestParams[] = [rawParams, bidAskParams]
  const context = await initializeTransport(transport, () => entries)

  await transport.backgroundExecute(context)
  t.is(transport.calls[0].new.length, 1)
  t.is(transport.calls[0].stale.length, 0)

  entries = [rawParams, bidAskParams, ethUsd, ethBidAsk]
  await transport.backgroundExecute(context)
  t.is(transport.calls[1].new.length, 1)
  t.is(transport.calls[1].stale.length, 0)
  t.deepEqual(transport.calls[1].new, [ethUsd])

  entries = [rawParams, bidAskParams, ethUsd]
  await transport.backgroundExecute(context)
  t.is(transport.calls[2].new.length, 1)
  t.is(transport.calls[2].stale.length, 1)
  t.deepEqual(transport.calls[2].new, [ethUsd])
  t.deepEqual(transport.calls[2].stale, [ethUsd])
})
