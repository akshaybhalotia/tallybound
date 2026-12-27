// The content rules give the recorded verdicts (review C.3.4). A change to a
// verdict of any rules version changes what devices accept: it needs a new
// rules version, then `bin/npm run vectors` writes the file again.
import {test} from 'node:test';
import {strict as assert} from 'node:assert';
import {readFileSync} from 'node:fs';
import {ready} from '../src/wire.ts';
import {CODES, contentProblem} from '../src/content.ts';
import {readCase, replayed} from './content_record.ts';
import {isRec} from '../src/check.ts';

const FILE: unknown = JSON.parse(
  readFileSync(
    new URL('../../spec/vectors/content-v1.json', import.meta.url),
    'utf8'
  )
);
const CASES: unknown[] =
  isRec(FILE) && Array.isArray(FILE.cases) ? FILE.cases : [];

test('the content rules give the recorded verdict for each case', async () => {
  await ready;
  assert.ok(CASES.length > 500);
  const versions = new Set<number>();
  const codes = new Set<string>(CODES);
  for (const [i, raw] of CASES.entries()) {
    const c = readCase(raw);
    const a = c.args;
    versions.add(a[6]);
    if (c.verdict !== null) assert.ok(codes.has(c.verdict), c.verdict);
    assert.equal(
      contentProblem(...a, replayed(c.asked)),
      c.verdict,
      `case ${i}: ${a[1]} ${a[3]} at version ${a[6]}`
    );
  }
  // Each rules version has cases.
  assert.equal(versions.size, Math.max(...versions));
});
