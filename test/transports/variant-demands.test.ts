import test from 'ava'
import { EndpointContext, priceEndpointInputParametersDefinition } from '../../src/adapter'
import { buildAdapterSettings, EmptyCustomSettings } from '../../src/config'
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

test.before(() => LoggerFactoryProvider.set())

class TestStreamingTransport extends StreamingTransport<TestGenerics> {
  calls: SubscriptionDeltas<TestParams>[] = []
  getSubscriptionTtlFromConfig = (): number => 1000
  streamHandler = async (
    _context: EndpointContext<TestGenerics>,
    subscriptions: SubscriptionDeltas<TestParams>,
  ): Promise<void> => {
    this.calls.push(subscriptions)
  }
  async run(context: EndpointContext<TestGenerics>, entries: TestParams[]): Promise<void> {
    await this.backgroundHandler(context, this.variantResolver.group(entries))
  }
}

test.serial('streaming transport resubscribes when bidAsk demand changes', async (t) => {
  const transport = new TestStreamingTransport()
  const context = {
    endpointName: 'test',
    inputParameters,
    adapterSettings: buildAdapterSettings({}),
  } as EndpointContext<TestGenerics>

  await transport.run(context, [rawParams])
  await transport.run(context, [rawParams, bidAskParams])
  await transport.run(context, [rawParams])

  t.deepEqual(
    transport.calls.map((call) => [call.new.length, call.stale.length]),
    [
      [1, 0],
      [1, 1],
      [1, 1],
    ],
  )
})
