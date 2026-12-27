// The tests of the moves in the fifth review's ninth pull request.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {nowRows} from '../src/engine/shared.ts';
import {pctField, pctIn} from '../src/ui/words.ts';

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
