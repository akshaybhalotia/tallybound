// The tests of the SQLite schemas of the device, in Node with databases in
// memory.
import {test} from 'node:test';
import {faultWords} from '../src/ui/words.ts';
import {strict as assert} from 'node:assert';
import {
  ForeignFile,
  openStorage,
  SNAPSHOT_AFTER,
  SNAPSHOT_CHECKS,
  WORKSPACE_SCHEMA,
} from '../src/storage.ts';
import {Workspace} from '../src/workspace.ts';
import * as wire from '../src/wire.ts';
import * as readers from '../src/check.ts';

await wire.ready;

test("listing a workspace's problems uses its index, not a scan of every change", async () => {
  const db = await (
    await openStorage(false)
  ).open('ws-test', false, WORKSPACE_SCHEMA);
  const ws = new Workspace(new Uint8Array(16), db, null);
  const select = db.selectObjects.bind(db);
  let sql = '';
  db.selectObjects = (q, bind) => {
    sql = readers.str(q);
    return select(q, bind);
  };
  ws.serverProblems();
  assert.match(
    JSON.stringify(select(`explain query plan ${sql}`)),
    /USING INDEX problems/
  );
});

test("history: a create after an entity's first is ignored, even once it's deleted, as when it was applied", async () => {
  const db = await (
    await openStorage(false)
  ).open('ws-history', false, WORKSPACE_SCHEMA);
  const ws = new Workspace(new Uint8Array(16), db, null);
  const id = new Uint8Array(16).fill(1);
  /**
   * Write an accepted change of the test entity to the database.
   *
   * @param seq - The seq of the change, also used as its time.
   * @param action - The action of the change.
   * @param fields - The fields of the change.
   * @param ignored - 1 if apply() marks it ignored (a later create).
   * @returns The database.
   */
  const change = (
    seq: number,
    action: string,
    fields: wire.Fields,
    ignored = 0
  ) =>
    db.exec({
      // An accepted change always has its author and its time (the Log checks
      // both).
      sql: "insert into changes (seq, entity_type, entity_id, action, payload, author, client_time, verdict, ignored) values (?, 'moved', ?, ?, ?, ?, ?, 'accept', ?)",
      bind: [
        seq,
        id,
        action,
        wire.encode(fields),
        new Uint8Array(16),
        seq,
        ignored,
      ],
    });
  change(1, 'create', {amount: 5});
  change(2, 'delete', {});
  // A device that is out of date writes the same copy again.
  change(3, 'create', {amount: 7}, 1);
  assert.deepEqual(ws.fieldsAt('moved', id, 3), {
    fields: {amount: 5},
    live: false,
  });
  assert.deepEqual(
    ws.applied('moved', id).map(c => c.action),
    ['create', 'delete']
  );
});

test("an entity's history is read through its index, not a scan of every change", async () => {
  const db = await (
    await openStorage(false)
  ).open('ws-plan', false, WORKSPACE_SCHEMA);
  const ws = new Workspace(new Uint8Array(16), db, null);
  const select = db.selectObjects.bind(db);
  const selectOne = db.selectObject.bind(db);
  const seen: string[] = [];
  db.selectObjects = (q, bind) => (seen.push(readers.str(q)), select(q, bind));
  db.selectObject = (q, bind) => (
    seen.push(readers.str(q)),
    selectOne(q, bind)
  );
  const id = new Uint8Array(16);
  ws.creator('transfer', id);
  ws.lastChangeAfter('transfer', id, 0);
  ws.fieldsAt('transfer', id, 1);
  assert.equal(seen.length, 3);
  for (const q of seen)
    assert.match(
      JSON.stringify(
        select(
          `explain query plan ${q}`,
          ['transfer', id, 1].slice(0, (q.match(/\?/g) ?? []).length)
        )
      ),
      /USING INDEX changes_by_entity/,
      q
    );
});

test("entities: one query per type, with each one's fields, oldest first, and none deleted", async () => {
  const db = await (
    await openStorage(false)
  ).open('ws-entities', false, WORKSPACE_SCHEMA);
  const ws = new Workspace(new Uint8Array(16), db, null);
  /**
   * Write an account entity and its fields to the database.
   *
   * @param n - The byte that fills the ID of the entity.
   * @param seq - The seq of the creation, and of each field.
   * @param deleted - 1 if the entity is deleted, or 0 if not.
   * @param fields - The fields.
   */
  const put = (
    n: number,
    seq: number,
    deleted: number,
    fields: wire.Fields
  ) => {
    const id = new Uint8Array(16).fill(n);
    db.exec({
      sql: "insert into entities (entity_type, entity_id, created_seq, deleted) values ('account', ?, ?, ?)",
      bind: [id, seq, deleted],
    });
    for (const [k, v] of Object.entries(fields)) {
      db.exec({
        sql: "insert into fields (entity_type, entity_id, field, value, seq, device_id) values ('account', ?, ?, ?, ?, ?)",
        bind: [id, k, wire.encode({v}), seq, id],
      });
    }
  };
  put(2, 5, 0, {name: 'Later', opening: 7});
  put(1, 3, 0, {});
  put(3, 4, 1, {name: 'Gone'});
  const select = db.selectObjects.bind(db);
  let calls = 0;
  db.selectObjects = (q, bind) => (calls++, select(q, bind));
  db.selectObject = () => assert.fail('one entity at a time');
  assert.deepEqual(
    ws.entities('account').map(e => [e.id[0], e.fields]),
    [
      [1, {}],
      [2, {name: 'Later', opening: 7}],
    ]
  );
  assert.equal(calls, 1);
});

// A file from another device (review A.1): only its known data is copied.
const META = SNAPSHOT_CHECKS;
/**
 * Make the file of a saved copy, with more SQL run on it.
 *
 * @param more - The SQL to run on the copy before it becomes a file.
 * @returns The storage and the bytes of the file.
 */
async function fileWith(more: string) {
  const storage = await openStorage(false);
  const db = storage.scratch(WORKSPACE_SCHEMA);
  db.exec(
    "insert into meta values ('applied_seq', 503); insert into device_seqs values (x'01', 7);"
  );
  if (more) db.exec(more);
  const bytes = storage.bytesOf(db);
  db.close();
  return {storage, bytes};
}

test('a file from another device is copied into a new database, with its data and none of its triggers', async () => {
  const {storage, bytes} = await fileWith('');
  const db = storage.adopt(bytes, WORKSPACE_SCHEMA, META);
  assert.equal(
    db.selectValue("select v from meta where k = 'applied_seq'"),
    503
  );
  assert.equal(db.selectValue('select last from device_seqs'), 7);
  assert.equal(db.selectValue('pragma user_version'), WORKSPACE_SCHEMA.length);
  db.close();
  for (const [more, why] of [
    // A trigger that skips 50 entries after a restart.
    [
      "create trigger skip after insert on meta when new.k = 'applied_seq' begin update meta set v = v + 50; end;",
      /tables/,
    ],
    ['create view extra as select 1;', /tables/],
    ['create index lying on fields (value);', /tables/],
    ["update device_seqs set last = 'seven';", /device_seqs has wrong values/],
    ["insert into meta values ('other', 1);", /meta has wrong values/],
  ] as const) {
    const f = await fileWith(more);
    assert.throws(
      () => f.storage.adopt(f.bytes, WORKSPACE_SCHEMA, META),
      (e: unknown) =>
        e instanceof ForeignFile && why.test(faultWords(e.code, e.data)),
      more
    );
  }
  // A change with no hash of its entry (review A.2).
  const change =
    "insert into changes (seq, change_id, device_id, verdict, entry_hash) values (3, x'05', x'09', 'accept', ?);";
  const hashed = await fileWith(change.replace('?', "x'01'"));
  hashed.storage
    .adopt(hashed.bytes, WORKSPACE_SCHEMA, META, SNAPSHOT_AFTER)
    .close();
  const unhashed = await fileWith(change.replace('?', 'null'));
  assert.throws(
    () =>
      unhashed.storage.adopt(
        unhashed.bytes,
        WORKSPACE_SCHEMA,
        META,
        SNAPSHOT_AFTER
      ),
    (e: unknown) =>
      e instanceof ForeignFile &&
      /changes has wrong values/.test(faultWords(e.code, e.data))
  );
  const newer = await fileWith('pragma user_version = 99;');
  assert.throws(
    () => newer.storage.adopt(newer.bytes, WORKSPACE_SCHEMA),
    (e: unknown) => e instanceof ForeignFile && e.quiet
  );
  assert.throws(
    () => storage.adopt(new Uint8Array(100), WORKSPACE_SCHEMA),
    ForeignFile
  );
});

test('a file from an older schema gets the later steps, as a copy on this device does', async () => {
  const storage = await openStorage(false);
  const old = storage.scratch(WORKSPACE_SCHEMA.slice(0, 2));
  old.exec(
    "insert into changes (seq, verdict) values (1, 'replayed'), (2, 'accept')"
  );
  const bytes = storage.bytesOf(old);
  old.close();
  const db = storage.adopt(bytes, WORKSPACE_SCHEMA);
  assert.deepEqual(
    db.selectValues('select server_fault from changes order by seq'),
    [1, 0]
  );
  db.close();
  // Its changes have no hashes, thus a device does not use it (review A.2).
  assert.throws(
    () => storage.adopt(bytes, WORKSPACE_SCHEMA, {}, SNAPSHOT_AFTER),
    ForeignFile
  );
});

test('the schema step for ignored marks each later create of an entity', async () => {
  const db = (await openStorage(false)).scratch(WORKSPACE_SCHEMA.slice(0, -1));
  const id = new Uint8Array(16).fill(2);
  for (const [seq, action] of [
    [1, 'create'],
    [2, 'update'],
    [3, 'create'],
  ] as const)
    db.exec({
      sql: "insert into changes (seq, entity_type, entity_id, action, author, client_time, verdict) values (?, 'spend', ?, ?, ?, ?, 'accept')",
      bind: [seq, id, action, new Uint8Array(16), seq],
    });
  db.exec(WORKSPACE_SCHEMA.at(-1)!);
  assert.deepEqual(
    db.selectArrays('select seq, ignored from changes order by seq'),
    [
      [1, 0],
      [2, 0],
      [3, 1],
    ]
  );
});
