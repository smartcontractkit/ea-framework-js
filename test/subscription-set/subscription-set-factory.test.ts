import test from 'ava'
import Redis from 'ioredis'
import { buildAdapterSettings } from '../../src/config'
import {
  LoggerFactoryProvider,
  SubscriptionSetFactory,
  VariantSubscriptionSet,
} from '../../src/util'
import { ExpiringSortedSet } from '../../src/util/subscription-set/expiring-sorted-set'
import { RedisMock } from '../../src/util/testing-utils'

test.before(() => {
  LoggerFactoryProvider.set()
})

test('subscription set factory (local cache)', async (t) => {
  process.env['CACHE_TYPE'] = 'local'
  const config = buildAdapterSettings({})
  const factory = new SubscriptionSetFactory(config, 'test')
  const subscriptionSet = factory.buildSet('test', 'test')
  t.is(subscriptionSet instanceof ExpiringSortedSet, true)
})

test('subscription set factory (redis cache)', async (t) => {
  process.env['CACHE_TYPE'] = 'redis'
  const config = buildAdapterSettings({})
  const factory = new SubscriptionSetFactory(config, 'test', new RedisMock() as unknown as Redis)
  const subscriptionSet = factory.buildSet('test', 'test')
  t.is(subscriptionSet instanceof VariantSubscriptionSet, true)
  const value = subscriptionSet.get('testKey')
  t.is(value, undefined)
})

test('variant subscription set keeps flagged entries out of the base set', async (t) => {
  const base = new ExpiringSortedSet<Record<string, unknown>>(10)
  const variant = new ExpiringSortedSet<Record<string, unknown>>(10)
  const subscriptionSet = new VariantSubscriptionSet(base, variant)

  const raw = { base: 'USD', quote: 'JPY' }
  const inverse = { base: 'USD', quote: 'JPY', inversion: { enabled: true } }
  const bidAsk = { base: 'USD', quote: 'JPY', bidAsk: true }

  await subscriptionSet.add(raw, 10000, 'raw')
  await subscriptionSet.add(inverse, 10000, 'inverse')
  await subscriptionSet.add(bidAsk, 10000, 'bidAsk')

  t.deepEqual(await base.getAll(), [raw])
  t.deepEqual(await variant.getAll(), [inverse, bidAsk])
  t.deepEqual(await subscriptionSet.getAll(), [raw, inverse, bidAsk])
  t.is(subscriptionSet.get('raw'), raw)
  t.is(subscriptionSet.get('inverse'), inverse)
})

test('variant subscription set dedupes entries visible in both sets', async (t) => {
  const base = new ExpiringSortedSet<Record<string, unknown>>(10)
  const variant = new ExpiringSortedSet<Record<string, unknown>>(10)
  const subscriptionSet = new VariantSubscriptionSet(base, variant)
  const value = { base: 'USD', quote: 'JPY' }

  await base.add(value, 10000, 'base')
  await variant.add(value, 10000, 'variant')

  t.deepEqual(await subscriptionSet.getAll(), [value])
})

test('subscription set factory (redis cache missing client)', async (t) => {
  process.env['CACHE_TYPE'] = 'redis'
  const config = buildAdapterSettings({})
  const factory = new SubscriptionSetFactory(config, 'test')
  try {
    factory.buildSet('test', 'test')
    t.fail()
  } catch (_) {
    t.pass()
  }
})

test('subscription set factory (local cache) max capacity', async (t) => {
  process.env['CACHE_TYPE'] = 'local'
  process.env['SUBSCRIPTION_SET_MAX_ITEMS'] = '3'
  const config = buildAdapterSettings({})
  const factory = new SubscriptionSetFactory(config, 'test')
  const subscriptionSet = factory.buildSet('test', 'test')

  await subscriptionSet.add(1, 10000, '1')
  await subscriptionSet.add(2, 10000, '2')
  await subscriptionSet.add(3, 10000, '3')
  await subscriptionSet.add(4, 10000, '4')

  const value1 = await subscriptionSet.get('1')
  const value2 = await subscriptionSet.get('2')
  const value3 = await subscriptionSet.get('3')
  const value4 = await subscriptionSet.get('4')

  t.is(value1, undefined)
  t.is(value2, 2)
  t.is(value3, 3)
  t.is(value4, 4)

  const allValues = await subscriptionSet.getAll()
  t.deepEqual(allValues, [2, 3, 4])
})
