import test from 'ava'
import { InputParameters } from '../../src/validation'

// These are compile-time assertions: the `@ts-expect-error` directives fail the build
// if the reserved names are ever accepted in an InputParameters definition again.
const invalidInversion = new InputParameters({
  // @ts-expect-error inversion is a framework-reserved request param
  inversion: { type: 'string', description: 'domain inversion mode' },
})
const invalidBidAsk = new InputParameters({
  // @ts-expect-error bidAsk is a framework-reserved request param
  bidAsk: { type: 'boolean', description: 'domain bid/ask mode' },
})

test('reserved input params are rejected at compile time', (t) => {
  t.truthy(invalidInversion)
  t.truthy(invalidBidAsk)
})
