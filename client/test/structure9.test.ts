// The tests of the moves in the fifth review's ninth pull request.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {nowRows} from '../src/engine/shared.ts';
import {pctField, pctIn} from '../src/ui/words.ts';
import {overUnder, type Totals} from '../src/analytics.ts';
import {addDays, dayNumber} from '../src/months.ts';
import {daysApart} from '../src/statement.ts';

test('nowRows: each place one time, in the first sequence, and what "Now" leaves (C.3.2)', () => {
  const now = {income: 1000, head: {h1: 300, h2: 50}, group: {g1: 200}};
  const scenarios = [
    {
      places: [
        {kind: 'head' as const, id: 'h1'},
        {kind: 'account' as const, id: 'a1'},
      ],
    },
    {
      places: [
        {kind: 'group' as const, id: 'g1'},
        {kind: 'head' as const, id: 'h1'},
        {kind: 'head' as const, id: 'h9'},
      ],
    },
  ];
  const r = nowRows(now, scenarios);
  assert.deepEqual(
    r.rows.map(x => `${x.kind}:${x.id}`),
    ['head:h1', 'account:a1', 'group:g1', 'head:h9']
  );
  // h2 is in no scenario, the account gets nothing now, and h9 gets 0.
  assert.equal(r.left, 1000 - 300 - 200);
  assert.deepEqual(nowRows(now, []), {rows: [], left: 1000});
});

test('pctIn and pctField: a percent in a form field and back (C.1.2)', () => {
  assert.equal(pctIn('12.5'), 1250);
  assert.equal(pctIn('33.333'), 3333);
  assert.equal(pctIn('0'), 0);
  assert.ok(Number.isNaN(pctIn('ten')));
  assert.equal(pctField(1250), '12.5');
  assert.equal(pctField(10_000), '100');
  assert.equal(pctIn(pctField(3333)), 3333);
});

test('overUnder: the sums by month, by year, and over all of them (C.1.14)', () => {
  /**
   * Make the totals of a month, for the test.
   *
   * @param n - The money that monthly heads got.
   * @returns The totals.
   */
  const m = (n: number): Totals => ({
    got: 0,
    spent: 0,
    monthlyGot: n,
    monthlySpent: n - 10,
    under: 10,
    missing: 0,
  });
  const months = ['2026-11', '2026-12', '2027-01'];
  const t = [m(100), m(200), m(300)];
  const byMonth = overUnder(t, months, false);
  assert.deepEqual(
    byMonth.span.map(x => [x.key, x.got]),
    [
      ['2026-11', 100],
      ['2026-12', 200],
      ['2027-01', 300],
    ]
  );
  const byYear = overUnder(t, months, true);
  assert.deepEqual(byYear.span, [
    {key: '2026', got: 300, spent: 280, under: 20},
    {key: '2027', got: 300, spent: 290, under: 10},
  ]);
  assert.deepEqual(byYear.all, {got: 600, spent: 570, under: 30});
  assert.deepEqual(byMonth.all, byYear.all);
});

test('dayNumber and addDays: one copy of the day arithmetic (C.1.14)', () => {
  assert.equal(dayNumber('1970-01-02'), 1);
  assert.equal(dayNumber('2026-03-01') - dayNumber('2026-02-28'), 1);
  assert.equal(dayNumber('2028-03-01') - dayNumber('2028-02-28'), 2);
  assert.equal(addDays('2027-01-01', -1), '2026-12-31');
  assert.equal(addDays('2028-02-28', 1), '2028-02-29');
  assert.equal(daysApart('2026-12-31', '2026-12-01'), 30);
});
