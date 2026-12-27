// The tests of the moves in the fifth review's seventh pull request.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {modelsFor, modelsOf} from '../src/models.ts';
import {givenInMain, monthStart, type Schedule} from '../src/months.ts';
import {expectedAt, ratioAt, totalsOver} from '../src/engine/shared.ts';
import * as wire from '../src/wire.ts';

await wire.ready;

const model = (id: string, from: string) => ({
  id,
  fields: {
    from,
    reason: 'r',
    draft: wire.fromHex('00'.repeat(16)),
    heads: {},
  },
});

test('the models move with a month that started early, in each view (review C.3.4)', () => {
  const day: Schedule = {
    base: 1,
    days: [],
    early: [{month: '2026-03', on: '2026-02-25'}],
  };
  const list = [model('a', '2026-01-01'), model('b', '2026-03-01')];
  const start = monthStart('2026-03-01', day);
  assert.equal(start, '2026-02-25');
  assert.deepEqual(
    modelsFor(list, day).map(m => m.from),
    ['2026-01-01', start]
  );
  assert.deepEqual(
    modelsFor(list, 1).map(m => m.from),
    modelsOf(list).map(m => m.from),
    'a plain day keeps the dates'
  );
});

test('what a head got, in the main currency (review C.1.1)', () => {
  const h = {currency: 'USD', kind: 'spend', amount: 100, amount_main: 8300};
  assert.equal(givenInMain(h, 'USD', {given: 50}), 50);
  assert.equal(givenInMain(h, 'INR', {given: 50, givenMain: 4000}), 4000);
  assert.equal(givenInMain(h, 'INR', {given: 50}), 4150);
  assert.equal(givenInMain({currency: 'USD'}, 'INR', {given: 50}), 0);
});

test('the expected income and the ratio of a month, and a draft over them (review C.2.3)', () => {
  const w = {
    expected: [
      {from: '2026-01-01', amount: 100},
      {from: '2026-03-01', amount: 300},
    ],
    ratio: [
      {from: '2026-01-01', shares: ['a']},
      {from: '2026-04-01', shares: ['b']},
    ],
  };
  assert.equal(expectedAt(w, '2025-12-01'), null);
  assert.equal(expectedAt(w, '2026-02-01'), 100);
  assert.equal(expectedAt(w, '2026-03-01'), 300);
  assert.deepEqual(ratioAt(w, '2026-04-01')?.shares, ['a']);
  assert.deepEqual(ratioAt(w, '2026-04-02')?.shares, ['b']);
  assert.equal(ratioAt({}, '2026-04-02'), undefined);
  const base = {expected: 100, ratio: ['a']};
  assert.deepEqual(totalsOver(base, null), base);
  assert.deepEqual(
    totalsOver(base, {expected: 0, ratio: []}),
    base,
    '0 and an empty list keep the values below'
  );
  assert.deepEqual(totalsOver(base, {expected: 5, ratio: ['c']}), {
    expected: 5,
    ratio: ['c'],
  });
});
