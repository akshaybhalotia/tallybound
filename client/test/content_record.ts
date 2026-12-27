// Record the verdicts of the content rules, and play them back (review C.3.4).
// `bin/npm run vectors` writes spec/vectors/content-v1.json from content.test.ts.
import {writeFileSync} from 'node:fs';
import {
  RULES_VERSION,
  contentProblem,
  type Context,
  type Existing,
} from '../src/content.ts';
import type {Fields} from '../src/wire.ts';
import {isRec} from '../src/check.ts';

type Json = null | boolean | number | string | Json[] | {[k: string]: Json};
type Args = Parameters<typeof contentProblem>;

// A recorded call of the rules: what went in, what the rules asked, the verdict.
export type Case = {
  args: Json; // [workspace, type, entity, action, payload, existing, rules]
  asked: Record<string, Json>; // "method json-args" -> the answer
  verdict: string | null;
};

/**
 * Make a value into JSON. Bytes become {"$b": hex}, undefined {"$u": 1}.
 *
 * @param v - The value.
 * @returns The JSON value.
 */
export function enc(v: unknown): Json {
  if (v instanceof Uint8Array) return {$b: Buffer.from(v).toString('hex')};
  if (Array.isArray(v)) return v.map(enc);
  if (v === undefined) return {$u: 1};
  if (isRec(v))
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)]));
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')
    return v;
  return null;
}

/**
 * Make JSON from `enc` into the value again.
 *
 * @param v - The JSON value.
 * @returns The value.
 */
export function dec(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(dec);
  if (isRec(v)) {
    const keys = Object.keys(v);
    if (keys.length === 1 && typeof v.$b === 'string')
      return new Uint8Array(Buffer.from(v.$b, 'hex'));
    if (keys.length === 1 && v.$u === 1) return undefined;
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, dec(x)]));
  }
  return v;
}

const cases: Case[] = [];
let calls = 0;
const OUT = process.env.TALLYBOUND_RECORD_CONTENT;
if (OUT)
  process.on('exit', () =>
    writeFileSync(
      OUT,
      JSON.stringify({
        format: 'tallybound content vectors v1',
        note: 'Each case is a call of contentProblem from client/test/content.test.ts: its arguments, the answers of the context to each question that the rules asked, and the verdict (null is accept). Bytes are {"$b": hex}; undefined is {"$u": 1}.',
        cases,
      }) + '\n'
    )
  );

/**
 * Call the content rules, and record the call if recording is on.
 *
 * @param args - The arguments of contentProblem.
 * @returns The verdict.
 */
export function recorded(...args: Args): string | null {
  if (!OUT) return contentProblem(...args);
  const verdict = record(args);
  calls++;
  // One call in 10 is also kept at every other rules version, so the
  // verdicts of old versions stay pinned too. Each call is also kept at the
  // version before the newest, because those verdicts were the newest until
  // version 28.
  const every = calls % 10 === 1;
  for (let v = 1; v <= RULES_VERSION; v++) {
    if (v === args[6] || (!every && v !== RULES_VERSION - 1)) continue;
    const [w, t, e, a, p, x, , ctx] = args;
    try {
      record([w, t, e, a, p, x, v, ctx]);
    } catch {
      // A rules version that throws for this change is not kept.
    }
  }
  return verdict;
}

/**
 * Call the content rules with a context that records what they ask.
 *
 * @param args - The arguments of contentProblem.
 * @returns The verdict.
 */
function record(args: Args): string | null {
  const [w, t, e, a, p, x, r, ctx] = args;
  const asked: Record<string, Json> = {};
  const spy = new Proxy(ctx, {
    get(target, name: string) {
      const v: unknown = Reflect.get(target, name);
      if (typeof v !== 'function') {
        asked[name] = enc(v);
        return v;
      }
      return (...q: unknown[]) => {
        const got: unknown = Reflect.apply(v, target, q);
        asked[`${name} ${JSON.stringify(enc(q))}`] = enc(got);
        return got;
      };
    },
  });
  const verdict = contentProblem(w, t, e, a, p, x, r, spy);
  cases.push({args: enc([w, t, e, a, p, x, r]), asked, verdict});
  return verdict;
}

/**
 * Tell if a value has the shape of the fields of a change.
 *
 * @param v - The value.
 * @returns True if it is a plain object.
 */
const fieldsOk = (v: unknown): v is Fields => isRec(v);

/**
 * Tell if a value has the shape of an existing record.
 *
 * @param v - The value.
 * @returns True if it has the shape.
 */
const existingOk = (v: unknown): v is Existing =>
  isRec(v) &&
  typeof v.exists === 'boolean' &&
  typeof v.deleted === 'boolean' &&
  (v.fields === undefined || isRec(v.fields));

/**
 * Read a recorded case from the file.
 *
 * @param c - The case, as JSON.
 * @returns The arguments of contentProblem without the context, the answers,
 *   and the verdict.
 * @throws Error if the case does not have the expected shape.
 */
export function readCase(c: unknown): {
  args: [string, string, string, string, Fields, Existing, number];
  asked: Record<string, unknown>;
  verdict: string | null;
} {
  const a = isRec(c) ? dec(c.args) : null;
  if (!isRec(c) || !Array.isArray(a) || a.length !== 7 || !isRec(c.asked))
    throw new Error('bad case');
  const [w, t, e, act, p, x, r] = a;
  const verdict = c.verdict;
  if (
    typeof w !== 'string' ||
    typeof t !== 'string' ||
    typeof e !== 'string' ||
    typeof act !== 'string' ||
    !fieldsOk(p) ||
    !existingOk(x) ||
    typeof r !== 'number' ||
    (verdict !== null && typeof verdict !== 'string')
  )
    throw new Error('bad case');
  return {args: [w, t, e, act, p, x, r], asked: c.asked, verdict};
}

/**
 * Make a context that gives the recorded answers.
 *
 * @param asked - The recorded answers.
 * @returns The context. A question with no recorded answer throws.
 */
export function replayed(asked: Record<string, unknown>): Context {
  const answers: Record<string, unknown> = {};
  return new Proxy<Context>(Object.create(null), {
    get(target, name: string) {
      if (name in asked) return dec(asked[name]);
      return (...q: unknown[]) => {
        const key = `${name} ${JSON.stringify(enc(q))}`;
        if (!(key in asked)) throw new Error(`not recorded: ${key}`);
        return (answers[key] ??= dec(asked[key]));
      };
    },
  });
}
