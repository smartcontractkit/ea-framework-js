import test from 'ava'
import { InputParameters } from '../../src/validation'

test('the reserved input param is rejected at compile time', (t) => {
  const invalid = new InputParameters({
    // @ts-expect-error inverseResponseFields is a framework-reserved request param
    inverseResponseFields: { type: 'string', description: 'domain field list' },
  })
  t.truthy(invalid)
})
