import { Clock as InstalledClock } from '@sinonjs/fake-timers'
import { installTimers } from '../helper'
import untypedTest, { TestFn } from 'ava'
import axios, { AxiosResponse } from 'axios'
import MockAdapter from 'axios-mock-adapter'
import { FastifyInstance } from 'fastify'
import {
  Adapter,
  AdapterEndpoint,
  EndpointContext,
  PriceAdapter,
  PriceEndpoint,
  priceEndpointInputParametersDefinition,
} from '../../src/adapter'
import { calculateHttpRequestKey } from '../../src/cache'
import { AdapterConfig, EmptyCustomSettings, buildAdapterSettings } from '../../src/config'
import { metrics as eaMetrics } from '../../src/metrics'
import { RateLimitingStrategy } from '../../src/rate-limiting/factory'
import { HttpTransport } from '../../src/transports'
import { ProviderResult, SingleNumberResultResponse, sleep } from '../../src/util'
import { InputParameters } from '../../src/validation'
import {
  MockCache,
  TestAdapter,
  assertEqualResponses,
  runAllUntil,
  runAllUntilTime,
} from '../../src/util/testing-utils'

const test = untypedTest as TestFn<{
  clock: InstalledClock
  testAdapter: TestAdapter
  api: FastifyInstance | undefined
}>

const URL = 'http://test-url.com'
const endpoint = '/price'
const axiosMock = new MockAdapter(axios)

interface ProviderRequestBody {
  pairs: Array<{
    base: string
    quote: string
  }>
}

interface ProviderResponseBody {
  prices: Array<{
    pair: string
    price: number
  }>
}

interface ProviderVolumeResponseBody {
  volumes: Array<{
    pair: string
    volume: number
  }>
}

test.before((t) => {
  t.context.clock = installTimers()
})

test.afterEach(async (t) => {
  t.context.clock.reset()
  await t.context.testAdapter?.api.close()
})

const inputParameters = new InputParameters({
  from: {
    type: 'string',
    description: 'from',
    required: true,
  },
  to: {
    type: 'string',
    description: 'to',
    required: true,
  },
})

type HttpTransportTypes = {
  Parameters: typeof inputParameters.definition
  Response: SingleNumberResultResponse
  Settings: EmptyCustomSettings
  Provider: {
    RequestBody: ProviderRequestBody
    ResponseBody: ProviderResponseBody
  }
}

type HttpVolumeTransportTypes = HttpTransportTypes & {
  Provider: {
    ResponseBody: ProviderVolumeResponseBody
  }
}

const quoteInputParameters = new InputParameters(priceEndpointInputParametersDefinition)

interface ProviderQuoteResponseBody {
  quotes: Array<{
    pair: string
    price: number
    bid: number
    ask: number
    mid: number
  }>
}

type HttpQuoteTransportTypes = {
  Parameters: typeof quoteInputParameters.definition
  Response: {
    Result: number
    Data: { result: number; bid?: number; ask?: number; mid?: number }
  }
  Settings: EmptyCustomSettings
  Provider: {
    RequestBody: ProviderRequestBody
    ResponseBody: ProviderQuoteResponseBody
  }
}
const BACKGROUND_EXECUTE_MS_HTTP = 1000

class MockHttpQuoteTransport extends HttpTransport<HttpQuoteTransportTypes> {
  seenParams: { base: string; quote: string }[] = []

  constructor() {
    super({
      prepareRequests: (params) => {
        this.seenParams.push(...params.map((p) => ({ base: p.base, quote: p.quote })))
        return {
          params,
          request: {
            baseURL: URL,
            url: '/quote',
            method: 'POST',
            data: {
              pairs: params.map((p) => ({ base: p.base, quote: p.quote })),
            },
          },
        }
      },
      parseResponse: (
        _params,
        res: AxiosResponse<ProviderQuoteResponseBody>,
      ): ProviderResult<HttpQuoteTransportTypes>[] =>
        res.data.quotes?.map((q) => {
          const [base, quote] = q.pair.split('/')
          return {
            params: { base, quote },
            response: {
              data: { result: q.price, bid: q.bid, ask: q.ask, mid: q.mid },
              result: q.price,
            },
          }
        }) || [],
    })
  }
}

class MockHttpTransport extends HttpTransport<HttpTransportTypes> {
  backgroundExecuteCalls = 0

  constructor(private callSuper = false) {
    super({
      prepareRequests: (params) => ({
        params,
        request: {
          baseURL: URL,
          url: '/price',
          method: 'POST',
          data: {
            pairs: params.map((p) => ({ base: p.from, quote: p.to })),
          },
        },
        cost: requestCost,
      }),
      parseResponse: (
        params,
        res: AxiosResponse<ProviderResponseBody>,
      ): ProviderResult<HttpTransportTypes>[] =>
        res.data.prices?.map((p) => {
          const [from, to] = p.pair.split('/')
          return {
            params: { from, to },
            response: {
              data: {
                result: p.price,
              },
              result: p.price,
            },
          }
        }) || [],
    })
  }

  override async backgroundExecute(context: EndpointContext<HttpTransportTypes>): Promise<void> {
    const entries = await this.subscriptionSet.getAll()
    if (entries.length) {
      this.backgroundExecuteCalls++
    }
    if (this.callSuper) {
      return super.backgroundExecute(context)
    }
  }
}

// Disable retries to make the testing flow easier
process.env['CACHE_POLLING_MAX_RETRIES'] = '0'
process.env['RETRY'] = '0'
process.env['BACKGROUND_EXECUTE_MS_HTTP'] = BACKGROUND_EXECUTE_MS_HTTP.toString()
process.env['API_TIMEOUT'] = '0'

const from = 'ETH'
const to = 'USD'
const price = 1234
const volume = 4567
const requestCost = 2 // Static API credit cost of the request
const quotePrice = 1.1

axiosMock
  .onPost(URL + endpoint, {
    pairs: [
      {
        base: from,
        quote: to,
      },
    ],
  })
  .reply(200, {
    prices: [
      {
        pair: `${from}/${to}`,
        price,
      },
    ],
  })
  .onPost(URL + endpoint, {
    pairs: [
      {
        base: 'ERR',
        quote: to,
      },
    ],
  })
  .reply(500, 'There was an unexpected issue')

axiosMock
  .onPost(`${URL}/quote`, {
    pairs: [{ base: from, quote: to }],
  })
  .reply(200, {
    quotes: [{ pair: `${from}/${to}`, price: quotePrice, bid: 1, ask: 1.2, mid: 1.1 }],
  })

test.serial('HTTP transport fans out raw, inverse and bidAsk variants', async (t) => {
  const transport = new MockHttpQuoteTransport()
  const adapter = new PriceAdapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [
      new PriceEndpoint<HttpQuoteTransportTypes>({
        name: 'test',
        inputParameters: quoteInputParameters,
        transport,
        supportsBidAsk: true,
        quoteFieldsMode: 'opt-in',
      }),
    ],
  })
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  const rawParams = { base: from, quote: to }
  const inverseParams = { ...rawParams, inversion: { enabled: true } }
  const bidAskParams = { ...rawParams, bidAsk: true }
  const inverseBidAskParams = { ...inverseParams, bidAsk: true }

  for (const params of [rawParams, inverseParams, bidAskParams, inverseBidAskParams]) {
    t.is((await testAdapter.request(params)).statusCode, 504)
  }
  await testAdapter.waitForCache(4)

  t.is((await testAdapter.request(rawParams)).json().result, quotePrice)
  t.is((await testAdapter.request(inverseParams)).json().result, 1 / quotePrice)
  t.is((await testAdapter.request(bidAskParams)).json().data.bid, 1)
  const inverseBidAsk = (await testAdapter.request(inverseBidAskParams)).json() as {
    result: number
    data: { bid: number; ask: number; mid: number }
  }
  t.is(inverseBidAsk.result, 1 / quotePrice)
  t.is(inverseBidAsk.data.bid, 1 / 1.2)
  t.is(inverseBidAsk.data.ask, 1)

  t.true(transport.seenParams.length > 0)
  for (const params of transport.seenParams) {
    t.false('inversion' in params)
    t.false('bidAsk' in params)
  }
})

test.serial('sends request to DP and returns response', async (t) => {
  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [
      new AdapterEndpoint({
        name: 'test',
        inputParameters,
        transport: new MockHttpTransport(true),
      }),
    ],
  })

  // Start the adapter
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)
  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: { from, to },
    expectedResponse: {
      data: {
        result: price,
      },
      result: price,
      statusCode: 200,
    },
  })
})

test.serial(
  'per minute rate limit of 4 with one batch transport results in a call every 15s',
  async (t) => {
    const rateLimit1m = 4
    const WARMUP_SUBSCRIPTION_TTL = 100_000 // Over 1 minute, below 2 minutes

    const subtest = async (strategy: RateLimitingStrategy, expectedValue: number) => {
      const transport = new MockHttpTransport(true)
      const config = new AdapterConfig(
        {},
        {
          envDefaultOverrides: {
            WARMUP_SUBSCRIPTION_TTL,
            CACHE_MAX_AGE: 0,
            RATE_LIMITING_STRATEGY: strategy,
          },
        },
      )

      const adapter = new Adapter({
        name: 'TEST',
        defaultEndpoint: 'test',
        config,
        endpoints: [
          new AdapterEndpoint({
            name: 'test',
            inputParameters,
            transport: transport,
          }),
        ],
        rateLimiting: {
          tiers: {
            default: {
              rateLimit1m,
            },
          },
        },
      })

      // Start the adapter
      const testAdapter = await TestAdapter.start(adapter, t.context)

      // Expect the first response to time out
      // The polling behavior is tested in the cache tests, so this is easier here.
      const error = await testAdapter.request({ from, to })
      t.is(error.statusCode, 504)

      // Advance the clock a few minutes and check that the amount of calls is as expected
      const timeToSleep = 3 * 60 * 1000 // 3m
      await runAllUntilTime(t.context.clock, timeToSleep)

      t.is(transport.backgroundExecuteCalls, expectedValue)
    }

    let expected = rateLimit1m * Math.ceil(WARMUP_SUBSCRIPTION_TTL / 60_000)
    await subtest(RateLimitingStrategy.FIXED_INTERVAL, expected)

    /**
     * The expected number of requests using burst limiter is at follows:
     * - At minute 0, a burst of N requests will be fired, until the number of used API credits equals or exceeds `rateLimit1m`.
     * - The next request after those will be attempted immediately, only to hit the rate limiter blocking sleep.
     * - This will be repeated at the beginning of each minute interval (hence the rounding up when dividing the TTL).
     * - Finally, the +1 for the burst strategy will be the last request that was attempted to be fired then blocked,
     *     and by the time it's fired the subscription is no longer active.
     */
    expected = Math.ceil(rateLimit1m / requestCost) * Math.ceil(WARMUP_SUBSCRIPTION_TTL / 60_000)
    await subtest(RateLimitingStrategy.BURST, expected + 1)
  },
)

test.serial(
  'per second limit of 1 with one batch transport results in a call every 1000ms',
  async (t) => {
    const rateLimit1s = 1

    const subtest = async (strategy: RateLimitingStrategy, expectedValue: number) => {
      const transport = new MockHttpTransport(true)
      const config = new AdapterConfig(
        {},
        {
          envDefaultOverrides: {
            WARMUP_SUBSCRIPTION_TTL: 100000,
            RATE_LIMITING_STRATEGY: strategy,
          },
        },
      )

      const adapter = new Adapter({
        name: 'TEST',
        defaultEndpoint: 'test',
        config,
        endpoints: [
          new AdapterEndpoint({
            name: 'test',
            inputParameters,
            transport: transport,
          }),
        ],
        rateLimiting: {
          tiers: {
            default: {
              rateLimit1s,
            },
          },
        },
      })

      // Start the adapter
      const testAdapter = await TestAdapter.start(adapter, t.context)

      // Expect the first response to time out
      // The polling behavior is tested in the cache tests, so this is easier here.
      const error = await testAdapter.request({ from, to })
      t.is(error.statusCode, 504)

      // Run for an entire minute and check that the values are as expected
      await runAllUntilTime(t.context.clock, 60 * 1000 + 100)
      // The + 1 is from the final request that was attempted to be fired, and sent in the next window
      t.is(transport.backgroundExecuteCalls, expectedValue)
    }

    let expected = 60 * rateLimit1s + 1
    await subtest(RateLimitingStrategy.FIXED_INTERVAL, expected)
    // For burst rate limiter, we need to divide the credit limit to the cost of one request
    expected = 60 * Math.ceil(rateLimit1s / requestCost) + 1
    await subtest(RateLimitingStrategy.BURST, expected)
  },
)

test.serial(
  'per second limit of 1 with two batch transports that make the same request results in a call every 2000ms for each',
  async (t) => {
    const rateLimit1s = 1
    const transportA = new MockHttpTransport(true)
    const transportB = new MockHttpTransport(true)

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          WARMUP_SUBSCRIPTION_TTL: 100000,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      config,
      endpoints: [
        new AdapterEndpoint({
          name: 'A',
          inputParameters,
          transport: transportA,
        }),
        new AdapterEndpoint({
          name: 'B',
          inputParameters,
          transport: transportB,
        }),
      ],
      rateLimiting: {
        tiers: {
          default: {
            rateLimit1s,
          },
        },
      },
    })

    // Start the adapter
    const testAdapter = await TestAdapter.start(adapter, t.context)

    const makeRequest = (endpointParam: string) =>
      testAdapter.request({
        endpoint: endpointParam,
        from,
        to,
      })

    // Expect the first response to time out
    const errorA = await makeRequest('A')
    t.is(errorA?.statusCode, 504)

    // Do the same thing for transport B
    const errorB = await makeRequest('B')
    t.is(errorB?.statusCode, 504)

    await runAllUntilTime(t.context.clock, 20 * 1000)
    // The + 1 is from the final request that was attempted to be fired, and sent in the next window
    t.is(transportA.backgroundExecuteCalls, 10 * rateLimit1s + 1)
    t.is(transportB.backgroundExecuteCalls, 10 * rateLimit1s)
  },
)

test.serial(
  'per second limit of 1 with two batch transports results in a call every 2000ms for each',
  async (t) => {
    const rateLimit1s = 1
    const transportA = new MockHttpTransport(true)
    const transportB = new MockHttpTransport(true)

    axiosMock
      .onPost(URL + endpoint, {
        pairs: [
          {
            base: `${from}A`,
            quote: to,
          },
        ],
      })
      .reply(200, {
        prices: [
          {
            pair: `${from}A/${to}`,
            price,
          },
        ],
      })
      .onPost(URL + endpoint, {
        pairs: [
          {
            base: `${from}B`,
            quote: to,
          },
        ],
      })
      .reply(200, {
        prices: [
          {
            pair: `${from}B/${to}`,
            price,
          },
        ],
      })

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          WARMUP_SUBSCRIPTION_TTL: 100000,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      config,
      endpoints: [
        new AdapterEndpoint({
          name: 'A',
          inputParameters,
          transport: transportA,
        }),
        new AdapterEndpoint({
          name: 'B',
          inputParameters,
          transport: transportB,
        }),
      ],
      rateLimiting: {
        tiers: {
          default: {
            rateLimit1s,
          },
        },
      },
    })

    // Start the adapter
    const testAdapter = await TestAdapter.start(adapter, t.context)

    const makeRequest = (endpointParam: string) =>
      testAdapter.request({
        endpoint: endpointParam,
        from: from + endpointParam,
        to,
      })

    // Expect the first response to time out
    const errorA = await makeRequest('A')
    t.is(errorA?.statusCode, 504)

    // Do the same thing for transport B
    const errorB = await makeRequest('B')
    t.is(errorB?.statusCode, 504)

    // Run for a minute (59s actually, it'll start at 0 and go on regular intervals)
    await runAllUntilTime(t.context.clock, 10 * 1000)
    // The + 1 is from the final request that was attempted to be fired, and sent in the next window
    t.is(transportA.backgroundExecuteCalls, 5 * rateLimit1s + 1)
    t.is(transportB.backgroundExecuteCalls, 5 * rateLimit1s)
  },
)

test.serial('DP request fails, EA returns 502 cached error', async (t) => {
  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [
      new AdapterEndpoint({
        name: 'test',
        inputParameters,
        transport: new MockHttpTransport(true),
      }),
    ],
  })
  // Create mocked cache so we can listen when values are set
  // This is a more reliable method than expecting precise clock timings
  const mockCache = new MockCache(adapter.config.settings.CACHE_MAX_ITEMS)

  // Start the adapter
  const testAdapter = await TestAdapter.start(adapter, t.context, {
    cache: mockCache,
  })

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: {
      from: 'ERR',
      to,
    },
    expectedResponse: {
      errorMessage: 'Provider request failed with status 500: "There was an unexpected issue"',
      statusCode: 502,
    },
  })
})

test.serial('requests from different transports are NOT coalesced', async (t) => {
  const transportA = new MockHttpTransport(true)
  const transportB = new (class extends HttpTransport<HttpVolumeTransportTypes> {
    backgroundExecuteCalls = 0

    constructor() {
      super({
        prepareRequests: (params) => ({
          params,
          request: {
            baseURL: URL,
            url: '/volume',
            method: 'POST',
            data: {
              pairs: params.map((p) => ({ base: p.from, quote: p.to })),
            },
          },
        }),
        parseResponse: (
          params,
          res: AxiosResponse<ProviderVolumeResponseBody>,
        ): ProviderResult<HttpVolumeTransportTypes>[] =>
          res.data.volumes?.map((p) => {
            const [base, quote] = p.pair.split('/')
            return {
              params: { from: base, to: quote },
              response: {
                data: {
                  result: p.volume,
                },
                result: p.volume,
              },
            }
          }) || [],
      })
    }
    override async backgroundExecute(
      context: EndpointContext<HttpVolumeTransportTypes>,
    ): Promise<void> {
      const entries = await this.subscriptionSet.getAll()
      if (entries.length) {
        this.backgroundExecuteCalls++
      }
      return super.backgroundExecute(context)
    }
  })()

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'testA',
    endpoints: [
      new AdapterEndpoint({
        name: 'testA',
        inputParameters,
        transport: transportA,
      }),
      new AdapterEndpoint({
        name: 'testB',
        inputParameters,
        transport: transportB,
      }),
    ],
  })

  // Start the adapter
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  axiosMock
    .onPost(`${URL}/volume`, {
      pairs: [
        {
          base: from,
          quote: to,
        },
      ],
    })
    .reply(200, {
      volumes: [
        {
          pair: `${from}/${to}`,
          volume,
        },
      ],
    })

  const makeRequest = (endpointParam: string) =>
    testAdapter.request({
      from,
      to,
      endpoint: endpointParam,
    })

  // Expect the first response to time out
  // The polling behavior is tested in the cache tests, so this is easier here.
  const errorA = await makeRequest('testA')
  const errorB = await makeRequest('testB')
  t.is(errorA?.statusCode, 504)
  t.is(errorB?.statusCode, 504)

  // Advance clock so that the batch warmer executes once again and wait for the cache to be set
  await runAllUntil(t.context.clock, () => testAdapter.mockCache.cache.size > 1)

  // Second request should find the response in the cache
  const responseA = await makeRequest('testA')
  const responseB = await makeRequest('testB')

  t.is(responseA.statusCode, 200)
  assertEqualResponses(t, responseA.json(), {
    data: {
      result: price,
    },
    result: price,
    statusCode: 200,
  })
  t.is(responseB.statusCode, 200)
  assertEqualResponses(t, responseB.json(), {
    data: {
      result: volume,
    },
    result: volume,
    statusCode: 200,
  })
})

test.serial('requests for the same transport are coalesced', async (t) => {
  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [
      new AdapterEndpoint({
        name: 'test',
        inputParameters,
        transport: new MockHttpTransport(true),
      }),
    ],
  })

  axiosMock
    .onPost(endpoint, {
      pairs: [
        {
          base: 'COALESCE2',
          quote: to,
        },
      ],
    })
    .replyOnce(async () => {
      await sleep(BACKGROUND_EXECUTE_MS_HTTP)
      return [
        200,
        {
          prices: [
            {
              pair: `coalesce2/${to}`,
              price,
            },
          ],
        },
      ]
    })

  // Start the adapter
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: {
      from: 'COALESCE2',
      to,
    },
  })
})

test.serial(
  'requester queue rejects oldest in the queue and adds new if capacity is reached',
  async (t) => {
    // This test will cover requests in all states:
    //   - In flight
    //   - Next in line to be executed, sleeping to avoid rate limiting
    //   - Rejected because of queue overflow
    //   - Queued
    const numbers = [1, 2, 3, 4]

    const config = new AdapterConfig(
      {},
      {
        envDefaultOverrides: {
          // These mean the first request will be queued and immediately fired,
          // the second will be queued, and the third will replace the second in the queue.
          MAX_HTTP_REQUEST_QUEUE_LENGTH: 1,
          RATE_LIMIT_CAPACITY_MINUTE: 1,
        },
      },
    )

    const adapter = new Adapter({
      name: 'TEST',
      defaultEndpoint: 'test',
      config,
      endpoints: numbers.map(
        (n) =>
          new AdapterEndpoint({
            name: `${n}`,
            inputParameters,
            transport: new MockHttpTransport(true),
          }),
      ),
    })

    // Mock valid responses for the requests we'll send
    for (const number of numbers) {
      axiosMock
        .onPost(URL + endpoint, {
          pairs: [
            {
              base: `symbol${number}`,
              quote: to,
            },
          ],
        })
        .reply(async () => {
          await sleep(2 * 60000)
          return [
            200,
            {
              prices: [
                {
                  pair: `symbol${number}/${to}`,
                  price,
                },
              ],
            },
          ]
        })
    }

    // Advance the clock for a second so we can do all this logic and the interval break doesn't occur right in the middle
    t.context.clock.tick(1000)

    // Start the adapter
    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

    const makeRequest = (number: number) =>
      testAdapter.request({
        from: `symbol${number}`,
        to,
        endpoint: `${number}`,
      })

    // Send an initial request for all our numbers to ensure they're part of the subscription set
    for (const number of numbers) {
      // Expect the first response to time out
      // The polling behavior is tested in the cache tests, so this is easier here.
      const error = await makeRequest(number)
      t.is(error.statusCode, 504)
    }

    // Advance clock so that the batch warmer executes
    await t.context.clock.tickAsync(60_000)

    // Request for the last 2 requests should be fulfilled, since the first one will have been kicked off the queue
    const error3 = await makeRequest(3)
    t.is(error3?.statusCode, 429)
    assertEqualResponses(t, error3.json(), {
      errorMessage:
        'The EA was unable to execute the request to fetch the requested data from the DP because the request queue overflowed. This likely indicates that a higher API tier is needed.',
      statusCode: 429,
    })
  },
)

test.serial(
  'requester waits to send next request if under rate limits but bursts are disabled',
  async (t) => {
    process.env['METRICS_ENABLED'] = 'true'
    const subtest = async (strategy: RateLimitingStrategy, expectedValue: number) => {
      eaMetrics.clear()
      const config = new AdapterConfig(
        {},
        {
          envDefaultOverrides: {
            // These mean the first request will be queued and immediately fired,
            // the second will be queued, and the third will replace the second in the queue.
            RATE_LIMIT_CAPACITY_MINUTE: 2,
            RATE_LIMITING_STRATEGY: strategy,
          },
        },
      )

      const adapter = new Adapter({
        name: 'TEST',
        defaultEndpoint: 'test',
        config,
        endpoints: [
          new AdapterEndpoint({
            name: 'test',
            inputParameters,
            transport: new MockHttpTransport(true),
          }),
        ],
      })

      axiosMock
        .onPost(endpoint, {
          pairs: [
            {
              base: from,
              quote: to,
            },
          ],
        })
        .reply(200, {
          volumes: [
            {
              pair: `${from}/${to}`,
              volume,
            },
          ],
        })

      // Advance the clock for a second so we can do all this logic and the interval break doesn't occur right in the middle
      t.context.clock.tick(1000)

      // Start the adapter
      const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

      const error = await testAdapter.request({
        from,
        to,
      })
      t.is(error.statusCode, 504)

      // Advance the clock by some ms, but less than the limit per second
      await runAllUntilTime(t.context.clock, 2000)

      const metrics = await testAdapter.getMetrics()
      metrics.assert(t, {
        name: 'data_provider_requests',
        expectedValue,
        labels: {
          method: 'POST',
          provider_status_code: '200',
        },
      })

      await testAdapter.api.close()
    }

    // With the burst rate limiter, the result should be 2 requests divided by the cost, since we're advancing the clock
    // less time than the per minute interval, but we're still in the same minute window and have capacity
    await subtest(RateLimitingStrategy.BURST, 2 / requestCost)
    // The fixed interval rate limiter on the other hand should not have executed the same request yet, since it
    // will wait for 30s before actually getting the result
    // await subtest(RateLimitingStrategy.FIXED_INTERVAL, 1)
    process.env['METRICS_ENABLED'] = 'false'
  },
)

test.serial('requester retries request after initial failure', async (t) => {
  process.env['METRICS_ENABLED'] = 'true'
  process.env['RETRY'] = '1'
  eaMetrics.clear()

  const adapter = new Adapter({
    name: 'TEST',
    defaultEndpoint: 'test',
    endpoints: [
      new AdapterEndpoint({
        name: 'test',
        inputParameters,
        transport: new MockHttpTransport(true),
      }),
    ],
  })

  let requestCount = 0
  axiosMock
    .onPost(endpoint, {
      pairs: [
        {
          base: `${from}retry`,
          quote: to,
        },
      ],
    })
    .reply(() => {
      if (requestCount === 0) {
        requestCount++
        return [500]
      } else {
        return [
          200,
          {
            prices: [
              {
                pair: `${from}retry/${to}`,
                price,
              },
            ],
          },
        ]
      }
    })

  // Start the adapter
  const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)

  await testAdapter.startBackgroundExecuteThenGetResponse(t, {
    requestData: {
      from: `${from}retry`,
      to,
    },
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
    name: 'data_provider_requests',
    expectedValue: 1,
    labels: {
      method: 'POST',
      provider_status_code: '500',
    },
  })

  await testAdapter.api.close()

  // The fixed interval rate limiter on the other hand should not have executed the same request yet, since it
  // will wait for 30s before actually getting the result
  // await subtest(RateLimitingStrategy.FIXED_INTERVAL, 1)
  process.env['METRICS_ENABLED'] = 'false'
  process.env['RETRY'] = '0'
})

test.serial(
  'requester coalesces requests across endpoints if the endpoint name override is provided',
  async (t) => {
    process.env['METRICS_ENABLED'] = 'true'
    process.env['RETRY'] = '1'
    eaMetrics.clear()

    const buildTransport = (path: 'price' | 'volume') =>
      new HttpTransport<{
        Parameters: typeof inputParameters.definition
        Response: SingleNumberResultResponse
        Settings: EmptyCustomSettings
        Provider: {
          RequestBody: ProviderRequestBody
          ResponseBody: {
            data: Array<{
              pair: string
              price: number
              volume: number
            }>
          }
        }
      }>({
        prepareRequests: (params) => ({
          params,
          endpointNameOverride: 'crypto_data',
          request: {
            baseURL: URL,
            url: '/price',
            method: 'POST',
            data: {
              pairs: params.map((p) => ({ base: p.from, quote: p.to })),
            },
          },
        }),
        parseResponse: (params, res) =>
          res.data.data?.map((p) => {
            const [_from, _to] = p.pair.split('/')
            return {
              params: { from: _from, to: _to },
              response: {
                data: {
                  result: p[path],
                },
                result: p[path],
              },
            }
          }) || [],
      })

    const adapter = new Adapter({
      name: 'TEST',
      defaultEndpoint: 'test',
      endpoints: [
        new AdapterEndpoint({
          name: 'price',
          inputParameters,
          transport: buildTransport('price'),
        }),
        new AdapterEndpoint({
          name: 'volume',
          inputParameters,
          transport: buildTransport('volume'),
        }),
      ],
    })

    axiosMock
      .onPost(endpoint, {
        pairs: [
          {
            base: `${from}overrideEndpoint`,
            quote: to,
          },
        ],
      })
      .reply(async () => {
        await sleep(100)
        return [
          200,
          {
            data: [
              {
                pair: `${from}overrideEndpoint/${to}`,
                price: 1234,
                volume: 5678,
              },
            ],
          },
        ]
      })

    // Start the adapter
    const testAdapter = await TestAdapter.startWithMockedCache(adapter, t.context)
    await testAdapter.request({
      endpoint: 'price',
      from: `${from}overrideEndpoint`,
      to,
    })
    await testAdapter.request({
      endpoint: 'volume',
      from: `${from}overrideEndpoint`,
      to,
    })

    await testAdapter.waitForCache(2)

    const priceResponse = await testAdapter.request({
      endpoint: 'price',
      from: `${from}overrideEndpoint`,
      to,
    })
    t.is(priceResponse.statusCode, 200)
    t.is(priceResponse.json().result, 1234)

    const volumeResponse = await testAdapter.request({
      endpoint: 'volume',
      from: `${from}overrideEndpoint`,
      to,
    })
    t.is(volumeResponse.statusCode, 200)
    t.is(volumeResponse.json().result, 5678)

    const metrics = await testAdapter.getMetrics()
    metrics.assert(t, {
      name: 'data_provider_requests',
      expectedValue: 1,
      labels: {
        method: 'POST',
        provider_status_code: '200',
      },
    })

    await testAdapter.api.close()

    // The fixed interval rate limiter on the other hand should not have executed the same request yet, since it
    // will wait for 30s before actually getting the result
    // await subtest(RateLimitingStrategy.FIXED_INTERVAL, 1)
    process.env['METRICS_ENABLED'] = 'false'
    process.env['RETRY'] = '0'
  },
)

test.serial('builds HTTP request queue key correctly from input params', async (t) => {
  const endpointName = 'test'
  const adapterSettings = buildAdapterSettings({})
  const params = new InputParameters({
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
  const data = { base: 'ETH', quote: 'BTC' }
  t.is(
    calculateHttpRequestKey({
      data,
      transportName: 'transport',
      context: {
        endpointName,
        adapterSettings,
        inputParameters: params,
      },
    }),
    'test-transport-{"base":"eth","quote":"btc"}',
  )
})
