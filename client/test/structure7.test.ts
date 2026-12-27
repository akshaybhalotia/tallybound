// The tests of the moves in the fifth review's seventh pull request.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {modelsFor, modelsOf} from '../src/models.ts';
import {
  givenInMain,
  monthStart,
  planMonth,
  type Schedule,
} from '../src/months.ts';
import {
  expectedAt,
  foldLogRows,
  logPeople,
  type LogRow,
  placeAmounts,
  ratioAt,
  shareUpdate,
  totalsOver,
} from '../src/engine/shared.ts';
import {sharesOf} from '../src/home.ts';
import * as wire from '../src/wire.ts';

await wire.ready;

/**
 * Make the record of a model, for the tests.
 *
 * @param id - The ID of the model.
 * @param from - The first day of its month.
 * @returns The record, with its ID.
 */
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

test('the shares that a member copies, and the fields that change (review C.1.19)', () => {
  const months = [
    {
      start: '2026-01-01',
      currency: 'USD',
      byMember: new Map([
        ['me', {amount: 10, main: 830, heads: [{name: 'Rent', amount: 10}]}],
      ]),
    },
    {
      start: '2026-01-01',
      currency: 'INR',
      byMember: new Map([['other', {amount: 5, main: 5, heads: []}]]),
    },
  ];
  assert.deepEqual(sharesOf(months, 'me', 'INR', 'INR'), [
    {
      start: '2026-01-01',
      currency: 'USD',
      amount: 10,
      heads: [{name: 'Rent', amount: 10}],
      amount_main: 830,
    },
  ]);
  assert.equal(
    'amount_main' in sharesOf(months, 'me', 'INR', 'EUR')[0],
    false,
    'no main amount if Home has another main currency'
  );
  assert.equal(sharesOf(months, 'me', 'INR', null).length, 1);
  const had = {head: 'h', month: 'm', amount: 10, amount_main: 830};
  assert.deepEqual(shareUpdate(had, {head: 'x', month: 'y', amount: 10}), {
    amount_main: 0,
  });
  assert.deepEqual(shareUpdate(had, {...had, amount: 12}), {amount: 12});
  assert.deepEqual(shareUpdate(had, had), {});
});

test('the amount of each place of a scenario: as given, a part, or the rest (review C.1.22)', () => {
  const out = placeAmounts(10_000, [
    {kind: 'head', id: 'a', amount: 2_500},
    {kind: 'head', id: 'b', part: 3_333},
    {kind: 'account', id: 'c', rest: true},
    {kind: 'group', id: 'd'},
  ]);
  assert.deepEqual(
    out.map(p => p.n),
    [2_500, 3_333, 4_167, 0]
  );
  assert.equal(
    placeAmounts(1_000, [
      {kind: 'head', id: 'a', amount: 1_500},
      {kind: 'head', id: 'b', rest: true},
    ])[1].n,
    0,
    'the rest is never below zero'
  );
});

/**
 * Make a row of the Log, for the tests.
 *
 * @param x - The fields of the row that the test gives.
 * @returns The row.
 */
const row = (x: Partial<LogRow> & {seq: number}): LogRow => ({
  at: 0,
  by: 'u1',
  type: 'income',
  action: 'create',
  ...x,
});

test('the Log folds the deletes of an undo and the parts of a debt batch (review C.1.16)', () => {
  const rows = [
    row({seq: 1, type: 'import', id: 'i', fields: {}}),
    row({seq: 2, action: 'delete', fields: {import: 'i'}}),
    row({seq: 3, action: 'delete', by: 'u2', fields: {import: 'i'}}),
    row({seq: 4, type: 'import', id: 'i', action: 'update'}),
    row({
      seq: 5,
      type: 'debt',
      id: 'd1',
      fields: {batch: 'b', paid_for: 'u3', amount: 4},
    }),
    row({
      seq: 6,
      type: 'debt',
      id: 'd2',
      fields: {batch: 'b', paid_for: 'u4', amount: 6},
    }),
  ];
  foldLogRows(rows);
  assert.deepEqual(
    rows.map(r => r.seq),
    [1, 3, 4, 6],
    'only the deletes of the member who did the undo fold'
  );
  assert.equal(rows[3].total, 10);
  assert.deepEqual(rows[3].parts, [
    {id: 'd1', paid_for: 'u3', amount: 4},
    {id: 'd2', paid_for: 'u4', amount: 6},
  ]);
  assert.deepEqual(
    [...logPeople([...rows, row({seq: 7, by: null, member: 'u5'})])].toSorted(),
    ['u1', 'u2', 'u3', 'u4', 'u5']
  );
});

test("a head's amount for a month: the plan's amount and years first (review C.2.5)", () => {
  const head = {amount: 1200, every: 2};
  assert.equal(planMonth('monthly', undefined, head), 1200);
  assert.equal(planMonth('yearly', {amount: 2400}, head), 200);
  assert.equal(planMonth('years', undefined, head), 50);
  assert.equal(planMonth('years', {every: 1}, head), 100);
  assert.equal(planMonth('target', undefined, head), null);
});
