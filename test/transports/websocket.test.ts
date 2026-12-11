import { Clock as InstalledClock } from '@sinonjs/fake-timers'
import { installTimers } from '../helper'
import untypedTest, { TestFn } from 'ava'
import { Server } from 'mock-socket'
import WebSocket from 'ws'
import { Adapter, AdapterEndpoint, EndpointContext } from '../../src/adapter'
import { invertPriceQuote, invertSingleValue, validatePriceQuote } from '../../src/adapter/inverse'
import { AdapterConfig, EmptyCustomSettings } from '../../src/config'
import { metrics as eaMetrics } from '../../src/metrics'
import {
  WebSocketClassProvider,
  WebsocketReverseMappingTransport,
  WebSocketTransport,
  type WebSocketTransportConfig,
} from '../../src/transports'
import { SingleNumberResultResponse, sleep } from '../../src/util'
import {
  mockWebSocketProvider,
  runAllUntil,
  runAllUntilTime,
  TestAdapter,
} from '../../src/util/testing-utils'
import { InputParameters } from '../../src/validation'

export const test = untypedTest as TestFn<{
  testAdapter: TestAdapter
  clock: InstalledClock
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

interface ProviderMessage {
  pair: string
  value: number
}

const ENDPOINT_URL = 'wss://test-ws.com/asd'

const CACHE_MAX_AGE = 1000

// Disable retries to make the testing flow easier
process.env['CACHE_POLLING_MAX_RETRIES'] = '0'

const price = 251324

type WebSocketTypes = {
  Parameters: typeof inputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
  Provider: {
    WsMessage: ProviderMessage
  }
}

const BACKGROUND_EXECUTE_MS_WS = 5000

const createAdapter = (
  envDefaultOverrides: Record<string, string | number | symbol>,
  heartbeatHandler?: (
    connection: WebSocket,
    context: EndpointContext<WebSocketTypes>,
  ) => Promise<void> | void,
  pongHandler?: (connection: WebSocket, data: Buffer) => void,
  buildersOverride?: WebSocketTransportConfig<WebSocketTypes>['builders'],
  endpointFactory?: (
    transport: WebSocketTransport<WebSocketTypes>,
  ) => AdapterEndpoint<WebSocketTypes>,
  // eslint-disable-next-line max-params
): Adapter => {
  const websocketTransport = new WebSocketTransport<WebSocketTypes>({
    url: () => ENDPOINT_URL,
    options: () => {
      return {
        headers: {
          'x-auth-token': 'token',
        },
      }
    },
    handlers: {
      message(message) {
        if (!message.pair) {
          return []
        }
        const [base, quote] = message.pair.split('/')
        const quoteMessage = message as ProviderMessage & {
          bid?: number
          ask?: number
          mid?: number
        }
        return [
          {
            params: { base, quote },
            response: {
              data: {
                result: message.value,
                ...(quoteMessage.bid === undefined
                  ? {}
                  : { bid: quoteMessage.bid, ask: quoteMessage.ask, mid: quoteMessage.mid }),
              },
              result: message.value,
              timestamps: {
                providerIndicatedTimeUnixMs: Date.now(),
              },
            },
          },
        ]
      },
      heartbeat: heartbeatHandler,
      pong: pongHandler,
    },
    builders: buildersOverride ?? {
      subscribeMessage: (params) => `S:${params.base}/${params.quote}`,
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint =
    endpointFactory?.(websocketTransport) ??
    new AdapterEndpoint({
      name: 'TEST',
      transport: websocketTransport,
      inputParameters,
    })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        ...envDefaultOverrides,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [webSocketEndpoint],
    config,
  })

  return adapter
}

test.before((t) => {
  t.context.clock = installTimers()
})

test.afterEach((t) => {
  t.context.clock.reset()
})

test.serial('connects to websocket, subscribes, gets message, unsubscribes', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    let counter = 0
    const parseMessage = () => {
      if (counter++ === 0) {
        socket.send(
          JSON.stringify({
            pair: `${base}/${quote}`,
            value: price,
          }),
        )
      }
    }
    socket.on('message', parseMessage)
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  // Wait until the cache expires, and the subscription is out
  const duration =
    Math.ceil(CACHE_MAX_AGE / adapter.config.settings.WS_SUBSCRIPTION_TTL) *
      adapter.config.settings.WS_SUBSCRIPTION_TTL +
    1
  await runAllUntilTime(t.context.clock, duration)

  // Now that the cache is out and the subscription no longer there, this should time out
  const error2 = await testAdapter.request({
    base,
    quote,
  })
  t.is(error2.statusCode, 504)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('filters out undefined subscribe and unsubscribe messages from builders', async (t) => {
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  const messagesReceived: string[] = []

  mockWsServer.on('connection', (socket) => {
    socket.on('message', (data) => {
      messagesReceived.push(typeof data === 'string' ? data : data.toString())
      socket.send(
        JSON.stringify({
          pair: `ETH/DOGE`,
          value: price,
        }),
      )
    })
  })

  const adapter = createAdapter(
    {
      WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
      WS_SUBSCRIPTION_TTL: 60_000,
    },
    undefined,
    undefined,
    {
      subscribeMessage: (params) => {
        return params.base === 'SKIP' ? undefined : `S:${params.base}/${params.quote}`
      },
      unsubscribeMessage: (params) => {
        return params.quote === 'SKIPUNSUB' ? undefined : `U:${params.base}/${params.quote}`
      },
    },
  )

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  // ETH first so the socket gets a subscribe + provider message before SKIP (no subscribe payload).
  await testAdapter.request({ base: 'ETH', quote: 'DOGE' })
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 200)
  await testAdapter.request({ base: 'SKIP', quote: 'DOGE' })
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 200)
  await testAdapter.request({ base: 'ETH', quote: 'SKIPUNSUB' })
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 200)

  t.deepEqual(
    messagesReceived,
    ['S:ETH/DOGE', 'S:ETH/SKIPUNSUB'],
    'after three requests: SKIP yields no subscribe payload; only defined subscribe strings are sent',
  )

  await runAllUntilTime(
    t.context.clock,
    adapter.config.settings.WS_SUBSCRIPTION_TTL + BACKGROUND_EXECUTE_MS_WS * 3 + 100,
  )

  t.deepEqual(
    messagesReceived,
    ['S:ETH/DOGE', 'S:ETH/SKIPUNSUB', 'U:ETH/DOGE', 'U:SKIP/DOGE'],
    'full outbound WS payload sequence: subscribes in order, then per-TTL stale unsubs (no U for SKIPUNSUB quote)',
  )

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('reconnects when url changed', async (t) => {
  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0
  mockWsServer.on('connection', async (socket) => {
    const url = new URL(socket.url)
    const base = url.searchParams.get('test')?.split(',').at(-1)

    await sleep(100)
    connectionCounter++

    socket.send(
      JSON.stringify({
        pair: `${base}/USD`,
        value: price,
      }),
    )
  })

  const transport = new WebSocketTransport<WebSocketTypes>({
    url: (context, desiredSubs) => {
      const gen = `wss://test-ws.com/asd?test=${desiredSubs.map((sub) => sub.base).join(',')}`
      return gen
    },
    handlers: {
      message(message) {
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: {
                result: message.value,
              },
              result: message.value,
            },
          },
        ]
      },
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        WS_SUBSCRIPTION_TTL: 20000,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const testResponse = async (base: string, count: number) => {
    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base, quote: 'USD' },
      expectedCacheSize: count,
      expectedResponse: {
        data: {
          result: price,
        },
        result: price,
        statusCode: 200,
      },
    })
    t.is(connectionCounter, count)
  }

  await testResponse('BTC', 1)
  await testResponse('ETH', 2)
  await testResponse('MATIC', 3)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('reconnects if connection becomes unresponsive', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const WS_SUBSCRIPTION_UNRESPONSIVE_TTL = 1000
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  const labels = {
    feed_id: "{'base':'eth','quote':'doge'}",
    subscription_key: "test-{'base':'eth','quote':'doge'}",
  }

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0
  let messageCounter = 0

  mockWsServer.on('connection', (socket) => {
    connectionCounter++
    socket.on('message', () => {
      messageCounter++
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_TTL: 30000,
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  let metrics = await testAdapter.getMetrics()
  metrics.assert(t, { name: 'ws_subscription_active', labels, expectedValue: 1 })
  metrics.assert(t, { name: 'ws_subscription_total', labels, expectedValue: 1 })
  metrics.assert(t, {
    name: 'ws_message_total',
    labels: { ...labels, direction: 'sent' },
    expectedValue: 1,
  })

  // Advance to next cycle where connection is unhealthy and reconnect
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 100)

  // The connection was opened twice
  t.is(connectionCounter, 2)
  // The subscribe message was sent twice as well, since when we reopened we resubscribed to everything
  t.is(messageCounter, 2)

  // Only one active sub should be recorded
  metrics = await testAdapter.getMetrics()
  metrics.assert(t, { name: 'ws_subscription_active', labels, expectedValue: 1 })
  metrics.assert(t, { name: 'ws_subscription_total', labels, expectedValue: 2 })
  metrics.assert(t, {
    name: 'ws_message_total',
    labels: { ...labels, direction: 'sent' },
    expectedValue: 2,
  })

  process.env['METRICS_ENABLED'] = 'false'
  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('reconnects once connection exceeds MAX_WS_CONNECTION_AGE_SECONDS', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  // Minimum allowed value for the setting
  const MAX_WS_CONNECTION_AGE_SECONDS = 300
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0

  mockWsServer.on('connection', (socket) => {
    connectionCounter++
    const sendPrice = () =>
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    socket.on('message', sendPrice)
    // Keep sending messages well within WS_SUBSCRIPTION_UNRESPONSIVE_TTL so the connection is
    // never considered unresponsive, isolating the max-age-triggered reconnect being tested here.
    const keepAliveInterval = setInterval(sendPrice, 60_000)
    socket.on('close', () => clearInterval(keepAliveInterval))
  })

  const adapter = createAdapter({
    // Kept well above the test duration so the subscription doesn't go stale and interfere
    WS_SUBSCRIPTION_TTL: 400_000,
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 120_000,
    MAX_WS_CONNECTION_AGE_SECONDS,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })
  t.is(connectionCounter, 1)

  // Advance well past the (jittered) max connection age so the transport is forced to reconnect
  await runAllUntilTime(
    t.context.clock,
    MAX_WS_CONNECTION_AGE_SECONDS * 1000 + BACKGROUND_EXECUTE_MS_WS * 2,
  )

  t.is(connectionCounter, 2)

  // A max-age-triggered reconnect is a normal closure (code 1000), unlike an abnormal
  // closure that would be counted as a failover.
  ;(await testAdapter.getMetrics()).assert(t, {
    name: 'ws_connection_closures',
    labels: { code: '1000', url: ENDPOINT_URL },
    expectedValue: 1,
  })

  process.env['METRICS_ENABLED'] = 'false'
  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('reconnects if provider stops sending expected messages', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const WS_SUBSCRIPTION_UNRESPONSIVE_TTL = 1000

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0

  mockWsServer.on('connection', (socket) => {
    let counter = 0
    const parseMessage = () => {
      if (counter++ === 0) {
        socket.send(JSON.stringify({ error: '' }))
      }
    }
    connectionCounter++
    socket.on('message', parseMessage)
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_TTL: 30000,
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const error = await testAdapter.request({
    base,
    quote,
  })
  t.is(error.statusCode, 504)

  // The WS connection sends messages that are not stored in the cache, so we advance the clock until
  // we reach the point where the EA will consider it unhealthy and reconnect.
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 2 + 100)

  // The connection was opened twice
  t.is(connectionCounter, 2)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('should not inflate failover metric while connection is closed', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const WS_SUBSCRIPTION_UNRESPONSIVE_TTL = 120_000
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0

  mockWsServer.on('connection', (socket) => {
    let counter = 0
    const parseMessage = () => {
      if (counter++ === 0) {
        socket.send(JSON.stringify({ error: '' }))
      }
    }
    connectionCounter++
    socket.on('message', parseMessage)
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_TTL: 30_000,
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const error = await testAdapter.request({
    base,
    quote,
  })
  t.is(error.statusCode, 504)

  await runAllUntil(t.context.clock, () => connectionCounter >= 1)
  t.is(connectionCounter, 1)

  await runAllUntilTime(t.context.clock, WS_SUBSCRIPTION_UNRESPONSIVE_TTL + 1000)

  // The connection was closed because it was unresponsive but it wasn't
  // reopened because all the subscriptions expired.
  t.is(connectionCounter, 1)
  ;(await testAdapter.getMetrics()).assert(t, {
    name: 'ws_connection_failover_count',
    labels: {
      transport_name: 'default_single_transport',
      url: ENDPOINT_URL,
    },
    expectedValue: 1,
  })

  // Even after waiting a long time, the connection counter and failover metric
  // should remain the same.
  await runAllUntilTime(t.context.clock, 2 * WS_SUBSCRIPTION_UNRESPONSIVE_TTL)
  t.is(connectionCounter, 1)
  ;(await testAdapter.getMetrics()).assert(t, {
    name: 'ws_connection_failover_count',
    labels: {
      transport_name: 'default_single_transport',
      url: ENDPOINT_URL,
    },
    expectedValue: 1,
  })

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
  process.env['METRICS_ENABLED'] = 'false'
})

test.serial('resubscribes after reconnection if server closes connection', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let connectionCounter = 0
  let messageCounter = 0

  mockWsServer.on('connection', (socket) => {
    connectionCounter++
    socket.on('message', () => {
      messageCounter++
      if (messageCounter === 1) {
        socket.close()
      }
    })
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_TTL: 30000,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const error = await testAdapter.request({
    base,
    quote,
  })
  t.is(error.statusCode, 504)

  // The WS connection should not send any messages to the EA, so we advance the clock until
  // we reach the point where the EA will consider it unhealthy and reconnect.
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 2 + 100)

  // The connection was opened twice
  t.is(connectionCounter, 2)
  // The subscribe message was sent twice as well, since when we reopened we resubscribed to everything
  t.is(messageCounter, 2)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial(
  'does not crash the server when open handler rejects with error or throws',
  async (t) => {
    const base = 'ETH'
    const quote = 'DOGE'
    process.env['METRICS_ENABLED'] = 'true'
    eaMetrics.clear()

    let execution = 0

    // Mock WS
    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    mockWsServer.on('connection', (socket) => {
      socket.on('message', () => {
        socket.send(
          JSON.stringify({
            pair: `${base}/${quote}`,
            value: price,
          }),
        )
      })
    })

    const transport = new WebSocketTransport<WebSocketTypes>({
      url: () => ENDPOINT_URL,
      handlers: {
        async open() {
          return new Promise((res, rej) => {
            if (execution === 0) {
              execution++
              setTimeout(res, 15_000)
            } else {
              res()
            }
            rej(new Error('Error from open handler'))
          })
        },

        message(message) {
          const [curBase, curQuote] = message.pair.split('/')
          return [
            {
              params: { base: curBase, quote: curQuote },
              response: {
                data: {
                  result: message.value,
                },
                result: message.value,
              },
            },
          ]
        },
      },
      builders: {
        subscribeMessage: (params) => ({
          request: 'subscribe',
          pair: `${params.base}/${params.quote}`,
        }),
        unsubscribeMessage: (params) => ({
          request: 'unsubscribe',
          pair: `${params.base}/${params.quote}`,
        }),
      },
    })

    const webSocketEndpoint = new AdapterEndpoint({
      name: 'TEST',
      transport: transport,
      inputParameters,
    })

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          BACKGROUND_EXECUTE_MS_WS,
          WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      defaultEndpoint: 'test',
      config,
      endpoints: [webSocketEndpoint],
    })

    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base, quote },
      expectedResponse: {
        data: {
          result: price,
        },
        result: price,
        statusCode: 200,
      },
    })

    const metrics = await testAdapter.getMetrics()
    metrics.assert(t, {
      name: 'stream_handler_errors',
      labels: {
        adapter_endpoint: 'test',
        transport: 'default_single_transport',
      },
      expectedValue: 1,
    })

    process.env['METRICS_ENABLED'] = 'false'
    await testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()
  },
)

test.serial('does not crash the server when new connection errors', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const transport = new WebSocketTransport<WebSocketTypes>({
    // Changing the url so that the connection will error on initial request
    url: () => `${ENDPOINT_URL}test`,
    handlers: {
      message(message) {
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: {
                result: message.value,
              },
              result: message.value,
            },
          },
        ]
      },
    },
    builders: {
      subscribeMessage: (params) => ({
        request: 'subscribe',
        pair: `${params.base}/${params.quote}`,
      }),
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const error = await testAdapter.request({
    base,
    quote,
  })
  t.is(error.statusCode, 504)

  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 2 + 100)

  const metrics = await testAdapter.getMetrics()
  metrics.assert(t, {
    name: 'ws_connection_errors',
    labels: {
      message: 'undefined',
    },
    expectedValue: 1,
  })

  process.env['METRICS_ENABLED'] = 'false'
  t.pass()
  await testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('closed ws connection should have a 1000 status code', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const WS_SUBSCRIPTION_UNRESPONSIVE_TTL = 1000
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_TTL: 30000,
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.request({
    base,
    quote,
  })

  // The WS connection should not send any messages to the EA, so we advance the clock until
  // we reach the point where the EA will consider it unhealthy and reconnect.
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 2 + 100)

  const metrics = await testAdapter.getMetrics()

  metrics.assert(t, {
    name: 'ws_connection_closures',
    labels: { code: '1000', url: 'wss://test-ws.com/asd' },
    expectedValue: 1,
  })

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('does not hang the background execution if the open handler hangs', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  let execution = 0

  const transport = new WebSocketTransport<WebSocketTypes>({
    url: () => ENDPOINT_URL,
    handlers: {
      async open() {
        return new Promise((res) => {
          if (execution === 0) {
            execution++
            setTimeout(res, 15_000)
          } else {
            res()
          }
        })
      },

      message(message) {
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: {
                result: message.value,
              },
              result: message.value,
            },
          },
        ]
      },
    },
    builders: {
      subscribeMessage: (params) => ({
        request: 'subscribe',
        pair: `${params.base}/${params.quote}`,
      }),
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
        WS_SUBSCRIPTION_TTL: 999_999,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  const metrics = await testAdapter.getMetrics()
  metrics.assert(t, {
    name: 'stream_handler_errors',
    labels: {
      adapter_endpoint: 'test',
      transport: 'default_single_transport',
    },
    expectedValue: 1,
  })

  process.env['METRICS_ENABLED'] = 'false'
  await testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('if defined the close handler is called when the websocket is closed', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  process.env['METRICS_ENABLED'] = 'false'
  let handlerCalled = false

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
    socket.close()
  })

  const transport = new WebSocketTransport<WebSocketTypes>({
    url: () => ENDPOINT_URL,
    handlers: {
      // eslint-disable-next-line @typescript-eslint/no-unused-vars
      close: (event) => {
        handlerCalled = true
      },
      message(message) {
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: {
                result: message.value,
              },
              result: message.value,
            },
          },
        ]
      },
    },
    builders: {
      subscribeMessage: (params) => ({
        request: 'subscribe',
        pair: `${params.base}/${params.quote}`,
      }),
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  await testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()

  t.true(handlerCalled)
})

test.serial(
  'if defined the error handler is called when the websocket emits an error',
  async (t) => {
    const base = 'ETH'
    const quote = 'DOGE'
    process.env['METRICS_ENABLED'] = 'false'
    let handlerCalled = false

    // Mock WS
    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    mockWsServer.on('connection', (socket) => {
      socket.on('message', () => {
        socket.send(
          JSON.stringify({
            pair: `${base}/${quote}`,
            value: price,
          }),
        )
      })
      // Simulate error event after connection
      setTimeout(() => {
        const errorEvent = new Event('error')
        socket.dispatchEvent(errorEvent)
      }, 100)
    })

    const transport = new WebSocketTransport<WebSocketTypes>({
      url: () => ENDPOINT_URL,
      handlers: {
        // eslint-disable-next-line @typescript-eslint/no-unused-vars
        error: (event) => {
          handlerCalled = true
        },
        message(message) {
          const [curBase, curQuote] = message.pair.split('/')
          return [
            {
              params: { base: curBase, quote: curQuote },
              response: {
                data: {
                  result: message.value,
                },
                result: message.value,
              },
            },
          ]
        },
      },
      builders: {
        subscribeMessage: (params) => ({
          request: 'subscribe',
          pair: `${params.base}/${params.quote}`,
        }),
        unsubscribeMessage: (params) => ({
          request: 'unsubscribe',
          pair: `${params.base}/${params.quote}`,
        }),
      },
    })

    const webSocketEndpoint = new AdapterEndpoint({
      name: 'TEST',
      transport: transport,
      inputParameters,
    })

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          BACKGROUND_EXECUTE_MS_WS,
          WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      defaultEndpoint: 'test',
      config,
      endpoints: [webSocketEndpoint],
    })

    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base, quote },
      expectedResponse: {
        data: {
          result: price,
        },
        result: price,
        statusCode: 200,
      },
    })

    await testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()

    t.true(handlerCalled)
  },
)

const createReverseMappingAdapter = (
  envDefaultOverrides?: Record<string, string | number | symbol>,
): Adapter => {
  const websocketTransport: WebsocketReverseMappingTransport<WebSocketTypes, string> =
    new WebsocketReverseMappingTransport<WebSocketTypes, string>({
      url: () => ENDPOINT_URL,
      handlers: {
        message(message) {
          const params = websocketTransport.getReverseMapping(message.pair)
          if (!params) {
            return undefined
          }

          return [
            {
              params,
              response: {
                data: {
                  result: message.value,
                },
                result: message.value,
              },
            },
          ]
        },
      },
      builders: {
        subscribeMessage: (params) => {
          const pair = `${params.base}/${params.quote}`
          websocketTransport.setReverseMapping(pair, params)
          return {
            request: 'subscribe',
            pair,
          }
        },
        unsubscribeMessage: (params) => ({
          request: 'unsubscribe',
          pair: `${params.base}/${params.quote}`,
        }),
      },
    })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: websocketTransport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        ...envDefaultOverrides,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  return adapter
}

test.serial('can set reverse mapping and read from it', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    let counter = 0
    const parseMessage = () => {
      if (counter++ === 0) {
        socket.send(
          JSON.stringify({
            pair: `${base}/${quote}`,
            value: price,
          }),
        )
      }
    }
    socket.on('message', parseMessage)
  })

  const adapter = createReverseMappingAdapter({
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)
  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('sends heartbeat using ping at configured interval', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const HEARTBEAT_INTERVAL = 5000

  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let heartbeatCallCount = 0

  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const adapter = createAdapter(
    {
      WS_HEARTBEAT_INTERVAL_MS: HEARTBEAT_INTERVAL,
    },
    () => {
      heartbeatCallCount++
    },
  )

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  const heartBeatRounds = 2

  await runAllUntilTime(t.context.clock, HEARTBEAT_INTERVAL * heartBeatRounds)

  t.is(heartbeatCallCount, heartBeatRounds)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('stops heartbeat when connection closes', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const HEARTBEAT_INTERVAL = 5000
  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let heartbeatCallCount = 0

  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const adapter = createAdapter(
    {
      WS_HEARTBEAT_INTERVAL_MS: HEARTBEAT_INTERVAL,
    },
    () => {
      heartbeatCallCount++
    },
  )

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  const heartbeatCountBeforeClose = heartbeatCallCount

  testAdapter.api.close()
  mockWsServer.close()

  await runAllUntilTime(t.context.clock, HEARTBEAT_INTERVAL * 2)

  t.is(heartbeatCallCount, heartbeatCountBeforeClose)

  await t.context.clock.runToLastAsync()
})

test.serial('does not heartbeat when handler throws an error', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  const HEARTBEAT_INTERVAL = 5000
  // Mock WS
  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let heartbeatCallCount = 0

  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const adapter = createAdapter(
    {
      WS_HEARTBEAT_INTERVAL_MS: HEARTBEAT_INTERVAL,
    },
    () => {
      heartbeatCallCount++
      throw new Error('Heartbeat handler error')
    },
  )

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })

  const heartBeatRounds = 2

  await runAllUntilTime(t.context.clock, HEARTBEAT_INTERVAL * heartBeatRounds)

  t.is(heartbeatCallCount, heartBeatRounds)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('calls pong handler when a pong frame is received', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  let pongCallCount = 0

  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.send(
        JSON.stringify({
          pair: `${base}/${quote}`,
          value: price,
        }),
      )
    })
  })

  const websocketTransport = new WebSocketTransport<WebSocketTypes>({
    url: () => ENDPOINT_URL,
    options: () => ({ headers: { 'x-auth-token': 'token' } }),
    handlers: {
      message(message) {
        if (!message.pair) {
          return []
        }
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: { result: message.value },
              result: message.value,
              timestamps: { providerIndicatedTimeUnixMs: Date.now() },
            },
          },
        ]
      },
      pong: () => {
        pongCallCount++
      },
    },
    builders: {
      subscribeMessage: (params) => `S:${params.base}/${params.quote}`,
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: websocketTransport,
    inputParameters,
  })

  const config = new AdapterConfig({}, { envDefaultOverrides: { BACKGROUND_EXECUTE_MS_WS } })

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [webSocketEndpoint],
    config,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { base, quote },
    expectedResponse: {
      data: { result: price },
      result: price,
      statusCode: 200,
    },
  })

  websocketTransport.wsConnection?.emit('pong')

  t.is(pongCallCount, 1)

  testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial(
  'increments failover counter on abnormal closure and passes it to url function',
  async (t) => {
    const base = 'ETH'
    const quote = 'DOGE'
    process.env['METRICS_ENABLED'] = 'true'
    eaMetrics.clear()

    const counterValues: number[] = []

    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    mockWsServer.on('connection', (socket) => {
      socket.on('message', () => {
        socket.close({ code: 4000, reason: 'Simulated abnormal closure', wasClean: false })
      })
    })

    const transport = new WebSocketTransport<WebSocketTypes>({
      url: (_context, _desiredSubs, params) => {
        counterValues.push(params.streamHandlerInvocationsWithNoConnection)
        return ENDPOINT_URL
      },
      handlers: {
        message(message) {
          if (!message.pair) {
            return []
          }
          const [curBase, curQuote] = message.pair.split('/')
          return [
            {
              params: { base: curBase, quote: curQuote },
              response: {
                data: {
                  result: message.value,
                },
                result: message.value,
              },
            },
          ]
        },
      },
      builders: {
        subscribeMessage: (params) => ({
          request: 'subscribe',
          pair: `${params.base}/${params.quote}`,
        }),
        unsubscribeMessage: (params) => ({
          request: 'unsubscribe',
          pair: `${params.base}/${params.quote}`,
        }),
      },
    })

    const webSocketEndpoint = new AdapterEndpoint({
      name: 'TEST',
      transport: transport,
      inputParameters,
    })

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          BACKGROUND_EXECUTE_MS_WS,
          WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      defaultEndpoint: 'test',
      config,
      endpoints: [webSocketEndpoint],
    })

    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.request({ base, quote })

    // Each cycle: connect -> subscribe -> server closes with 4000 -> counter increments
    await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 5 + 100)

    // The counter should be strictly increasing due to abnormal close incrementing it
    t.true(counterValues.length >= 3, `Expected at least 3 url calls, got ${counterValues.length}`)

    for (let i = 1; i < counterValues.length; i++) {
      t.true(
        counterValues[i] > counterValues[i - 1],
        `Counter should increase: index ${i} (${counterValues[i]}) should be > index ${i - 1} (${counterValues[i - 1]})`,
      )
    }

    process.env['METRICS_ENABLED'] = 'false'
    await testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()
  },
)

test.serial('cycles between primary and secondary URLs on abnormal closure', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  const PRIMARY_URL = 'wss://primary.test.com/ws'
  const SECONDARY_URL = 'wss://secondary.test.com/ws'
  const urlsConnected: string[] = []

  mockWebSocketProvider(WebSocketClassProvider)

  const mockPrimary = new Server(PRIMARY_URL, { mock: false })
  mockPrimary.on('connection', (socket) => {
    socket.on('message', () => {
      socket.close({ code: 4000, reason: 'Primary abnormal close', wasClean: false })
    })
  })

  const mockSecondary = new Server(SECONDARY_URL, { mock: false })
  mockSecondary.on('connection', (socket) => {
    socket.on('message', () => {
      socket.close({ code: 4001, reason: 'Secondary abnormal close', wasClean: false })
    })
  })

  // This inline URL function is a minimal stand-in for any adapter that uses
  // the counter to alternate between a primary and secondary URL (e.g. Tiingo's
  // wsSelectUrl with a 1:1 ratio). The framework test cannot import wsSelectUrl
  // directly since ea-framework-js has no dependency on external-adapters-js.
  // The production scenario using the actual wsSelectUrl is covered in:
  //   packages/sources/tiingo/test/integration/adapter-ws-reconnect.test.ts
  const transport = new WebSocketTransport<WebSocketTypes>({
    url: (_context, _desiredSubs, params) => {
      const counter = params.streamHandlerInvocationsWithNoConnection
      const zeroIndexed = counter - 1
      const cyclePos = zeroIndexed % 2
      const url = cyclePos < 1 ? PRIMARY_URL : SECONDARY_URL
      urlsConnected.push(url)
      return url
    },
    handlers: {
      message(message) {
        if (!message.pair) {
          return []
        }
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: { result: message.value },
              result: message.value,
            },
          },
        ]
      },
    },
    builders: {
      subscribeMessage: (params) => ({
        request: 'subscribe',
        pair: `${params.base}/${params.quote}`,
      }),
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.request({ base, quote })

  // Run through enough cycles to see URL cycling:
  // counter=0 -> primary, counter=1 -> primary, counter=2 -> secondary,
  // counter=3 -> primary, counter=4 -> secondary, ...
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 6 + 100)

  const primaryCount = urlsConnected.filter((u) => u === PRIMARY_URL).length
  const secondaryCount = urlsConnected.filter((u) => u === SECONDARY_URL).length

  t.true(primaryCount >= 2, `Expected at least 2 primary connections, got ${primaryCount}`)
  t.true(secondaryCount >= 1, `Expected at least 1 secondary connection, got ${secondaryCount}`)

  // After hitting secondary, it should cycle back to primary
  const firstSecondaryIndex = urlsConnected.indexOf(SECONDARY_URL)
  t.true(firstSecondaryIndex >= 0, 'Should have connected to secondary')
  t.true(
    firstSecondaryIndex < urlsConnected.length - 1,
    'Secondary should not be the last connection (should have returned to primary)',
  )
  t.is(
    urlsConnected[firstSecondaryIndex + 1],
    PRIMARY_URL,
    'After secondary, should reconnect to primary',
  )

  await testAdapter.api.close()
  mockPrimary.close()
  mockSecondary.close()
  await t.context.clock.runToLastAsync()
})

test.serial('does not increment failover counter on normal closure (code 1000)', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'

  const counterValues: number[] = []

  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      // Normal closure -- framework should NOT increment the failover counter
      socket.close()
    })
  })

  const transport = new WebSocketTransport<WebSocketTypes>({
    url: (_context, _desiredSubs, params) => {
      counterValues.push(params.streamHandlerInvocationsWithNoConnection)
      return ENDPOINT_URL
    },
    handlers: {
      message(message) {
        if (!message.pair) {
          return []
        }
        const [curBase, curQuote] = message.pair.split('/')
        return [
          {
            params: { base: curBase, quote: curQuote },
            response: {
              data: { result: message.value },
              result: message.value,
            },
          },
        ]
      },
    },
    builders: {
      subscribeMessage: (params) => ({
        request: 'subscribe',
        pair: `${params.base}/${params.quote}`,
      }),
      unsubscribeMessage: (params) => ({
        request: 'unsubscribe',
        pair: `${params.base}/${params.quote}`,
      }),
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: transport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
      },
    },
  )

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    config,
    endpoints: [webSocketEndpoint],
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.request({ base, quote })

  // Run through several background execute cycles where the server closes normally each time
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS * 5 + 100)

  t.true(counterValues.length >= 3, `Expected at least 3 url calls, got ${counterValues.length}`)

  // Counter should remain 0 throughout -- normal closes must not increment it
  for (const value of counterValues) {
    t.is(value, 0, `Counter should stay at 0 after normal close, got ${value}`)
  }

  await testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial('sets ws_connection_failover_count metric on abnormal closure', async (t) => {
  const base = 'ETH'
  const quote = 'DOGE'
  process.env['METRICS_ENABLED'] = 'true'
  eaMetrics.clear()

  mockWebSocketProvider(WebSocketClassProvider)
  const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
  mockWsServer.on('connection', (socket) => {
    socket.on('message', () => {
      socket.close({ code: 4000, reason: 'Abnormal', wasClean: false })
    })
  })

  const adapter = createAdapter({
    WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
  })

  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.request({ base, quote })

  // One background execute cycle: connect -> subscribe -> close 4000 -> counter=1
  await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 100)

  const metrics = await testAdapter.getMetrics()
  metrics.assert(t, {
    name: 'ws_connection_failover_count',
    labels: { transport_name: 'default_single_transport', url: 'wss://test-ws.com/asd' },
    expectedValue: 1,
  })

  process.env['METRICS_ENABLED'] = 'false'
  await testAdapter.api.close()
  mockWsServer.close()
  await t.context.clock.runToLastAsync()
})

test.serial(
  'does not set ws_connection_failover_count metric on normal closure (code 1000)',
  async (t) => {
    const base = 'ETH'
    const quote = 'DOGE'
    process.env['METRICS_ENABLED'] = 'true'
    eaMetrics.clear()

    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    mockWsServer.on('connection', (socket) => {
      socket.on('message', () => {
        // Normal closure -- metric must not be emitted
        socket.close()
      })
    })

    const adapter = createAdapter({
      WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
    })

    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.request({ base, quote })

    await runAllUntilTime(t.context.clock, BACKGROUND_EXECUTE_MS_WS + 100)

    const metrics = await testAdapter.getMetrics()
    // The failover count metric must not appear in the Prometheus output at all
    const metricPresent = [...metrics.map.keys()].some((k) =>
      k.startsWith('ws_connection_failover_count'),
    )
    t.false(
      metricPresent,
      'ws_connection_failover_count should not be emitted after a normal close',
    )

    process.env['METRICS_ENABLED'] = 'false'
    await testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()
  },
)

const createCustomSubscriptionsAdapter = (
  envDefaultOverrides?: Record<string, string | number | symbol>,
): Adapter => {
  const websocketTransport = new WebSocketTransport<WebSocketTypes>({
    url: () => ENDPOINT_URL,
    handlers: {
      message(message) {
        if (!message.pair) {
          return []
        }
        const [base, quote] = message.pair.split('/')
        return [
          {
            params: { base, quote },
            response: {
              data: {
                result: message.value,
              },
              result: message.value,
              timestamps: {
                providerIndicatedTimeUnixMs: Date.now(),
              },
            },
          },
        ]
      },
    },
    builders: {
      customSubscriptionMessages: (_context, subscriptions) => {
        const messages = []
        if (subscriptions.new.length > 0) {
          messages.push({
            pairs: subscriptions.desired.map((s) => `${s.base}/${s.quote}`),
            request: 'subscribe',
          })
        }
        if (subscriptions.stale.length > 0) {
          messages.push({
            pairs: subscriptions.stale.map((s) => `${s.base}/${s.quote}`),
            request: 'unsubscribe',
          })
        }
        return messages
      },
    },
  })

  const webSocketEndpoint = new AdapterEndpoint({
    name: 'TEST',
    transport: websocketTransport,
    inputParameters,
  })

  const config = new AdapterConfig(
    {},
    {
      envDefaultOverrides: {
        BACKGROUND_EXECUTE_MS_WS,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
        WS_SUBSCRIPTION_TTL: 10_000,
        ...envDefaultOverrides,
      },
    },
  )

  return new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [webSocketEndpoint],
    config,
  })
}

test.serial(
  'custom subscription builder sends one subscribe message for multiple feeds',
  async (t) => {
    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    const subscribeMessages: Array<{ request: string; pairs: string[] }> = []

    mockWsServer.on('connection', (socket) => {
      socket.on('message', (rawMsg) => {
        const parsed = JSON.parse(rawMsg.toString())
        if (parsed.request === 'subscribe') {
          subscribeMessages.push(parsed)
          for (const pair of parsed.pairs) {
            socket.send(JSON.stringify({ pair, value: price }))
          }
        }
      })
    })

    const adapter = createCustomSubscriptionsAdapter()
    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base: 'ETH', quote: 'USD' },
      expectedCacheSize: 1,
      expectedResponse: {
        data: { result: price },
        result: price,
        statusCode: 200,
      },
    })

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base: 'BTC', quote: 'USD' },
      expectedCacheSize: 2,
      expectedResponse: {
        data: { result: price },
        result: price,
        statusCode: 200,
      },
    })

    testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()

    t.is(subscribeMessages.length, 2)
    t.deepEqual(subscribeMessages[0].pairs, ['ETH/USD'])
    t.deepEqual(subscribeMessages[1].pairs, ['ETH/USD', 'BTC/USD'])
  },
)

test.serial(
  'custom subscription builder sends one unsubscribe message when feeds go stale',
  async (t) => {
    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    const unsubscribeMessages: Array<{ request: string; pairs: string[] }> = []

    mockWsServer.on('connection', (socket) => {
      socket.on('message', (rawMsg) => {
        const parsed = JSON.parse(rawMsg.toString())
        if (parsed.request === 'subscribe') {
          for (const pair of parsed.pairs) {
            socket.send(JSON.stringify({ pair, value: price }))
          }
        } else if (parsed.request === 'unsubscribe') {
          unsubscribeMessages.push(parsed)
        }
      })
    })

    const adapter = createCustomSubscriptionsAdapter({ WS_SUBSCRIPTION_TTL: 60_000 })
    t.is(adapter.config.settings.WS_SUBSCRIPTION_TTL, 60_000)

    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base: 'ETH', quote: 'USD' },
      expectedCacheSize: 1,
      expectedResponse: {
        data: { result: price },
        result: price,
        statusCode: 200,
      },
    })

    await testAdapter.startBackgroundExecuteThenGetResponse(t, {
      requestData: { base: 'BTC', quote: 'USD' },
      expectedCacheSize: 2,
      expectedResponse: {
        data: { result: price },
        result: price,
        statusCode: 200,
      },
    })

    // Refresh BTC only; ETH subscription TTL is not extended.
    await testAdapter.request({ base: 'BTC', quote: 'USD' })

    await runAllUntil(t.context.clock, () => unsubscribeMessages.length >= 1)

    testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()

    t.is(unsubscribeMessages.length, 1)
    t.deepEqual(unsubscribeMessages[0].pairs, ['ETH/USD'])
  },
)

class QuoteWebSocketEndpoint extends AdapterEndpoint<WebSocketTypes> {
  constructor(transport: WebSocketTransport<WebSocketTypes>) {
    super({
      name: 'test',
      inputParameters,
      transport,
      supportsBidAsk: true,
      quoteFieldsMode: 'opt-in',
    })
    this.inversionTransform = invertSingleValue<WebSocketTypes>
    this.bidAskInversionTransform = invertPriceQuote<WebSocketTypes>
    this.bidAskResultValidator = validatePriceQuote<WebSocketTypes>
  }
}

test.serial(
  'websocket variants write raw, inverse and bidAsk entries from one provider push',
  async (t) => {
    const base = 'BTC'
    const quote = 'USD'
    const value = 1.1

    mockWebSocketProvider(WebSocketClassProvider)
    const mockWsServer = new Server(ENDPOINT_URL, { mock: false })
    mockWsServer.on('connection', (socket) => {
      const sendQuote = () =>
        socket.send(JSON.stringify({ pair: `${base}/${quote}`, value, bid: 1, ask: 1.2, mid: 1.1 }))
      socket.on('message', sendQuote)
      const keepAliveInterval = setInterval(sendQuote, 1000)
      socket.on('close', () => clearInterval(keepAliveInterval))
    })

    const adapter = createAdapter(
      {
        WS_SUBSCRIPTION_TTL: 60_000,
        WS_SUBSCRIPTION_UNRESPONSIVE_TTL: 180_000,
      },
      undefined,
      undefined,
      undefined,
      (transport) => new QuoteWebSocketEndpoint(transport),
    )
    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    const requests = [
      { base, quote },
      { base, quote, inversion: { enabled: true } },
      { base, quote, bidAsk: true },
      { base, quote, bidAsk: true, inversion: { enabled: true } },
    ]
    for (const [index, requestData] of requests.entries()) {
      await testAdapter.startBackgroundExecuteThenGetResponse(t, {
        requestData,
        expectedCacheSize: index + 1,
      })
    }

    const raw = (await testAdapter.request(requests[0])).json() as {
      result: number
      data: { bid?: number }
    }
    const inverse = (await testAdapter.request(requests[1])).json() as {
      result: number
      data: { bid?: number }
    }
    const bidAsk = (await testAdapter.request(requests[2])).json() as {
      result: number
      data: { bid?: number; ask?: number }
    }
    const inverseBidAsk = (await testAdapter.request(requests[3])).json() as {
      result: number
      data: { bid?: number; ask?: number }
    }

    t.is(raw.result, value)
    t.is(raw.data.bid, undefined)
    t.is(inverse.result, 1 / value)
    t.is(inverse.data.bid, undefined)
    t.is(bidAsk.result, value)
    t.is(bidAsk.data.bid, 1)
    t.is(bidAsk.data.ask, 1.2)
    t.is(inverseBidAsk.result, 1 / value)
    t.is(inverseBidAsk.data.bid, 1 / 1.2)
    t.is(inverseBidAsk.data.ask, 1)

    testAdapter.api.close()
    mockWsServer.close()
    await t.context.clock.runToLastAsync()
  },
)
