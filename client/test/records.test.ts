// The tests of the typed records of the screens (review C.1.7). Each typed
// field must be a field of its types in the content rules, of the same kind.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {fieldRule} from '../src/content.ts';
import {SHAPES} from '../src/records.ts';
import type * as wire from '../src/wire.ts';

const SAMPLES: Record<string, wire.Value> = {
  str: 'a',
  num: 1,
  bool: true,
  ref: new Uint8Array(16),
};

/**
 * Find the names of the fields that a reader reads.
 *
 * @param read - The reader.
 * @returns The names.
 */
const namesOf = (read: (x: wire.Fields) => object): string[] => {
  const names: string[] = [];
  read(
    new Proxy(
      {},
      {
        get: (target, k) => {
          if (typeof k === 'string') names.push(k);
          return undefined;
        },
      }
    )
  );
  return names;
};

/**
 * Find the kind that a reader accepts for a field.
 *
 * @param read - The reader.
 * @param name - The name of the field.
 * @returns The kinds that the reader accepts.
 */
const kindsOf = (read: (x: wire.Fields) => object, name: string): string[] =>
  Object.keys(SAMPLES).filter(kind => {
    try {
      read({[name]: SAMPLES[kind]});
      return true;
    } catch {
      return false;
    }
  });

/**
 * Tell if a rule refuses a value. A rule that throws refuses it.
 *
 * @param rule - The rule.
 * @param v - The value.
 * @returns True if the rule refuses the value.
 */
const refuses = (
  rule: (v: wire.Value, rules: number) => boolean,
  v: wire.Value
): boolean => {
  try {
    return !rule(v, 99);
  } catch {
    return true;
  }
};

test('each typed field is a field of its types, of the same kind', () => {
  for (const [shape, {read, types}] of Object.entries(SHAPES)) {
    const names = namesOf(read);
    assert.ok(names.length > 0, shape);
    for (const name of names) {
      const rules = types.flatMap(t => fieldRule(t, name) ?? []);
      assert.ok(rules.length > 0, `${shape}.${name} is not in the rules`);
      const kinds = kindsOf(read, name);
      assert.equal(kinds.length, 1, `${shape}.${name}: ${kinds.join()}`);
      // The rules of the types refuse each value of a different kind.
      for (const [kind, v] of Object.entries(SAMPLES))
        if (kind !== kinds[0])
          for (const rule of rules)
            assert.ok(refuses(rule, v), `${shape}.${name} accepts ${kind}`);
    }
  }
});

test('a reader keeps only the fields that the record has', () => {
  const out = SHAPES.entry.read({date: '2026-01-02', amount: 5});
  assert.deepEqual(out, {date: '2026-01-02', amount: 5});
  assert.throws(() => SHAPES.head.read({amount: 'x'}));
});
