// The tests of small parts of the engine that the fifth review changed, with
// no server.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {chainOrder, logDifference} from '../src/engine.ts';
import {openStorage, WORKSPACE_SCHEMA} from '../src/storage.ts';
import * as wire from '../src/wire.ts';

await wire.ready;

test('a stopped head that gives to another stopped head comes first, whatever the dates (review N2)', () => {
  // B stops in month 3 into C. A stops in month 5 into B.
  const byDate: Array<[string, string[]]> = [
    ['b', ['c']],
    ['a', ['b']],
  ];
  assert.deepEqual(
    chainOrder(byDate, t => t).map(([id]) => id),
    ['a', 'b']
  );
  const loop: Array<[string, string[]]> = [
    ['x', ['y']],
    ['y', ['x']],
  ];
  assert.deepEqual(
    chainOrder(loop, t => t).map(([id]) => id),
    ['x', 'y'],
    'a loop keeps its order'
  );
});

test('the logs of two copies: the first seq that differs, or null (review A.2)', async () => {
  const storage = await openStorage(false);
  /**
   * Make a copy with two control entries and a change.
   *
   * @param change - The change ID of the change at seq 3.
   * @param hash - The hash of its entry, or null.
   * @returns The copy.
   */
  const copy = (change: number, hash: number | null) => {
    const db = storage.scratch(WORKSPACE_SCHEMA);
    db.exec({
      sql: `insert into control values (1, x'01', x'aa'), (2, x'02', x'bb');
            insert into changes (seq, change_id, device_id, verdict, entry_hash) values (3, ?, x'09', 'accept', ?)`,
      bind: [
        new Uint8Array([change]),
        hash === null ? null : new Uint8Array([hash]),
      ],
    });
    return db;
  };
  assert.equal(logDifference(copy(5, 1), copy(5, 1), 3), null);
  assert.equal(
    logDifference(copy(5, null), copy(5, 1), 3),
    3,
    'a change with no hash is a difference'
  );
  assert.equal(logDifference(copy(5, 1), copy(5, null), 3), 3);
  assert.equal(logDifference(copy(5, null), copy(5, null), 3), 3);
  assert.equal(logDifference(copy(5, 1), copy(5, 2), 3), 3);
  assert.equal(logDifference(copy(5, 1), copy(6, 1), 3), 3);
  const cut = copy(5, 1);
  cut.exec('delete from changes');
  assert.equal(logDifference(copy(5, 1), cut, 3), 3, 'a cut log');
  const other = copy(5, 1);
  other.exec("update control set signature = x'cc' where seq = 2");
  assert.equal(logDifference(copy(5, 1), other, 3), 2);
});
