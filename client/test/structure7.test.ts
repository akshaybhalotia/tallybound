// The tests of the moves in the fifth review's seventh pull request.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {modelsFor, modelsOf} from '../src/models.ts';
import {monthStart, type Schedule} from '../src/months.ts';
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
