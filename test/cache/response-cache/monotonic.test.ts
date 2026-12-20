import test from 'ava'
import { LocalCache } from '../../../src/cache/local'
import { SimpleResponseCache } from '../../../src/cache/response-cache/simple'
import { AdapterConfig } from '../../../src/config'
import { LoggerFactoryProvider } from '../../../src/util/logger'
import { InputParameters } from '../../../src/validation'
import { cacheTestInputParameters, CacheTestTransportTypes } from '../helper'
import { AdapterDependencies } from '../../../src/adapter'
import { metrics } from '../../../src/metrics'

test.before(() => {
  LoggerFactoryProvider.set()
  metrics.initialize()
})

const params = { base: 'ETH', factor: 1 }

const buildCache = (cache = new LocalCache(100)) => {
  const config = new AdapterConfig({})
  config.initialize()
  return {
    cache,
    responseCache: new SimpleResponseCache<CacheTestTransportTypes>({
      dependencies: { cache } as unknown as AdapterDependencies,
      adapterSettings: config.settings,
      adapterName: 'TEST',
      endpointName: 'test',
      inputParameters: new InputParameters(cacheTestInputParameters.definition),
    }),
  }
}

const result = (value: number, providerTs: number, receivedTs: number) => ({
  params,
  response: {
    data: null,
    result: value,
    timestamps: {
      providerDataStreamEstablishedUnixMs: receivedTs,
      providerDataReceivedUnixMs: receivedTs,
      providerIndicatedTimeUnixMs: providerTs,
    },
  },
})

test('rejects a provider update older than the cached update', async (t) => {
  const { responseCache } = buildCache()
  const key = responseCache.getCacheKey('default', params)

  await responseCache.write('default', [result(200, 2000, 2000)])
  await responseCache.write('default', [result(100, 1000, 3000)])

  const cached = await responseCache.get(key)
  t.is(cached?.result, 200)
  t.is(cached?.timestamps?.providerIndicatedTimeUnixMs, 2000)
})

test('serializes concurrent async writes for the same cache key', async (t) => {
  const backing = new Map<string, unknown>()
  const delayedCache = {
    type: 'local' as const,
    async get(key: string) {
      return backing.get(key) as never
    },
    async set(key: string, value: unknown) {
      backing.set(key, value)
    },
    async setMany(entries: Array<{ key: string; value: unknown }>) {
      let index = 0
      await Promise.all(
        entries.map(async (entry) => {
          // First write is artificially slow so without serialization it finishes last.
          await new Promise((resolve) => {
            setTimeout(resolve, index++ === 0 ? 50 : 5)
          })
          backing.set(entry.key, entry.value)
        }),
      )
    },
    async delete(key: string) {
      backing.delete(key)
    },
    async setTTL() {},
  }
  const { responseCache } = buildCache(delayedCache as unknown as LocalCache)
  const key = responseCache.getCacheKey('default', params)

  await Promise.all([
    responseCache.write('default', [result(200, 2000, 2000)]),
    responseCache.write('default', [result(100, 1000, 3000)]),
  ])

  const cached = await responseCache.get(key)
  t.is(cached?.result, 200)
  t.is(cached?.timestamps?.providerIndicatedTimeUnixMs, 2000)
})
