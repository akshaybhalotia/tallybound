/**
 * The typed fields of the records that the engine gives to the screens (review
 * C.1.7).
 *
 * The engine reads each of these fields one time, with the checked readers.
 * The screens then read the fields without the readers. A test makes sure
 * that each field is a field of its types in the content rules.
 */
import * as readers from './check.ts';
import * as wire from './wire.ts';

/**
 * Read a text field, if it is there.
 *
 * @param x - The fields.
 * @param k - The name of the field.
 * @returns The text, or undefined.
 * @throws Malformed if the field is not text.
 */
const s = (x: wire.Fields, k: string): string | undefined =>
  x[k] === undefined ? undefined : readers.str(x[k], k);

/**
 * Read a number field, if it is there.
 *
 * @param x - The fields.
 * @param k - The name of the field.
 * @returns The number, or undefined.
 * @throws Malformed if the field is not a number.
 */
const n = (x: wire.Fields, k: string): number | undefined =>
  x[k] === undefined ? undefined : readers.num(x[k], k);

/**
 * Read a true-or-false field, if it is there.
 *
 * @param x - The fields.
 * @param k - The name of the field.
 * @returns The value, or undefined.
 * @throws Malformed if the field is not true or false.
 */
const b = (x: wire.Fields, k: string): boolean | undefined =>
  x[k] === undefined ? undefined : readers.bool(x[k], k);

/**
 * Read an ID field, if it is there.
 *
 * @param x - The fields.
 * @param k - The name of the field.
 * @returns The ID as hex, or undefined.
 * @throws Malformed if the field is not bytes.
 */
const r = (x: wire.Fields, k: string): string | undefined =>
  x[k] === undefined ? undefined : wire.hex(readers.bytes(x[k], k));

/** The typed fields of an entry, of each entry type and of `move`. */
export type EntryFields = {
  date?: string;
  amount?: number;
  note?: string;
  account?: string;
  head?: string;
  from?: string;
  to?: string;
  loan?: string;
  whose?: string;
  household?: string;
  amount_to?: number;
  amount_main?: number;
  amount_head?: number;
  principal?: number;
  due?: string;
  kind?: string;
  where?: string;
  other?: string;
  spent_on?: string;
  recorded_by_name?: string;
};

/**
 * Read the typed fields of an entry.
 *
 * @param x - The fields, as the log has them.
 * @returns The typed fields that the entry has. The IDs are hex.
 * @throws Malformed if a field has an incorrect type.
 */
export const entryFields = (x: wire.Fields): EntryFields =>
  readers.definedOnly({
    date: s(x, 'date'),
    amount: n(x, 'amount'),
    note: s(x, 'note'),
    account: r(x, 'account'),
    head: r(x, 'head'),
    from: r(x, 'from'),
    to: r(x, 'to'),
    loan: r(x, 'loan'),
    whose: r(x, 'whose'),
    household: r(x, 'household'),
    amount_to: n(x, 'amount_to'),
    amount_main: n(x, 'amount_main'),
    amount_head: n(x, 'amount_head'),
    principal: n(x, 'principal'),
    due: s(x, 'due'),
    kind: s(x, 'kind'),
    where: s(x, 'where'),
    other: s(x, 'other'),
    spent_on: s(x, 'spent_on'),
    recorded_by_name: s(x, 'recorded_by_name'),
  });

/** The typed fields of a budget head. */
export type HeadFields = {
  name?: string;
  group?: string;
  currency?: string;
  minor?: number;
  kind?: string;
  amount?: number;
  every?: number;
  target?: number;
  by?: string;
  from?: string;
  refill?: boolean;
  amount_main?: number;
  household?: string;
};

/**
 * Read the typed fields of a budget head.
 *
 * @param x - The fields, as the log has them.
 * @returns The typed fields that the head has. The IDs are hex.
 * @throws Malformed if a field has an incorrect type.
 */
export const headFields = (x: wire.Fields): HeadFields =>
  readers.definedOnly({
    name: s(x, 'name'),
    group: r(x, 'group'),
    currency: s(x, 'currency'),
    minor: n(x, 'minor'),
    kind: s(x, 'kind'),
    amount: n(x, 'amount'),
    every: n(x, 'every'),
    target: n(x, 'target'),
    by: s(x, 'by'),
    from: s(x, 'from'),
    refill: b(x, 'refill'),
    amount_main: n(x, 'amount_main'),
    household: r(x, 'household'),
  });

/** The typed fields of an account. */
export type AccountFields = {
  name?: string;
  type?: string;
  own_type?: string;
  owed?: boolean;
  currency?: string;
  minor?: number;
  opening?: number;
  opened?: string;
  closed?: boolean;
  lent_to?: string;
  principal?: number;
  first_emi?: string;
  emi_base?: number;
  emi_base_on?: string;
  statement_day?: number;
  due_day?: number;
};

/**
 * Read the typed fields of an account.
 *
 * @param x - The fields, as the log has them.
 * @returns The typed fields that the account has.
 * @throws Malformed if a field has an incorrect type.
 */
export const accountFields = (x: wire.Fields): AccountFields =>
  readers.definedOnly({
    name: s(x, 'name'),
    type: s(x, 'type'),
    own_type: s(x, 'own_type'),
    owed: b(x, 'owed'),
    currency: s(x, 'currency'),
    minor: n(x, 'minor'),
    opening: n(x, 'opening'),
    opened: s(x, 'opened'),
    closed: b(x, 'closed'),
    lent_to: s(x, 'lent_to'),
    principal: n(x, 'principal'),
    first_emi: s(x, 'first_emi'),
    emi_base: n(x, 'emi_base'),
    emi_base_on: s(x, 'emi_base_on'),
    statement_day: n(x, 'statement_day'),
    due_day: n(x, 'due_day'),
  });

/** The typed fields of a group of budget heads. */
export type GroupFields = {name?: string; colour?: string};

/**
 * Read the typed fields of a group.
 *
 * @param x - The fields, as the log has them.
 * @returns The typed fields that the group has.
 * @throws Malformed if a field has an incorrect type.
 */
export const groupFields = (x: wire.Fields): GroupFields =>
  readers.definedOnly({name: s(x, 'name'), colour: s(x, 'colour')});

// The types of each reader, for the test that compares the fields with the
// content rules.
export const SHAPES = {
  entry: {
    read: entryFields,
    types: [
      'transfer',
      'income',
      'correction',
      'moved',
      'spend',
      'refund',
      'emi',
      'move',
    ],
  },
  head: {read: headFields, types: ['head']},
  account: {read: accountFields, types: ['account']},
  group: {read: groupFields, types: ['group']},
};
