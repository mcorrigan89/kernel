import { describe, expect, it } from 'vitest';
import { evaluate } from './conditions.js';
import { CONFORMANCE_VECTORS } from './conformance.js';

// The evaluator held to the exported vectors — the same list any second
// implementation (browser preview build, SQL-side evaluator, another
// language) must pass. Changing a vector's expectation is a BREAKING change
// to rule semantics.
describe('conformance vectors', () => {
  for (const vector of CONFORMANCE_VECTORS) {
    it(vector.name, () => {
      expect(evaluate(vector.conditions, vector.facts).matched).toBe(vector.expected);
    });
  }
});
