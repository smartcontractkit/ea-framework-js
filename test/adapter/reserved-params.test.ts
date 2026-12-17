import test from 'ava'
import { InputParameters } from '../../src/validation'

test('reserved input params are rejected at compile time', (t) => {
  const invalidInversion = new InputParameters({
    // @ts-expect-error inversion is a framework-reserved request param
    inversion: { type: 'string', description: 'domain inversion mode' },
  })
  const invalidBidAsk = new InputParameters({
    // @ts-expect-error bidAsk is a framework-reserved request param
    bidAsk: { type: 'boolean', description: 'domain bid/ask mode' },
  })
  t.truthy(invalidInversion)
  t.truthy(invalidBidAsk)
})
