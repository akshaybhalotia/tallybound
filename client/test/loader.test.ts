// The tests of the logo as a loader (design.md, "The loader"): the classes
// for each state, and the steps of the fill.
import {strict as assert} from 'node:assert';
import {test} from 'node:test';
import {logoClass} from '../src/ui/loader.ts';

test('the logo has a class for each state, and none when it is still', () => {
  assert.equal(logoClass('still'), '');
  assert.equal(logoClass('loading'), 'loading');
  assert.equal(logoClass('sealing'), 'sealing');
  // At the start, the tally loops after the logo draws.
  assert.equal(logoClass('drawing'), 'drawing loading');
});

test('the cover fills in steps of 10%, from empty to full', () => {
  assert.equal(logoClass('loading', 0), 'filling fill-0');
  assert.equal(logoClass('loading', 0.09), 'filling fill-0');
  assert.equal(logoClass('loading', 0.1), 'filling fill-1');
  assert.equal(logoClass('loading', 0.55), 'filling fill-5');
  assert.equal(logoClass('loading', 0.999), 'filling fill-9');
  assert.equal(logoClass('loading', 1), 'filling fill-10');
});

test('a part out of range or not a number does not break the fill', () => {
  assert.equal(logoClass('loading', -0.5), 'filling fill-0');
  assert.equal(logoClass('loading', 3), 'filling fill-10');
  assert.equal(logoClass('loading', Number.NaN), 'filling fill-0');
  assert.equal(
    logoClass('loading', Number.POSITIVE_INFINITY),
    'filling fill-0'
  );
});
