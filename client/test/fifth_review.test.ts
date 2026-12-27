// The tests of small parts of the engine that the fifth review changed, with
// no server.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {
  DIGESTED,
  NOT_DIGESTED,
  chainOrder,
  digest,
  digestNow,
  keptAfter,
  logDifference,
  type LogCache,
} from '../src/engine.ts';
import {Workspace, type ServerEntry} from '../src/workspace.ts';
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

test('a pull that removes rows of one type keeps the kept results of the other types (review C.4.2)', async () => {
  const storage = await openStorage(false);
  const ws = new Workspace(
    new Uint8Array(16),
    storage.scratch(WORKSPACE_SCHEMA),
    null
  );
  const rule = ws.typeVersion('rule');
  const spend = ws.typeVersion('spend');
  ws.forgetUnsent(['spend']);
  assert.equal(ws.typeVersion('rule'), rule, 'other types keep their version');
  assert.notEqual(ws.typeVersion('spend'), spend);
  ws.forgetUnsent();
  assert.notEqual(ws.typeVersion('rule'), rule, 'a rollback changes all');
});

test('the hash of a copy is the same with and without pauses, and sees each value (review C.4.3)', async () => {
  const storage = await openStorage(false);
  /**
   * Make a copy with one field.
   *
   * @param value - The value of the field.
   * @returns The copy.
   */
  const copy = (value: number) => {
    const db = storage.scratch(WORKSPACE_SCHEMA);
    db.exec({
      sql: "insert into fields (entity_type, entity_id, field, value, seq, device_id) values ('spend', x'01', 'amount', ?, 1, x'02')",
      bind: [new Uint8Array([value])],
    });
    return db;
  };
  const a = copy(1);
  assert.equal(await digest(a), digestNow(a));
  assert.equal(digestNow(a), digestNow(copy(1)));
  assert.notEqual(digestNow(a), digestNow(copy(2)));
});

test('the check uses the pages of the log that it got before (review C.4.3)', () => {
  const entries: ServerEntry[] = [1, 2, 3, 4].map(seq => ({
    seq,
    kind: 'control',
    body: '',
    signature: '',
  }));
  const log: LogCache = {entries, keys: []};
  assert.deepEqual(
    keptAfter(log, 1, 3).map(e => e.seq),
    [2, 3]
  );
  assert.deepEqual(keptAfter(log, 4, 9), []);
  assert.deepEqual(
    keptAfter({entries: entries.slice(2), keys: []}, 0, 9),
    [],
    'not when the kept pages start later'
  );
});

test('the hash covers each table and column of the schema (review C.2)', async () => {
  const storage = await openStorage(false);
  const db = storage.scratch(WORKSPACE_SCHEMA);
  const tables = db
    .selectValues(
      "select name from sqlite_schema where type = 'table' and name not like 'sqlite_%' order by name"
    )
    .map(String);
  assert.deepEqual(
    tables,
    [...DIGESTED.map(([t]) => t), ...NOT_DIGESTED.tables].toSorted()
  );
  const changes = db
    .selectValues("select name from pragma_table_info('changes')")
    .map(String)
    .toSorted();
  const named = DIGESTED.find(([t]) => t === 'changes')![1];
  assert.deepEqual(changes, [...named, ...NOT_DIGESTED.changes].toSorted());
  db.close();
});
