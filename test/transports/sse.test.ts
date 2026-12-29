import { Clock as InstalledClock } from '@sinonjs/fake-timers'
import { installTimers } from '../helper'
import untypedTest, { TestFn } from 'ava'
import axios, { AxiosRequestConfig } from 'axios'
import MockAdapter from 'axios-mock-adapter'
import { Adapter, AdapterEndpoint, EndpointContext } from '../../src/adapter'
import { AdapterConfig, buildAdapterSettings, EmptyCustomSettings } from '../../src/config'
import { SSEConfig, SseTransport } from '../../src/transports'
import { ProviderResult, SingleNumberResultResponse } from '../../src/util'
import { InputParameters } from '../../src/validation'
import { TestAdapter } from '../../src/util/testing-utils'
const { MockEvent, EventSource } = require('mocksse') // eslint-disable-line

const URL = 'http://test.com'
const axiosMock = new MockAdapter(axios)

const test = untypedTest as TestFn<{
  clock: InstalledClock
  testAdapter: TestAdapter
}>

export const inputParameters = new InputParameters({
  base: {
    type: 'string',
    description: 'base',
    required: true,
  },
  quote: {
    type: 'string',
    description: 'quote',
    required: true,
  },
})

type StreamEndpointTypes = {
  Parameters: typeof inputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
  Provider: {
    RequestBody: never
  }
}

export const sseTransport: SseTransport<StreamEndpointTypes> = new SseTransport({
  prepareSSEConnectionConfig: (): SSEConfig => {
    return { url: URL }
  },
  prepareKeepAliveRequest: (): AxiosRequestConfig<never> => {
    const axiosRequestConfig: AxiosRequestConfig<never> = {
      method: 'POST',
      url: `${URL}/ping`,
    }
    return axiosRequestConfig
  },
  prepareSubscriptionRequest: (): AxiosRequestConfig<never> => {
    const axiosConfig: AxiosRequestConfig<never> = {
      method: 'POST',
      url: `${URL}/sub`,
    }
    return axiosConfig
  },
  prepareUnsubscriptionRequest: (): AxiosRequestConfig<never> => {
    const axiosConfig: AxiosRequestConfig<never> = {
      method: 'POST',
      url: `${URL}/unsub`,
    }
    return axiosConfig
  },
  eventListeners: [
    {
      type: 'price',
      parseResponse: (evt: MessageEvent): ProviderResult<StreamEndpointTypes>[] => {
        return [
          {
            params: { base: evt.data.base, quote: evt.data.quote },
            response: {
              data: {
                result: evt.data.price,
              },
              result: evt.data.price,
            },
          },
        ]
      },
    },
  ],
})

export const sseEndpoint = new AdapterEndpoint({
  name: 'test',
  transport: sseTransport,
  inputParameters,
})

const SSE_KEEPALIVE_SLEEP = 5000
const CACHE_MAX_AGE = 4000
const SSE_SUBSCRIPTION_TTL = 10000
const BACKGROUND_EXECUTE_MS_SSE = 5000

// Disable retries to make the testing flow easier
process.env['CACHE_POLLING_MAX_RETRIES'] = '0'

const config = new AdapterConfig(
  {},
  {
    envDefaultOverrides: {
      SSE_KEEPALIVE_SLEEP,
      SSE_SUBSCRIPTION_TTL,
      CACHE_MAX_AGE,
      BACKGROUND_EXECUTE_MS_SSE,
    },
  },
)

const adapter = new Adapter({
  name: 'TEST',
  defaultEndpoint: 'test',
  config,
  endpoints: [sseEndpoint],
})

const mockSSE = () => {
  const mock = new MockEvent({
    url: URL,
    setInterval: 10,
    responses: [
      {
        type: 'price',
        data: { base: 'ETH', quote: 'USD', price: 111 },
        lastEventId: '0000000',
        origin: URL,
      },
    ],
  })
  return mock
}

const mockHTTP = () => {
  axiosMock
    .onPost(`${URL}/sub`)
    .reply(200, {
      message: 'Successfully subscribed to ETH/USD',
    })
    .onPost(`${URL}/unsub`)
    .reply(200, {
      message: 'Successfully unsubscribed from ETH/USD',
    })
    .onPost(`${URL}/ping`)
    .reply(200, {
      message: 'Pong',
    })
}

test('connects to EventSource, subscribes, gets message, unsubscribes and handles misconfigured subscription', async (t) => {
  t.context.clock = installTimers()

  // Mocks SSE events which are handled by the mock EventListener dependency
  mockSSE()
  mockHTTP()

  const base = 'ETH'
  const quote = 'USD'
  const price = 111

  // Start up adapter
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context, {
    eventSource: EventSource,
  })

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: { result: 111 },
      result: price,
      statusCode: 200,
    },
  })

  // Make a request for an unsupported ticker symbol
  const error = await testAdapter.request({
    base: 'NONE',
    quote: 'USD',
  })
  t.is(error.statusCode, 504)

  // Wait until the cache expires, and the subscription is out
  await t.context.clock.tickAsync(11000)

  // Now that the cache is out and the subscription no longer there, this should time out
  const error2 = await testAdapter.request({
    base,
    quote,
  })
  t.is(error2.statusCode, 504)

  t.context.clock.uninstall()
})

const runUnsubThenSub = async (unsubFails: boolean): Promise<string[]> => {
  const order: string[] = []
  const transport = new SseTransport<StreamEndpointTypes>({
    prepareSSEConnectionConfig: () => ({ url: URL }),
    prepareSubscriptionRequest: () => ({ method: 'POST', url: `${URL}/sub` }),
    prepareUnsubscriptionRequest: () => ({ method: 'POST', url: `${URL}/unsub` }),
    eventListeners: [],
  })
  const adapterSettings = buildAdapterSettings({
    overrides: { BACKGROUND_EXECUTE_MS_SSE: 0, SSE_KEEPALIVE_SLEEP: 100000 },
  })
  Object.assign(transport, {
    name: 'test',
    requester: {
      request: async (_key: string, req: AxiosRequestConfig) => {
        order.push(req.url as string)
        if (unsubFails && req.url === `${URL}/unsub`) {
          throw new Error('unsub failed')
        }
        return { data: {} }
      },
    },
    sseConnection: { readyState: 1, OPEN: 1, addEventListener: () => {} },
  })

  const context = {
    endpointName: 'test',
    inputParameters,
    adapterSettings,
  } as unknown as EndpointContext<StreamEndpointTypes>

  await transport.streamHandler(context, {
    desired: [{ base: 'BTC', quote: 'USD' }],
    new: [{ base: 'BTC', quote: 'USD' }],
    stale: [{ base: 'ETH', quote: 'USD' }],
  })
  return order
}

test('SSE unsubscribes before subscribing when both deltas are present', async (t) => {
  t.deepEqual(await runUnsubThenSub(false), [`${URL}/unsub`, `${URL}/sub`])
})

test('SSE still subscribes when the unsubscribe request fails', async (t) => {
  t.deepEqual(await runUnsubThenSub(true), [`${URL}/unsub`, `${URL}/sub`])
})
