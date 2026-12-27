// The types and functions that the parts of the engine share (review C.3.3).
import * as wire from '../wire.ts';
import {Fault} from '../faults.ts';
import * as rules from '../rules.ts';
import * as f from '../formats.ts';
import {ApiError, type Json} from '../api.ts';
import {type Db} from '../storage.ts';
import * as snap from '../snapshot.ts';
import {Workspace, type LogPage, type ServerEntry} from '../workspace.ts';
import {ENTRY_TYPES, INVITE_DAYS, SHARES} from '../content.ts';
import {clip} from '../limits.ts';
import {type HeadHeld} from '../holdings.ts';
import {formatAmount, type Side} from '../money.ts';
import {type StickerHead} from '../stickers.ts';
import {type Weekends} from '../repeat.ts';
import {type Day, nextStart, type Month} from '../months.ts';
import {type PivotRow} from '../analytics.ts';
import {PLAN_KEYS, samePlan} from '../models.ts';
import * as readers from '../check.ts';
import {
  accountFields,
  type AccountFields,
  entryFields,
  type EntryFields,
  groupFields,
  type GroupFields,
  headFields,
  type HeadFields,
} from '../records.ts';
import type {Engine} from '../engine.ts';

// The engine: all the work of the app, but not the screens.
// It runs in the database worker (worker.ts), and in Node for the tests.
// It holds accounts, the unlock step, devices, workspaces, membership and sync
// (protocol.md).

export const {sodium} = wire;
export type Bytes = Uint8Array;

// The place of a what-if, as the screen sends it and the record keeps it
// (version 22).
export type Place = {
  kind: 'head' | 'group' | 'account';
  id: string;
  amount?: number;
  part?: number;
  rest?: boolean;
};
/**
 * Read a place from the fields of a what-if record.
 *
 * @param x - The fields of the place.
 * @returns The place.
 * @throws Malformed if the fields have no place, or a field has the wrong type.
 */
export const placeOut = (x: wire.Fields): Place => {
  const kind = (['head', 'group', 'account'] as const).find(k => x[k])!;
  return {
    kind,
    id: wire.hex(readers.bytes(x[kind])),
    ...(x.amount !== undefined
      ? {amount: readers.num(x.amount)}
      : x.part !== undefined
        ? {part: readers.num(x.part)}
        : {rest: true}),
  };
};
/**
 * Write a place as the fields of a what-if record.
 *
 * @param p - The place.
 * @returns The fields.
 * @throws Malformed if the place has no part, no amount and no `rest`.
 */
export const placeIn = (p: Place): wire.Fields => ({
  [p.kind]: wire.fromHex(p.id),
  ...(p.rest
    ? {rest: true}
    : p.part !== undefined
      ? {part: p.part}
      : {amount: readers.num(p.amount, 'amount')}),
});
/**
 * Calculate the amount of each place.
 *
 * An amount is as given, or it is a part of the income.
 * A `rest` place gets the income that the other places leave (6a, PR 3).
 * This amount is never less than zero.
 *
 * @param income - The income to put in the places.
 * @param list - The places.
 * @returns The places, each with its amount as `n`.
 */
export function placeAmounts(
  income: number,
  list: Place[]
): Array<Place & {n: number}> {
  const fixed = list.map(p => ({
    ...p,
    n: p.rest
      ? 0
      : p.part !== undefined
        ? Math.round((income * p.part) / SHARES)
        : (p.amount ?? 0),
  }));
  const rest = income - fixed.reduce((t, p) => t + p.n, 0);
  return fixed.map(p => (p.rest ? {...p, n: Math.max(0, rest)} : p));
}

/**
 * Find the places that the scenarios name, and the money that "Now" leaves
 * for them (review C.3.2).
 *
 * @param now - The income now, and what each head and each group gets now.
 * @param scenarios - The scenarios, in the sequence of the screen.
 * @returns Each place one time, in the sequence in which it first occurs, and
 *   the income now less what these places get now. An account gets nothing.
 */
export function nowRows<P extends Pick<Place, 'kind' | 'id'>>(
  now: {
    income: number;
    head: Record<string, number>;
    group: Record<string, number>;
  },
  scenarios: Array<{places: P[]}>
): {rows: P[]; left: number} {
  const rows = new Map<string, P>();
  for (const s of scenarios)
    for (const x of s.places)
      if (!rows.has(`${x.kind}:${x.id}`)) rows.set(`${x.kind}:${x.id}`, x);
  const list = [...rows.values()];
  const given = list.reduce(
    (t, x) => t + (x.kind === 'account' ? 0 : (now[x.kind][x.id] ?? 0)),
    0
  );
  return {rows: list, left: now.income - given};
}

/**
 * A change that this device does not write, with the code of the rule.
 *
 * The server uses the same codes.
 * Thus, callers make decisions on the code, not on the words (review C.1.1).
 * The worker sends `code` to the page.
 */
export class Refused extends Error {
  readonly code: string;
  /**
   * Make the error.
   *
   * @param message - The words of the error.
   * @param code - The code of the rule.
   */
  constructor(message: string, code: string) {
    super(message);
    this.code = code;
  }
}

// Argon2id with 256 MiB and 3 passes, also the minimum (protocol.md).
export const KDF = {opslimit: 3, memlimit: 256 * 1024 * 1024};
// More than this would make the device stop responding.
export const KDF_MAX = {opslimit: 10, memlimit: 1024 * 1024 * 1024};
/**
 * Find if an invite is open.
 *
 * An open invite is not used and not canceled.
 * Also, it is not past its expiry plus 7 days.
 * A request from before the expiry stays valid for these 7 days.
 *
 * @param i - The invite.
 * @returns True if the invite is open.
 */
export const inviteOpen = (i: rules.Invite): boolean =>
  !i.used && Date.now() <= i.expires + INVITE_DAYS * 86400000;
export const REAUTH_MS = 5 * 60 * 1000;

export type Status = 'signed_out' | 'session_expired' | 'locked' | 'ready';
export type EngineEvent =
  | {type: 'status'; status: Status}
  | {type: 'online'; online: boolean}
  | {type: 'workspace'; id: string}
  | {type: 'check'; id: string}
  | {type: 'workspaces'}
  | {type: 'notifications'};

export type DeviceRow = {
  device_id: Bytes;
  device_name: string;
  device_sign_seed: Bytes;
  device_exchange_sk: Bytes;
};
export type AccountKeys = {
  umk: Bytes | null;
  identity_seed: Bytes | null;
  exchange_sk: Bytes | null;
  notify_sk: Bytes | null;
  recovery_code: Bytes | null;
};
export type AccountRow = {user_id: Bytes; username: string} & DeviceRow &
  AccountKeys;

export const maybeBytes = readers.nullable(readers.bytes);

/**
 * Read the account row of the device.
 *
 * @param r - The row, as SQLite gives it.
 * @returns The account.
 * @throws Malformed if a column is of the wrong type.
 */
export function readAccount(r: Record<string, unknown>): AccountRow {
  return {
    user_id: readers.bytes(r.user_id, 'user_id'),
    username: readers.str(r.username, 'username'),
    device_id: readers.bytes(r.device_id, 'device_id'),
    device_name: readers.str(r.device_name, 'device_name'),
    device_sign_seed: readers.bytes(r.device_sign_seed, 'device_sign_seed'),
    device_exchange_sk: readers.bytes(
      r.device_exchange_sk,
      'device_exchange_sk'
    ),
    umk: maybeBytes(r.umk, 'umk'),
    identity_seed: maybeBytes(r.identity_seed, 'identity_seed'),
    exchange_sk: maybeBytes(r.exchange_sk, 'exchange_sk'),
    notify_sk: maybeBytes(r.notify_sk, 'notify_sk'),
    recovery_code: maybeBytes(r.recovery_code, 'recovery_code'),
  };
}

// The setup of the server, which the sign-in screen must know.
export type Setup = {
  first_account: boolean;
  signups_open: boolean;
  landing: boolean;
  console: boolean;
};

// A passkey, as the server lists it.
export type Passkey = {
  id: number;
  name: string;
  created_at: string;
  last_used_at: string | null;
};

/**
 * Read a passkey from the server's list.
 *
 * @param v - The value.
 * @param what - The name of the value, for the error.
 * @returns The passkey.
 * @throws Malformed if a field is missing or of the wrong type.
 */
export function readPasskey(v: unknown, what = 'passkey'): Passkey {
  const r = readers.rec(v, what);
  return {
    id: readers.num(r.id, `${what}.id`),
    name: readers.str(r.name, `${what}.name`),
    created_at: readers.str(r.created_at, `${what}.created_at`),
    last_used_at: readers.nullable(readers.str)(
      r.last_used_at,
      `${what}.last_used_at`
    ),
  };
}

// A device of this account.
// The server lists it, or this device did not complete its revoke yet,
// or it is only in a log.
export type Device = {
  id: string;
  name: string;
  created_at?: string;
  last_seen_at?: string;
  this_device?: boolean;
  waiting_since?: string | null;
  unfinished?: 'lost' | 'signed_out';
  unlisted?: true;
};

/**
 * Read a device from the server's list.
 *
 * @param v - The value.
 * @param what - The name of the value, for the error.
 * @returns The device.
 * @throws Malformed if a field is missing or of the wrong type.
 */
export function readDevice(v: unknown, what = 'device'): Device {
  const r = readers.rec(v, what);
  return {
    id: readers.str(r.id, `${what}.id`),
    name: readers.str(r.name, `${what}.name`),
    created_at: readers.str(r.created_at, `${what}.created_at`),
    last_seen_at: readers.str(r.last_seen_at, `${what}.last_seen_at`),
    this_device: readers.bool(r.this_device, `${what}.this_device`),
    waiting_since: readers.nullable(readers.str)(
      r.waiting_since,
      `${what}.waiting_since`
    ),
  };
}

/**
 * Make a budget head in the form that the stickers read.
 *
 * @param h - The head, as the Budget shows it.
 * @returns Its kind, currency, refill, target and months.
 * @throws Malformed if its target is not a number.
 */
export function stickerHead(h: {
  kind: string;
  currency: string;
  refill?: unknown;
  target?: unknown;
  months: Month[];
}): StickerHead {
  const target = readers.optNum(h.target, 'target');
  return {
    kind: h.kind,
    currency: h.currency,
    refill: h.refill === true,
    ...(target === undefined ? {} : {target}),
    months: h.months,
  };
}

/**
 * Read what the server tells about the latest snapshot.
 *
 * @param v - The `snapshot` of the server.
 * @returns The snapshot.
 *   Or null if there is no snapshot, or if its seq, epoch, size, hash or
 *   signature is not valid.
 * @throws Error if a check fails for a cause other than a malformed value.
 */
export function readLatest(v: unknown): snap.Latest | null {
  if (!readers.isRec(v)) return null;
  try {
    const seq = readers.num(v.seq, 'seq');
    const epoch = readers.num(v.epoch, 'epoch');
    if (!Number.isSafeInteger(seq) || !Number.isSafeInteger(epoch)) return null;
    // A damaged time is left out, as a damaged device id is.
    const madeAt = typeof v.made_at === 'number' ? v.made_at : undefined;
    return {
      seq,
      epoch,
      // A damaged value does not name a device.
      device_id: typeof v.device_id === 'string' ? v.device_id : '',
      size: readers.num(v.size, 'size'),
      hash: readers.str(v.hash, 'hash'),
      signature: readers.str(v.signature, 'signature'),
      ...(madeAt === undefined ? {} : {made_at: madeAt}),
    };
  } catch (e) {
    if (e instanceof readers.Malformed) return null;
    throw e;
  }
}

/** A saved SQL snippet, as the console lists it. */
export interface Snippet {
  id: string;
  name: string;
  sql: string;
  by: string;
}

/** A variable of a saved SQL view: its name, its type and its first value. */
export interface ViewVar {
  name: string;
  type: string;
  default?: string;
}

/**
 * Read a saved view's variable.
 *
 * @param v - The stored value.
 * @param what - What it is, for the error.
 * @returns The variable.
 * @throws Malformed if it is not a map of strings.
 */
export function readViewVar(v: unknown, what = 'var'): ViewVar {
  const r = readers.rec(v, what);
  const d = readers.optStr(r.default, 'default');
  return {
    name: readers.str(r.name, 'name'),
    type: readers.str(r.type, 'type'),
    ...(d === undefined ? {} : {default: d}),
  };
}

/**
 * A row of the Log. It is a change, a row for a member or a shared account,
 * or a row for a budget head that goes over.
 */
export interface LogRow {
  seq: number;
  at: number;
  by: string | null;
  type: string;
  id?: string;
  action: string;
  fields?: FieldsOut & AnyFields;
  was?: FieldsOut & AnyFields;
  changed?: string[];
  key?: string;
  unsent?: boolean;
  member?: string;
  role?: string | null;
  open?: Array<{name: string; left: number; currency: string; minor: number}>;
  parts?: Array<{id: string; paid_for: string; amount: number}>;
  total?: number;
  accountNames?: Array<string | null>;
  now?: FieldsOut & AnyFields;
  gone?: boolean;
  addedBy?: string | null;
  addedAt?: number | null;
  repeat?: RuleSummary;
}

/**
 * Fold rows of the Log together.
 *
 * - The deletes of an undo go into the row of the import, if the member who
 *   did the undo made them.
 * - Debts recorded together are one row (1a): the row of the newest part,
 *   with all the parts.
 *
 * @param rows - The rows of the Log, with the oldest first. The function
 *   changes the list.
 * @throws Malformed if a field has an incorrect type.
 */
export function foldLogRows(rows: LogRow[]): void {
  const undoneBy = new Map(
    rows
      .filter(r => r.type === 'import' && r.action === 'update')
      .map(r => [r.id, r.by])
  );
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i];
    const imp = r.fields?.import;
    if (
      r.action === 'delete' &&
      ENTRY_TYPES.includes(r.type) &&
      typeof imp === 'string' &&
      imp &&
      undoneBy.get(imp) === r.by
    )
      rows.splice(i, 1);
  }
  // Debts recorded together are one row (1a): the row of the newest part,
  // with all the parts.
  const batches = new Map<string, LogRow[]>();
  for (const r of rows) {
    const batch = r.fields?.batch;
    if (r.type === 'debt' && r.action === 'create' && batch)
      batches.set(readers.str(batch, 'batch'), [
        ...(batches.get(readers.str(batch)) ?? []),
        r,
      ]);
  }
  for (const parts of batches.values()) {
    const keep = parts.at(-1)!;
    keep.parts = parts.map(r => ({
      id: readers.str(r.id, 'id'),
      paid_for: readers.str(r.fields?.paid_for, 'paid_for'),
      amount: readers.num(r.fields?.amount, 'amount'),
    }));
    keep.total = parts.reduce(
      (n, r) => n + readers.num(r.fields?.amount, 'amount'),
      0
    );
    for (const r of parts.slice(0, -1)) rows.splice(rows.indexOf(r), 1);
  }
}

/**
 * Find the user IDs that the rows of the Log name.
 *
 * @param rows - The rows of the Log.
 * @returns The user IDs, as hex.
 */
export function logPeople(rows: LogRow[]): Set<string> {
  return new Set(
    rows.flatMap(r =>
      [
        r.by,
        r.member,
        r.fields?.whose,
        r.fields?.paid_by,
        r.fields?.paid_for,
        r.fields?.paid_to,
        ...(r.parts ?? []).map(x => x.paid_for),
      ].filter((x): x is string => typeof x === 'string' && !!x)
    )
  );
}

/** The summary of a recurring rule (Engine.ruleSummary). */
export type RuleSummary = {
  id: string;
  kind: string;
  every: number | null;
  unit: string | null;
  last_day: boolean;
  weekends: Weekends | undefined;
  ask: boolean;
  start: string;
  ends: string | null;
  failed: {due: string; code: string} | null;
  note: string | null;
  head: string | null;
  account: string | null;
  to: string | null;
  loan: string | null;
  amount: number | null;
  currency: string | null;
  minor: number | null;
  entry: EntryFieldsOut;
};

// An entry for the page: its fields (ids as hex), the person who made it,
// the time, and the names that its ids refer to.
/** One entry as the screens read it (Engine.entryJson). */
export type EntryOut = {type: string; id: string} & FieldsOut & {
    deleted: boolean;
    by: string | null;
    at: number | null;
    seq: number;
    fromName: string | null | undefined;
    toName: string | null | undefined;
    accountName: string | null | undefined;
    headName: string | null | undefined;
    loanName: string | null | undefined;
    unsent: boolean;
  } & EntryFields;
/** An entry of a list: it has its date and its amount (review C.1.7). */
export type EntryRow = EntryOut & {date: string; amount: number};
/**
 * Check that an entry of a list has its date and its amount.
 *
 * @param e - The entry.
 * @returns The same entry, with the two fields typed.
 * @throws Malformed if a field is missing or has an incorrect type.
 */
export const entryRow = (e: EntryOut): EntryRow =>
  merged(e, {
    date: readers.str(e.date, 'date'),
    amount: readers.num(e.amount, 'amount'),
  });
/** Your side of a change to a member account (Engine.yourSide). */
export type YourSide = {
  id: string;
  side: string;
  name: string;
  currency: string;
  minor: number;
  amount: number;
  head: string | null;
  other: string | null;
} | null;
export type Budget = Awaited<ReturnType<Engine['workBudget']>>;

// Where a budget head that stopped went (version 21).
// It closed and it is still open, or it went into other heads by their parts.
export type HeadStop = {
  from: string;
  how: string;
  left: number;
  open?: boolean;
  into?: Array<{head: string; part: number; n: number}>;
  started?: boolean;
};

// Where the money of a long-term head is.
// `longTerm` sets it on the head as `holding`.
export type Holding = HeadHeld & {
  into: string | null;
  intoName: string | null;
  from: string | null;
  rows: Array<{account: string; n: number; name: string; closed: boolean}>;
  starts: Array<{id: string; account: string; name: string; amount: number}>;
  accounts: Array<{id: string; name: string}>;
};

// The household of your Home head: the share for this month, your part,
// and if you left (`homeHeadView`).
export type HomeView = {
  share: {
    month: string;
    amount: number;
    heads: Array<{name: string; amount: number}>;
  } | null;
  part: number | null;
  left: {at: string; removed: boolean} | null;
};

// The data that a budget head gets after it is made:
// the view of a Home head, and the holding of a long-term head.
export type HeadExtra = Partial<HomeView> & {holding?: Holding};

// A change since the last time that an account balanced, for a reconcile.
// It is a change to an entry (edited, deleted or added late),
// or a change to the opening.
type ChangeInfo = {
  moved?: number;
  was: number;
  now: number;
  by: string | null;
  at: number | null;
  byName?: string | null;
  byIsUsername?: boolean;
};
export type Changed =
  | (EntryRow & ChangeInfo & {change: 'edited' | 'deleted' | 'added'})
  | (ChangeInfo & {change: 'opening'});

// The ticks that a reconcile keeps on this device until it balances (1a).
export type ReconcileDraft = {date?: string; bank?: string; ticks?: string[]};

/**
 * Read a reconcile's kept ticks.
 *
 * @param v - The value, parsed from the row's JSON.
 * @returns The draft.
 * @throws Malformed if it is not an object or a field is of the wrong type.
 */
export function readDraft(v: unknown): ReconcileDraft {
  const r = readers.rec(v, 'draft');
  return {
    date: readers.optStr(r.date, 'date'),
    bank: readers.optStr(r.bank, 'bank'),
    ticks:
      r.ticks === undefined
        ? undefined
        : readers.listOf(r.ticks, readers.str, 'ticks'),
  };
}

// The data of a snapshot note: whose device made the snapshot, when,
// and what was wrong.
type SnapNote = {
  device: string;
  by?: string | null;
  name?: string | null;
  madeAt?: number | null;
  why?: string;
  mine?: boolean;
  replaced?: boolean;
};

/**
 * Read what a snapshot note keeps.
 *
 * @param v - The value, parsed from the row's JSON.
 * @returns The note's data.
 * @throws Malformed if it is not an object or a field is of the wrong type.
 */
export function readSnapNote(v: unknown): SnapNote {
  const r = readers.rec(v, 'data');
  const strOrNull = readers.optStr;
  return {
    device: readers.str(r.device, 'device'),
    by: strOrNull(r.by, 'by'),
    name: strOrNull(r.name, 'name'),
    madeAt: readers.optNum(r.madeAt, 'madeAt'),
    why: readers.optStr(r.why, 'why'),
    mine: readers.optBool(r.mine, 'mine'),
    replaced: readers.optBool(r.replaced, 'replaced'),
  };
}

// The data of a notification, by kind: the person and the item that it is
// about.
export type NoteData = {
  member?: string;
  role?: string | null;
  by?: string;
  device?: string;
  name?: string | null;
  lost?: boolean;
  code?: string;
  entityType?: string;
  entity?: string;
  action?: string;
  seq?: number;
  madeAt?: number | null;
  differed?: boolean;
  count?: number;
  // The fields of a reminder (`ReminderData`).
  kind?: string;
  due?: string;
  when?: string;
  ref?: string;
};

// A notification for the page: its data, with the names and words that this
// device has now.
export type Notification = Omit<NoteData, 'kind'> & {
  id: number;
  kind: string;
  workspaceId: string | null;
  at: number;
  read: boolean;
  who?: string | null;
  whoIsUsername?: boolean;
  byName?: string | null;
  byIsUsername?: boolean;
  entry?: ReturnType<Engine['entryJson']>;
  yours?: YourSide;
  text?: string | null;
  maker?: string | null;
  roleName?: string;
  path?: string;
};

/**
 * Read what a notification keeps.
 *
 * @param v - The value, parsed from the row's JSON.
 * @returns The notification's data.
 * @throws Malformed if it is not an object or a field is of the wrong type.
 */
export function readNote(v: unknown): NoteData {
  const r = readers.rec(v, 'data');
  const str = readers.optStr;
  const num = readers.optNum;
  const bool = readers.optBool;
  const strOrNull = readers.optStr;
  // Return only the keys that are stored.
  // The data is spread over the row, and it can name its own kind.
  return readers.definedOnly({
    member: str(r.member, 'member'),
    role: strOrNull(r.role, 'role'),
    by: str(r.by, 'by'),
    device: str(r.device, 'device'),
    name: strOrNull(r.name, 'name'),
    lost: bool(r.lost, 'lost'),
    code: str(r.code, 'code'),
    entityType: str(r.entityType, 'entityType'),
    entity: str(r.entity, 'entity'),
    action: str(r.action, 'action'),
    seq: num(r.seq, 'seq'),
    madeAt: readers.optNum(r.madeAt, 'madeAt'),
    differed: bool(r.differed, 'differed'),
    count: num(r.count, 'count'),
    kind: str(r.kind, 'kind'),
    due: str(r.due, 'due'),
    when: str(r.when, 'when'),
    ref: str(r.ref, 'ref'),
  });
}

// The subject of a reminder, on a day: the due date of a card, an export,
// an EMI or an entry that repeats.
export type ReminderData = {
  kind: string;
  due: string;
  when: string;
  ref: string;
};

/**
 * Read a reminder's data from a notification.
 *
 * @param d - The notification's data.
 * @returns The reminder's data.
 * @throws Malformed if a field is missing.
 */
export function reminderData(d: NoteData): ReminderData {
  return {
    kind: readers.str(d.kind, 'kind'),
    due: readers.str(d.due, 'due'),
    when: readers.str(d.when, 'when'),
    ref: readers.str(d.ref, 'ref'),
  };
}

/**
 * Read a reminder's data as saved with it.
 *
 * @param v - The value, parsed from the row's JSON.
 * @returns The reminder's data.
 * @throws Malformed if a field is missing or of the wrong type.
 */
export function readReminderData(v: unknown): ReminderData {
  return reminderData(readNote(v));
}

// The account as the server tells it. A sync reads it: its workspaces,
// the households that it left, and the devices that wait.
export type ServerMe = {
  identity_pk: string;
  exchange_pk: string;
  has_password?: boolean;
  umk_by_password?: string | null;
  workspaces: Array<{id: string; kind: string; role: string; last_seq: number}>;
  left?: Array<{id: string; at: string; removed: boolean}>;
  waiting_devices?: Array<{
    id: string;
    pairing: string;
    name: string;
    since: string;
  }>;
};

/**
 * Read an optional list.
 *
 * @param v - The value, if any.
 * @param item - Reads each item.
 * @param what - The field's name, for the error.
 * @returns The items, or undefined if there is no value.
 * @throws Malformed if the value is not a list, or an item is not valid.
 */
const optList = <T>(
  v: unknown,
  item: (x: unknown, what: string) => T,
  what: string
) => (v === undefined ? undefined : readers.listOf(v, item, what));

/**
 * Read the account as the server tells it.
 *
 * @param r - The response of the server.
 * @returns The account.
 * @throws Malformed if a field is missing or of the wrong type.
 */
export function readMe(r: Json): ServerMe {
  return {
    identity_pk: readers.str(r.identity_pk, 'identity_pk'),
    exchange_pk: readers.str(r.exchange_pk, 'exchange_pk'),
    has_password: readers.optBool(r.has_password, 'has_password'),
    umk_by_password: readers.optStr(r.umk_by_password, 'umk_by_password'),
    workspaces: readers.listOf(
      r.workspaces,
      (v, what) => {
        const w = readers.rec(v, what);
        return {
          id: readers.str(w.id, `${what}.id`),
          kind: readers.str(w.kind, `${what}.kind`),
          role: readers.str(w.role, `${what}.role`),
          last_seq: readers.num(w.last_seq, `${what}.last_seq`),
        };
      },
      'workspaces'
    ),
    left: optList(
      r.left,
      (v, what) => {
        const l = readers.rec(v, what);
        return {
          id: readers.str(l.id, `${what}.id`),
          at: readers.str(l.at, `${what}.at`),
          removed: readers.bool(l.removed, `${what}.removed`),
        };
      },
      'left'
    ),
    waiting_devices: optList(
      r.waiting_devices,
      (v, what) => {
        const d = readers.rec(v, what);
        return {
          id: readers.str(d.id, `${what}.id`),
          pairing: readers.str(d.pairing, `${what}.pairing`),
          name: readers.str(d.name, `${what}.name`),
          since: readers.str(d.since, `${what}.since`),
        };
      },
      'waiting_devices'
    ),
  };
}

// A new device that waits for approval, as the server lists it.
export type Pairing = {
  id: string;
  device_name: string;
  exchange_pk: string;
  mac: string;
};

/**
 * Read a waiting new device from the server's list.
 *
 * @param v - The value.
 * @param what - The name of the value, for the error.
 * @returns The pairing.
 * @throws Malformed if a field is missing or of the wrong type.
 */
export function readPairing(v: unknown, what = 'pairing'): Pairing {
  const r = readers.rec(v, what);
  return {
    id: readers.str(r.id, `${what}.id`),
    device_name: readers.str(r.device_name, `${what}.device_name`),
    exchange_pk: readers.str(r.exchange_pk, `${what}.exchange_pk`),
    mac: readers.str(r.mac, `${what}.mac`),
  };
}

/**
 * Make a pair of signing keys from a seed.
 *
 * @param seed - The seed.
 * @returns The public key and the private key.
 */
export const signKeys = (
  seed: Bytes
): {publicKey: Bytes; privateKey: Bytes; keyType: string} =>
  sodium.crypto_sign_seed_keypair(seed);
/**
 * Calculate the public exchange key from a private exchange key.
 *
 * @param sk - The private key.
 * @returns The public key.
 */
export const exchangePk = (sk: Bytes): Bytes =>
  sodium.crypto_scalarmult_base(sk);
/**
 * Write an id as the text of a UUID.
 *
 * @param b - The id, as bytes.
 * @returns The UUID, as text.
 */
export const uuid = (b: Bytes): string => f.uuidText(b);

// Signed in, but locked: no master key, and none of the keys that it opens.
export const LOCKED: AccountKeys = {
  umk: null,
  identity_seed: null,
  exchange_sk: null,
  notify_sk: null,
  recovery_code: null,
};
/**
 * Make the account keys from a master key and the key bundle that it opens.
 *
 * @param umk - The master key.
 * @param b - The key bundle.
 * @returns The account keys.
 */
export const keysOf = (umk: Bytes, b: f.KeyBundle): AccountKeys => ({
  umk,
  identity_seed: b.identitySeed,
  exchange_sk: b.exchangeSk,
  notify_sk: b.notifySk,
  recovery_code: b.recoveryCode,
});
/**
 * Make the key bundle from the account keys.
 *
 * The keys must be there, thus the account must be unlocked.
 *
 * @param k - The account keys.
 * @returns The key bundle.
 */
export const bundleOf = (k: AccountKeys): f.KeyBundle => ({
  identitySeed: k.identity_seed!,
  exchangeSk: k.exchange_sk!,
  notifySk: k.notify_sk!,
  recoveryCode: k.recovery_code!,
});

/**
 * Seal a workspace key to the exchange key of a member, as the server keeps it.
 *
 * @param epoch - The epoch of the workspace key.
 * @param userId - The user id of the member.
 * @param key - The workspace key.
 * @param pk - The public exchange key of the member.
 * @returns The epoch, the user id and the sealed key.
 */
export const wrapKey = (
  epoch: number,
  userId: Bytes,
  key: Bytes,
  pk: Bytes
): {epoch: number; user_id: string; sealed: string} => ({
  epoch,
  user_id: uuid(userId),
  sealed: wire.b64e(sodium.crypto_box_seal(key, pk)),
});

/**
 * Stretch a password with Argon2id in a worker that stops after it.
 *
 * The 256 MiB of the stretch go back to the device when the worker stops
 * (review C.4.7). If the device cannot start a worker (the tests in Node),
 * the stretch runs here.
 *
 * @param password - The password.
 * @param salt - The salt.
 * @param opslimit - The number of passes.
 * @param memlimit - The memory, in bytes.
 * @returns The stretched password, 32 bytes.
 * @throws Error if the device does not have the memory.
 */
export async function stretch(
  password: string,
  salt: Bytes,
  opslimit: number,
  memlimit: number
): Promise<Bytes> {
  /**
   * Stretch the password here, in this worker.
   *
   * @returns The stretched password.
   * @throws Error if the device does not have the memory.
   */
  const here = () => {
    try {
      return wire.stretchPassword(password, salt, opslimit, memlimit);
    } catch {
      throw new Fault('no_memory');
    }
  };
  let w: Worker;
  try {
    w = new Worker('/assets/stretch.js', {type: 'module'});
  } catch {
    return here();
  }
  try {
    return await new Promise<Bytes>((resolve, reject) => {
      w.addEventListener('message', ({data}: MessageEvent) =>
        readers.isRec(data) && data.key instanceof Uint8Array
          ? resolve(data.key)
          : reject(new Fault('no_memory'))
      );
      // The worker did not start: do the stretch here.
      w.addEventListener('error', () => {
        try {
          resolve(here());
        } catch (e) {
          reject(e);
        }
      });
      w.postMessage({password, salt, opslimit, memlimit}, []);
    });
  } finally {
    w.terminate();
  }
}

/**
 * Make the data for a new password.
 *
 * @param password - The password.
 * @returns The data that the server stores (the Argon2 settings and the auth
 *   key), and the key that locks the master key.
 */
export async function newPassword(password: string): Promise<{
  fields: {
    kdf: {salt: string; opslimit: number; memlimit: number};
    auth_key: string;
  };
  passwordKey: Bytes;
}> {
  const salt = f.random(16);
  const [authKey, passwordKey] = wire.splitPassword(
    await stretch(password, salt, KDF.opslimit, KDF.memlimit)
  );
  return {
    fields: {
      kdf: {salt: wire.b64e(salt), ...KDF},
      auth_key: wire.b64e(authKey),
    },
    passwordKey,
  };
}

/**
 * Show an amount in the currency of a member account.
 *
 * A member account always gives its minor (content.ts, SHARED).
 *
 * @param n - The amount, in the smallest unit of the currency.
 * @param m - The member account.
 * @returns The amount as shown.
 * @throws Malformed if a field has an incorrect type.
 */
export const memberAmount = (n: number, m: {fields: wire.Fields}): string =>
  formatAmount(n, readers.str(m.fields.currency), readers.num(m.fields.minor));

/**
 * Write the name of a member account as its owner reads it.
 *
 * @param m - The member account.
 * @returns "your" and the name of the account, or "your account" if it has no
 *   name.
 * @throws Malformed if a field has an incorrect type.
 */
export const yourAccount = (m: {fields: wire.Fields}): string =>
  `your ${readers.optStr(m.fields.name) ?? 'account'}`;

/**
 * Run a step, and ignore a refusal from the server.
 *
 * A refusal that ends the session is not ignored.
 *
 * @param step - The step.
 * @throws The error of the step, if it is not a refusal from the server or if
 *   it ends the session.
 */
export const tolerate = async (step: () => Promise<void>): Promise<void> => {
  try {
    await step();
  } catch (e) {
    if (!(e instanceof ApiError) || e.endsSession) throw e;
  }
};

/**
 * Change a refusal from the server into null.
 *
 * If the device is offline or the session ends, the error stays.
 *
 * @param e - The thrown value.
 * @returns null.
 * @throws The same value, if it is not a refusal from the server, if the
 *   device is offline, or if the session ends.
 */
export const quietly = (e: unknown): null => {
  if (e instanceof ApiError && e.code !== 'offline' && !e.endsSession)
    return null;
  throw e;
};

/**
 * Keep the result of a lookup for each key.
 *
 * @param fn - The lookup.
 * @returns The lookup, which runs only one time for each key.
 */
export const memoByKey = <T>(fn: (k: Bytes) => T): ((k: Bytes) => T) => {
  const m = new Map<string, T>();
  return (k: Bytes) => {
    const h = wire.hex(k);
    if (!m.has(h)) m.set(h, fn(k));
    return m.get(h)!;
  };
};

/**
 * Read the parts of the members.
 *
 * @param x - The parts, if any.
 * @returns The hex ID and the part of each member.
 * @throws Malformed if a member or a part has the wrong type.
 */
export const shareParts = (
  x: wire.Value | undefined
): Array<{member: string; part: number}> =>
  wire.fieldsList(x ?? []).map(p => ({
    member: wire.hex(readers.bytes(p.member)),
    part: readers.num(p.part),
  }));

/**
 * Read the tags of an entry.
 *
 * @param e - The fields of the entry.
 * @returns Its tags.
 * @throws Malformed if the tags are not a list of strings.
 */
export const tagsOf = (e: wire.Fields): string[] =>
  readers.listOf(e.tags ?? [], readers.str);

// The values that the public methods of Engine give to the page.

/** One item of the list that Engine.listWorkspaces gives. */
export type WorkspaceSummary = {
  id: string;
  kind: string;
  status: string;
  reason: string | null;
  name: string | null;
  currency: string | null;
  role: string | null;
  scopes: string[];
  pending: number;
  syncFailure: string | null;
  serverProblems: number;
  download: {got: number; size: number} | null;
  snapshotNotice: {
    seq: number;
    madeAt: number | null;
    maker: string | null;
    mine: boolean;
    replaced: boolean;
  } | null;
};

/** The value that Engine.savedCopy gives. */
export type SavedCopy = {
  latest: {seq: number; madeAt: number | null; maker: string | null} | null;
  unknown: boolean;
  startedFrom: {seq: number; madeAt: number | null} | null;
  checked: {at: number | null; result: string} | null;
  checking: {done: number; total: number} | null;
  mayCheck: boolean;
  monthly: boolean;
};

/** One item of the list that Engine.accounts gives. */
export type AccountView = {id: string} & wire.Fields &
  AccountFields & {
    name: string;
    type: string;
    currency: string;
    minor: number;
    opening: number;
    opened: string;
    closed: boolean;
    closedAt: number | null;
    side: Side;
    balance: number;
    hasEntries: boolean;
    balancedOn: string | null;
    balancedSeq: number;
    changedSince: boolean;
    corrections: Array<{
      id: string;
      amount: number;
      date: string;
      note: string;
    }>;
    emiDues?: string[] | undefined;
    card?:
      | {
          next: string;
          statement?: undefined;
          owed?: undefined;
          paid?: undefined;
          left?: undefined;
          minimum?: undefined;
          due?: undefined;
          earlier?: undefined;
        }
      | {
          statement: string;
          owed: number;
          paid: number;
          left: number;
          minimum: number | undefined;
          due: string;
          next: string;
          earlier: Array<{
            date: string;
            owed: number;
            minimum: number | undefined;
            due: string;
          }>;
        }
      | undefined;
  };

/** The value that Engine.reconcileView gives. */
export type ReconcileView = {
  base: number;
  since: string;
  first: boolean;
  entries: Array<EntryRow & {moved: number}>;
  corrections: Array<{id: string; amount: number; date: string; note: string}>;
  draft: ReconcileDraft | null;
  changed: Changed[];
  changedTotal: number;
};

/** One item of the list that Engine.memberAccounts gives. */
export type MemberAccount = {
  id: string;
  name: string;
  label: string;
  currency: string;
  minor: number;
  opened: string;
  owner: string;
  ownerName: string | null;
  mine: boolean;
  member: boolean;
  stopped: boolean;
  closed: boolean;
  hasEntries: boolean;
};

/** One item of the list that Engine.sharing gives. */
export type SharingRow = {
  id: string;
  name: string | null;
  listed: boolean;
  uses: boolean;
  waiting: boolean;
};

/** The value that Engine.repeating gives. */
export type RepeatingView = {
  rules: Array<{
    next: string | null;
    id: string;
    kind: string;
    every: number | null;
    unit: string | null;
    last_day: boolean;
    weekends: Weekends | undefined;
    ask: boolean;
    start: string;
    ends: string | null;
    failed: {due: string; code: string} | null;
    note: string | null;
    head: string | null;
    account: string | null;
    to: string | null;
    loan: string | null;
    amount: number | null;
    currency: string | null;
    minor: number | null;
    entry: EntryFieldsOut;
  }>;
  may: boolean;
};

/** The value that Engine.rulePage gives. */
export type RulePage = {
  id: string;
  kind: string;
  every: number | null;
  unit: string | null;
  last_day: boolean;
  weekends: Weekends | undefined;
  ask: boolean;
  start: string;
  ends: string | null;
  failed: {due: string; code: string} | null;
  note: string | null;
  head: string | null;
  account: string | null;
  to: string | null;
  loan: string | null;
  amount: number | null;
  currency: string | null;
  minor: number | null;
  entry: EntryFieldsOut;
  deleted: boolean;
  coming: Array<{
    due: string;
    day: string;
    state: 'made' | 'waiting' | 'skipped' | 'next';
    entry: EntryFieldsOut;
    once: boolean;
  }>;
  made: Array<{
    id: string;
    type: string;
    date: string;
    amount: number | undefined;
  }>;
  by: string | null;
  before: Array<{id: string; start: string | null}>;
  may: boolean;
  today: string;
} | null;

/** One item of the list that Engine.waitingDues gives. */
export type WaitingDue = {
  id: string;
  due: string;
  rule: RuleSummary;
  entry: EntryFieldsOut;
  may: boolean;
};

/** One item of the list that Engine.upcomingReminders gives. */
export type UpcomingReminder = {
  kind: string;
  due: string;
  when: string;
  ref: string;
  text: string;
  path: string;
  id: string;
  sendAt: number;
};

/** The value that Engine.importView gives. */
export type ImportView = {
  accounts: Array<{
    id: string;
    name: string;
    type: string;
    currency: string;
    minor: number;
    opened: string;
    columns: ({id: string} & FieldsOut) | null;
  }>;
  known: Array<{
    id: string;
    type: string;
    account: string;
    amount: number;
    date: string;
    waiting: boolean;
  }>;
  heads: Array<{id: string; name: string; currency: string; kind: string}>;
  noteHeads: Record<string, string>;
  me: string;
  main: string | null;
  monthDay: number | null;
  may: {
    import: boolean;
    spend: boolean;
    refund: boolean;
    income: boolean;
    transfer: boolean;
    columns: boolean;
    joinSpend: boolean;
    joinIncome: boolean;
    undo: boolean;
  };
};

/** One item of the list that Engine.imports gives. */
export type ImportSummary = {
  id: string;
  accounts: Array<string | null>;
  rows: number;
  saved: number;
  queued: number;
  // The rows in the queue, without the deletes of joined entries.
  queuedRows: number;
  unsent: number;
  undone: number | null;
  by: string | null;
  at: number | null;
  // True if rows can still come from a different device (review B.1.10).
  arriving: boolean;
};

/** The value that Engine.undoView gives. */
export type UndoView = {
  gone: string[];
  stay: Array<
    EntryRow & {
      currency: string | undefined;
      minor: number | undefined;
      why: string;
      changedBy: string | null;
    } & {changedByName: string | null}
  >;
};

/** The value that Engine.headless gives. */
export type HeadlessView = {
  rows: Array<
    EntryRow & {
      currency: string | undefined;
      minor: number | undefined;
    }
  >;
  recent: string[];
};

/** The value that Engine.debts gives. */
export type DebtsView = {
  pairs: Array<{
    a: string;
    b: string;
    currency: string;
    owes: string | null;
    to: string | null;
    amount: number;
    minor: number;
    left: undefined;
    debts: Array<{
      id: string;
      seq: number;
      paid_by: string;
      amount: number;
      currency: string;
      date: string;
      paid_for: string;
      left: number;
      settled: boolean;
    }>;
    settles: Array<
      FieldsOut & {
        id: string;
        seq: number;
        paid_by: string;
        amount: number;
        currency: string;
        date: string;
      } & {paid_to: string}
    >;
  }>;
  allSquare: boolean;
  names: Record<string, {name: string | null; username: boolean}>;
  members: string[];
  me: string;
};

/** The value that Engine.history gives. */
export type HistoryView = {
  deleted: boolean;
  changes: Array<{
    seq: number;
    action: string;
    by: string;
    byName: string | null;
    byIsUsername: boolean;
    at: number;
    fields: Array<{field: string; to: string | null}>;
  }>;
  now: Array<{field: string; to: string}>;
};

/** The value that Engine.drafts gives. */
export type DraftsView = {
  drafts: Array<{
    id: string;
    month: string;
    name: string;
    reason: string;
    by: string;
    at: number | null;
    changes: number;
    live: {by: string; at: number | null} | null;
    behind: boolean;
  }>;
  next: string;
  nextName: string;
  names: Record<string, {name: string | null; username: boolean}>;
};

/** The value that Engine.draft gives. */
export type DraftView = {
  id: string;
  month: string;
  name: string;
  prev: string;
  reason: string;
  by: string;
  live: {by: string; at: number | null} | null;
  started: boolean;
  moved: {name: string; to: string} | null;
  behind: {id: string; reason: string; name: string} | null;
  later: Array<{from: string; name: string; reason: string}>;
  against: {id: string | null; reason: string; name: string} | null;
  currency: string | null;
  minor: number;
  groups: Array<{
    id: string;
    name: string;
    colour: string | undefined;
    heads: Array<{
      id: string;
      name: string;
      kind: string;
      currency: string;
      minor: number;
      refill: boolean;
      own: boolean;
      live: wire.Fields & HeadFields;
      draft: wire.Fields & HeadFields;
      perMonth: {live: number; draft: number};
      changed: boolean;
      note: string | null;
      answer: {[key: string]: wire.Value} | null;
      stop: {
        how: wire.Value;
        into: Array<{head: string; part: number; name: string | null}>;
      } | null;
      added: boolean;
      balance: number;
      pausedFrom: string | null;
    }>;
  }>;
  changes: number;
  household: boolean;
  names: Record<string, {name: string | null; username: boolean}>;
  members: string[];
  check: {
    heads: {live: number; draft: number};
    expected: {
      live: wire.Value | null;
      draft: wire.Value | null;
      changed: boolean;
    } | null;
    ratio: {
      live: Array<{member: string; part: number}> | null;
      draft: Array<{member: string; part: number}> | null;
      changed: boolean;
    } | null;
  };
};

/** The value that Engine.headMonth gives. */
export type HeadMonthView = {
  head: {
    id: string;
    name: string;
    kind: string;
    currency: string;
    minor: number;
  };
  name: string;
  start: string;
  given: number;
  movedIn: number;
  movedOut: number;
  carried: number;
  spent: number;
  refunded: number;
  handed: number;
  got: number;
  left: number;
  paused: boolean;
  entries: Array<
    EntryRow & {moved: number} & {wasHead?: string | null} & {
      byName: string | null;
      byIsUsername: boolean;
    }
  >;
};

/** One item of the list that Engine.tags gives. */
export type TagCount = {tag: string; count: number};

/** The value that Engine.tagEntries gives. */
export type TagEntries = {
  tag: string;
  entries: Array<EntryRow & {currency: string | null}>;
  mine: number;
};

/** The value that Engine.pivot gives. */
export type PivotView = {
  rows: string;
  cols: string;
  fig: string;
  in: string;
  range: string;
  from: string;
  to: string;
  cols_: string[];
  main: string | null;
  mainMinor: number;
  missing: number;
  tables: Array<{
    currency: string;
    foot: {cells: Array<number | null>; total: number | null};
    minor: number;
    rows: Array<PivotRow & {label: string; colour: string | null}>;
  }>;
  currencies: string[];
  blank: boolean;
  options: {
    groups: Array<{id: string; name: string}>;
    heads: Array<{id: string; name: string; group: string}>;
    accounts: Array<{id: string; name: string}>;
    tags: string[];
  };
};

/** One item of the list that Engine.views gives. */
export type SavedView = {
  id: string;
  name: string;
  path: string;
  query: string;
  who: string;
  roles: string[];
  members: string[];
  by: string;
  byName: string;
  mine: boolean;
  may: boolean;
  copy: boolean;
  vars: ViewVar[];
  roleNames: string[];
};

/** The value that Engine.exportStatus gives. */
export type ExportStatus = {
  last: {day: string; kind: string; by: string; byName: string} | null;
  mine: string | null;
  reminded: boolean;
  off: boolean;
  until: number | null;
  allOff: boolean;
  auto: {every: string; to: string};
  myAuto: {every: string; to: string};
  mayAuto: boolean;
  backedUp: boolean;
  due: boolean;
};

/** The value that Engine.projection gives. */
export type ProjectionView = {
  from: string;
  name: string;
  currency: string | null;
  minor: number;
  household: boolean;
  draft: {id: string | null; reason: string; live: boolean} | null;
  months: Array<{
    start: string;
    name: string;
    live: {given: number; expected: number | null; left: number | null};
    draft: {given: number; expected: number | null; left: number | null} | null;
  }>;
  heads: Array<{
    id: string;
    name: string;
    kind: string;
    currency: string;
    minor: number;
    group: string;
    live: Array<number | null> | undefined;
    draft: Array<number | null> | null;
  }>;
  groups: Array<{id: string; name: string}>;
  targets: Array<{
    id: string;
    name: string;
    currency: string;
    minor: number;
    live:
      | {
          stopped: string;
          reached?: undefined;
          target?: undefined;
          short?: undefined;
          need?: undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached: string;
          target: number | undefined;
          short?: undefined;
          need?: undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached?: undefined;
          target?: undefined;
          short: string;
          need: number | undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached?: undefined;
          target?: undefined;
          short?: undefined;
          need?: undefined;
          later: boolean;
        }
      | undefined;
    draft:
      | {
          stopped: string;
          reached?: undefined;
          target?: undefined;
          short?: undefined;
          need?: undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached: string;
          target: number | undefined;
          short?: undefined;
          need?: undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached?: undefined;
          target?: undefined;
          short: string;
          need: number | undefined;
          later?: undefined;
        }
      | {
          stopped?: undefined;
          reached?: undefined;
          target?: undefined;
          short?: undefined;
          need?: undefined;
          later: boolean;
        }
      | null;
  }>;
};

/** The value that Engine.scenarios gives. */
export type ScenariosView = {
  currency: string | null;
  minor: number;
  household: boolean;
  now: {
    income: number;
    head: Record<string, number>;
    group: Record<string, number>;
    left: number;
  };
  scenarios: Array<{
    id: string;
    name: string;
    income: number;
    places: Array<{
      kind: 'head' | 'group' | 'account';
      id: string;
      amount?: number;
      part?: number;
      rest?: boolean;
      n: number;
      name: string | null;
    }>;
    total: number;
    left: number;
  }>;
  rows: ScenariosView['scenarios'][number]['places'];
  heads: Array<{id: string; name: string; group: string}>;
  groups: Array<{id: string; name: string}>;
  accounts: Array<{id: string; name: string}>;
};

/** One item of the list that Engine.accountEntries gives. */
export type AccountEntry = EntryRow & {moved: number} & {
  changedSeq?: number;
  changedBy?: string;
  changedAt?: number;
} & {
  byName: string | null;
  byIsUsername: boolean;
  changedByName: string | null;
  changedByIsUsername: boolean;
};

/** The value that Engine.log gives. */
export type LogView = {
  rows: LogRow[];
  names: Record<string, {name: string | null; username: boolean}>;
  roles: Record<string, string>;
  seen: number;
  applied: number;
};

/** One item of the list that Engine.attention gives. */
export type AttentionItem = {
  id: number;
  workspace_id: string;
  code: string;
  entity_type: string | null;
  action: string | null;
  client_time: number | null;
  fields: string[];
};

/** One item of the list that Engine.members gives. */
export type MemberView = {
  userId: string;
  name: string | null;
  nameIsUsername: boolean;
  role: string;
  roleName: string;
  me: boolean;
  fingerprint: string;
};

/** One item of the list that Engine.roles gives. */
export type RoleSummary = {
  id: string;
  name: string;
  preset: boolean;
  members: number;
};

/** One item of the list that Engine.waitingToJoin gives. */
export type JoinRequest = {
  workspaceId: string;
  requestedAt: number;
  validUntil: number | null;
  cancelled: boolean;
};

/** One item of the list that Engine.openInvites gives. */
export type OpenInvite = {
  id: string;
  role: string;
  roleName: string;
  by: string | null;
  madeAt: number | null;
  expires: number;
  waiting: boolean;
};

/** The value that Engine.workspaceProblems gives. */
export type WorkspaceProblems = {
  status: string;
  serverProblems: Array<{seq: number; verdict: string; author: Bytes | null}>;
  snapshots: Array<{
    kind: string;
    seq: number | null;
    at: number;
    why: string | null;
    size: number | null;
    maker: string | null;
  }>;
};

/** The value that Engine.entity gives. */
export type EntityView = {
  fields: wire.Fields;
  deleted: boolean;
  conflict: boolean;
  pending?: boolean;
};

export const OFFLINE = ['spend', 'refund'];
export const DEBT_TYPES = ['debt', 'settle']; // Version 16.
// A history does not show what no person typed. Examples are the decimals, the
// import that it came from, the first month of a head, and a join.
export const HISTORY_SKIP = [
  'minor',
  'import',
  'join',
  'household',
  'entry',
  'recorded_by',
  'batch',
  'transfer',
  'rule',
  'rule_due',
  'tz',
  'follows',
];
export const DEBT_PEOPLE = ['paid_by', 'paid_for', 'paid_to'];
export const HISTORY_AMOUNTS = [
  'amount',
  'amount_to',
  'amount_head',
  'amount_main',
  'principal',
  'target',
  'opening',
  'refill_to',
];
// The devices of earners check each workspace one time each month (6b).
export const CHECK_EVERY_MS = 30 * 86_400_000;
// The time with no save before the monthly check starts.
export const CHECK_IDLE_MS = 60_000;
// The device in a note when no device is known.
export const NO_DEVICE = '00'.repeat(16);

/**
 * Order stopped heads so that each head comes before the heads that it gives
 * to (review N2). Heads in a loop keep the order that they had.
 *
 * @param list - The heads, by the date of their stop.
 * @param takers - Gives the hex of the heads that a head gives to.
 * @returns The heads in the new order.
 */
export function chainOrder<T>(
  list: Array<[string, T]>,
  takers: (h: T) => string[]
): Array<[string, T]> {
  const left = new Map(list);
  const out: Array<[string, T]> = [];
  while (left.size) {
    const taken = new Set([...left.values()].flatMap(takers));
    const next = [...left].find(([id]) => !taken.has(id)) ?? [...left][0];
    out.push(next);
    left.delete(next[0]);
  }
  return out;
}

/**
 * Compare two values from SQLite, as bytes or as other values.
 *
 * @param u - A value.
 * @param v - The other value.
 * @returns True if they are equal.
 */
const sameValue = (u: unknown, v: unknown): boolean =>
  u instanceof Uint8Array && v instanceof Uint8Array
    ? wire.equal(u, v)
    : u === v;

/**
 * Find the first seq at which two copies hold different logs.
 *
 * The control entries must be the same. Each change must have the same seq,
 * change ID and device, and the same hash of its entry when both copies have
 * that hash (review A.2).
 *
 * @param a - A copy.
 * @param b - The other copy.
 * @param upTo - The last seq to compare.
 * @returns The first seq that differs, or null if the logs agree.
 */
export function logDifference(a: Db, b: Db, upTo: number): number | null {
  /**
   * Read the log of a copy, in seq order.
   *
   * @param db - The copy.
   * @returns A row for each entry.
   */
  const rows = (db: Db) =>
    db.selectArrays(
      `select seq, body, signature, null, 0 from control where seq <= ?1
       union all select seq, change_id, device_id, entry_hash, 1 from changes where seq <= ?1
       order by seq`,
      [upTo]
    );
  const [x, y] = [rows(a), rows(b)];
  const same = sameValue;
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const [p, q] = [x[i], y[i]];
    if (!p || !q) return Number((p ?? q)[0]);
    // A change with no hash is a difference (review A.2).
    const hashes =
      p[4] === 0 || (p[3] instanceof Uint8Array && same(p[3], q[3]));
    if (
      !same(p[0], q[0]) ||
      !same(p[1], q[1]) ||
      !same(p[2], q[2]) ||
      !same(p[4], q[4]) ||
      !hashes
    )
      return Math.min(Number(p[0]), Number(q[0]));
  }
  return null;
}

// The tables in the hash: name, columns (empty for all), order. The hash of
// each entry is left out: copies from before it have none. A test checks that
// each table and column of the schema is here or in NOT_DIGESTED (review C.2).
export const DIGESTED: Array<[string, string[], string]> = [
  ['control', [], 'seq'],
  [
    'changes',
    'seq change_id author device_id entity_type entity_id action payload seen_seq epoch client_time verdict server_fault ignored'.split(
      ' '
    ),
    'seq',
  ],
  ['entities', [], 'entity_type, entity_id'],
  ['fields', [], 'entity_type, entity_id, field'],
  ['device_seqs', [], 'device_id'],
];
// What the hash leaves out: each copy opens its own keys, meta holds the seq.
export const NOT_DIGESTED = {tables: ['keys', 'meta'], changes: ['entry_hash']};

/**
 * Calculate a hash of the contents of a database, read in order, to compare
 * two copies.
 *
 * The hash does not include the keys. Each copy opens the keys that it needs,
 * and the app checks them against the commitments of the log in all cases.
 * SQLite writes each row as text (`quote()`), and the hash takes the text in
 * parts of 64 KB, with a pause between tables (review C.4.3).
 *
 * @param db - The database.
 * @returns The hash, as hex.
 */
function* digestSteps(db: Db): Generator<void, string> {
  const h = sodium.crypto_generichash_init(null, 32);
  const te = new TextEncoder();
  for (const [t, named, order] of DIGESTED) {
    // The names come from this list and from the schema of this app.
    const cols = named.length
      ? named
      : db
          .selectValues(`select name from pragma_table_info('${t}')`)
          .map(String);
    const row = cols.map(c => `quote("${c}")`).join(` || ',' || `);
    let part = `${t}\n`;
    db.exec({
      sql: `select ${row} from ${t} order by ${order}`,
      rowMode: 'array',
      callback: r => {
        part += `${typeof r[0] === 'string' ? r[0] : ''}\n`;
        if (part.length >= 65_536) {
          sodium.crypto_generichash_update(h, te.encode(part));
          part = '';
        }
      },
    });
    sodium.crypto_generichash_update(h, te.encode(part));
    yield;
  }
  return wire.hex(sodium.crypto_generichash_final(h, 32));
}

/**
 * Calculate the hash of a copy that only the check uses, with a pause after
 * each table.
 *
 * @param db - The database.
 * @returns The hash, as hex.
 */
export async function digest(db: Db): Promise<string> {
  const steps = digestSteps(db);
  for (let r = steps.next(); ; r = steps.next()) {
    if (r.done) return r.value;
    await pause();
  }
}

/**
 * Calculate the hash of the copy that the device uses, with no pause. Thus no
 * sync changes it while the hash is made.
 *
 * @param db - The database.
 * @returns The hash, as hex.
 */
export function digestNow(db: Db): string {
  const steps = digestSteps(db);
  for (let r = steps.next(); ; r = steps.next()) if (r.done) return r.value;
}

// The hash of a copy at its seq, so that a copy that did not move is not read
// two times.
const digests = new WeakMap<Workspace, {seq: number; hash: string}>();
/**
 * Calculate the hash of a Workspace that a check made, or give the hash from
 * before if its seq did not change.
 *
 * @param ws - The Workspace.
 * @returns The hash, as hex.
 */
export async function digestAt(ws: Workspace): Promise<string> {
  const kept = digests.get(ws);
  if (kept?.seq === ws.appliedSeq) return kept.hash;
  const hash = await digest(ws.db);
  digests.set(ws, {seq: ws.appliedSeq, hash});
  return hash;
}

// The entries that a check applies in one transaction.
export const APPLY_PART = 50;
/**
 * Wait for the calls that wait to run.
 *
 * @returns A promise that resolves after them.
 */
export const pause = (): Promise<void> =>
  new Promise<void>(r => setTimeout(r, 0));

// The pages of the log that one check got.
export type LogCache = {entries: ServerEntry[]; keys: LogPage['keys']};
/**
 * Get the kept entries after a seq, up to a last seq.
 *
 * @param log - The kept pages.
 * @param after - The last seq that the copy applied.
 * @param until - The last seq to give.
 * @returns The entries, or none if the kept pages do not start just after
 *   `after`.
 */
export function keptAfter(
  log: LogCache,
  after: number,
  until: number
): ServerEntry[] {
  const first = log.entries[0]?.seq;
  if (first === undefined || after + 1 < first) return [];
  const at = after + 1 - first;
  return log.entries.slice(at, at + 500).filter(e => e.seq <= until);
}

/**
 * Get the device that a snapshot names, as hex.
 *
 * If the device ID from the server is not valid, the function gives zeros.
 * Thus such an ID never causes a sync to fail.
 *
 * @param latest - The snapshot.
 * @returns The device ID as hex, or zeros.
 */
export const snapshotDevice = (latest: {device_id?: string}): string =>
  wire.uuidHex(latest.device_id ?? '') ?? '00'.repeat(16);
/**
 * Make the name of a member for a push notification.
 *
 * The function cuts the name at its first punctuation, and puts it in quotes.
 * Thus the name cannot look like the words of the app (review A.15).
 *
 * @param name - The name of the member.
 * @returns The name in quotes, or "A member" if no name remains.
 */
export const alertName = (name: unknown): string => {
  const cut =
    typeof name === 'string'
      ? // clip() keeps whole characters (an emoji is two UTF-16 units).
        clip(name.split(/[\p{P}\p{S}]/u)[0].trim(), 30)
      : '';
  return cut ? `“${cut}”` : 'A member';
};
/**
 * Get the amount of a spend, a refund or a transfer in the main currency.
 *
 * This is the one rule for this amount (review A.10). The amount is 0
 * when no field gives it. The amount of a transfer is the amount of its
 * `from` side.
 *
 * @param type - The type of the entry.
 * @param x - The fields of the entry.
 * @param cur - The currency of the entry.
 * @param main - The main currency, or null if there is none.
 * @param other - The other currency: of the `to` account, or of the head.
 * @returns The amount in the main currency, or 0.
 * @throws Malformed if a field has an incorrect type.
 */
export const entryInMain = (
  type: string,
  x: wire.Fields,
  cur: string,
  main: string | null,
  other?: string
): number => {
  if (!main) return 0;
  if (cur === main) return readers.num(x.amount);
  if (type === 'transfer')
    return other === main
      ? readers.optNum(x.amount_to) || readers.num(x.amount)
      : (readers.optNum(x.amount_main) ?? 0);
  return (
    readers.optNum(x.amount_main) ||
    (other === main ? (readers.optNum(x.amount_head) ?? 0) : 0)
  );
};
/**
 * Get the stop of a head in a draft, if it has one (version 21).
 *
 * @param p - The plan of the head in the draft.
 * @returns The stop, or null if there is none.
 */
export const stopOf = (p: wire.Fields): wire.Fields | null =>
  wire.isFields(p.stop) && p.stop.how ? p.stop : null;
/**
 * Tell if a draft changes a head: its plan, an answer to a question, or a stop
 * (review A.2).
 *
 * @param was - The plan of the head before the draft.
 * @param drafted - The plan of the head in the draft.
 * @param own - The fields of the head in the draft.
 * @param wasStop - The stop before the draft, or null if there was none.
 * @returns `true` if the draft changes the head.
 */
export const headChanged = (
  was: wire.Fields,
  drafted: wire.Fields,
  own: wire.Fields,
  wasStop: wire.Fields | null
): boolean =>
  !samePlan(was, drafted) ||
  !!(wire.isFields(own.answer) && own.answer.choice) ||
  !wire.same(stopOf(own) ?? undefined, wasStop ?? undefined);
/**
 * Find the fields of a copied share that must change.
 *
 * The head and the month name the share, so they do not change. A field stays
 * after a change sets it, thus a share with no amount in the main currency
 * any more sets it to 0.
 *
 * @param had - The fields of the share now.
 * @param want - The fields that the share must have.
 * @returns The fields to send, or an empty record if none change.
 */
export function shareUpdate(had: wire.Fields, want: wire.Fields): wire.Fields {
  const diff = Object.fromEntries(
    Object.entries(want).filter(
      ([n, v]) => n !== 'head' && n !== 'month' && !wire.same(had[n], v)
    )
  );
  if (had.amount_main !== undefined && want.amount_main === undefined)
    diff.amount_main = 0;
  return diff;
}

/**
 * Get the expected income of a month (build.md, Income).
 *
 * @param w - The fields of the workspace.
 * @param start - The first day of the month.
 * @returns The amount in the main currency, or null if none is set.
 * @throws Malformed if a field has an incorrect type.
 */
export const expectedAt = (w: wire.Fields, start: string): number | null =>
  readers.optNum(
    wire
      .fieldsList(w.expected ?? [])
      .findLast(x => readers.str(x.from) <= start)?.amount
  ) ?? null;

/**
 * Get the ratio in force before a date.
 *
 * @param w - The fields of the workspace.
 * @param end - The date. The ratio must start before it.
 * @returns The record of the ratio, or undefined if there is none.
 * @throws Malformed if a field has an incorrect type.
 */
export const ratioAt = (w: wire.Fields, end: string): wire.Fields | undefined =>
  wire.fieldsList(w.ratio ?? []).findLast(x => readers.str(x.from) < end);

/**
 * Put the expected income and the ratio of a draft or a model over others.
 *
 * An expected income of 0 and an empty ratio keep the values below them.
 *
 * @param base - The values below.
 * @param base.expected - The expected income below.
 * @param base.ratio - The shares of the ratio below.
 * @param over - The draft or the model, or null.
 * @returns The values that the draft or the model gives.
 */
export const totalsOver = (
  base: {expected: wire.Value | null; ratio: wire.Value | undefined},
  over: {expected?: wire.Value; ratio?: wire.Value} | null
): {expected: wire.Value | null; ratio: wire.Value | undefined} => ({
  expected: over?.expected || base.expected,
  ratio:
    Array.isArray(over?.ratio) && over.ratio.length ? over.ratio : base.ratio,
});

/**
 * Get the expected income and the ratio of a month, with a draft over them.
 *
 * @param w - The fields of the workspace, as the live models make them.
 * @param month - The first day of the month.
 * @param day - The month's day of the workspace.
 * @param other - A draft or a model over the live values, or null.
 * @returns The expected income and the shares of the ratio.
 * @throws Malformed if a field has an incorrect type.
 */
export const draftTotals = (
  w: wire.Fields,
  month: string,
  day: Day,
  other: wire.Fields | null
): {expected: wire.Value | null; ratio: wire.Value | undefined} =>
  totalsOver(
    {
      expected: expectedAt(w, month),
      ratio: ratioAt(w, nextStart(month, day))?.shares,
    },
    other
  );

/**
 * Get what a draft or a model holds for the money of a head, without its note
 * or its answer.
 *
 * @param p - The plan of the head.
 * @returns Only the fields of the plan.
 */
export const planOnly = (p: wire.Fields): wire.Fields =>
  Object.fromEntries(
    PLAN_KEYS.filter(k => p[k] !== undefined).map(k => [k, p[k]])
  );
/**
 * Get the member who has all of it while a household has no ratio: its first
 * member (home.ts, partsFor).
 *
 * @param ws - The workspace of the household.
 * @returns The user ID of the first member as hex, or null if there are no
 *   members.
 */
export const firstMember = (ws: Workspace): string | null =>
  [...ws.state.members.keys()][0] ?? null;

// The ID fields of entries: hex from the screens, bytes in the log.
const ID_FIELDS = [
  'from',
  'to',
  'account',
  'whose',
  'head',
  'group',
  'loan',
  'import',
];
export const SEND_MAX = 500;
// A request with one of these refusals can pass after this device reads the
// log again. The cause is a device change, or the changes of this device
// (review A.17).
export const AFTER_PULL = ['device_not_current', 'device_seq_gap'];
export type HomeIncome = {
  expected: Array<{from: string; amount: number}>;
  came: Array<{date: string; n: number}>;
};
/**
 * Change shares from the screens for the log: member IDs from hex to bytes.
 *
 * @param x - The shares.
 * @returns The shares for the log.
 */
export const sharesIn = (
  x: wire.Fields[]
): Array<{member: Bytes; part: wire.Value}> =>
  x.map(s => ({member: wire.fromHex(readers.str(s.member)), part: s.part}));
/**
 * Change shares from the log for the screens: member IDs as hex, and parts as
 * numbers.
 *
 * @param x - The shares.
 * @returns The shares for the screens.
 */
export const sharesOut = (
  x: wire.Fields[]
): Array<{member: string; part: number}> =>
  x.map(s => ({
    member: wire.hex(readers.bytes(s.member)),
    part: readers.num(s.part),
  }));
/**
 * Change a head from the screens for the log: ID fields from hex to bytes.
 *
 * The `from` of a head is the day that it was added, not the head of a move.
 * Thus `from` stays as it is.
 *
 * @param h - The fields of the head.
 * @returns The fields for the log.
 */
export const headIn = ({from, ...h}: wire.Fields): wire.Fields => ({
  ...idsIn(h),
  ...(from === undefined ? {} : {from}),
  ...(h.shares ? {shares: sharesIn(wire.fieldsList(h.shares))} : {}),
});
/**
 * Change a head from the log for the screens: IDs as hex, and its shares.
 *
 * @param h - The fields of the head.
 * @returns The head for the screens.
 */
export const headOut = (
  h: wire.Fields
): FieldsOut &
  HeadFields & {
    shares?: Array<{member: string; part: number}>;
    reshared?: Array<{
      from: string;
      shares: Array<{member: string; part: number}>;
    }>;
  } =>
  merged(merged(idsOut(h), headFields(h)), {
    ...(h.shares ? {shares: sharesOut(wire.fieldsList(h.shares))} : {}),
    ...(h.reshared
      ? {
          reshared: wire.fieldsList(h.reshared).map(r => ({
            from: readers.str(r.from),
            shares: sharesOut(wire.fieldsList(r.shares)),
          })),
        }
      : {}),
  });

/**
 * Merge two objects, and keep the two types.
 *
 * If the two objects have the same key, the value of the second object
 * stays. If you use a spread, it removes the index signature of the first
 * object.
 *
 * @param a - The first object, for example the fields of a record.
 * @param b - The second object, for example what the app calculates from
 *   these fields.
 * @returns A new object with the keys of the two objects.
 */
export function merged<T extends object, U extends object>(a: T, b: U): T & U {
  return {...a, ...b};
}

/**
 * Compare two rows to put the newest first: by the dates in the rows, then by
 * when they were added.
 *
 * @param a - One row.
 * @param b - The other row.
 * @returns A number below zero if `a` comes first.
 * @throws `Malformed` if the date of a row is not a string.
 */
export function byDateDesc(
  a: {date?: unknown; seq: number},
  b: {date?: unknown; seq: number}
): number {
  return (
    readers.str(b.date).localeCompare(readers.str(a.date)) || b.seq - a.seq
  );
}
export const REMIND_AT = '09:00'; // Until a user picks a time in Settings (10b).
/**
 * Change a day and "HH:MM" to a time, in the time zone of this device (7a).
 *
 * @param day - The day.
 * @param hm - The time of the day, as "HH:MM".
 * @returns The time, in milliseconds.
 */
export const localTime = (day: string, hm: string): number =>
  new Date(
    +day.slice(0, 4),
    +day.slice(5, 7) - 1,
    +day.slice(8, 10),
    +hm.slice(0, 2),
    +hm.slice(3, 5)
  ).getTime();
/**
 * Add days to a day.
 *
 * @param day - The day.
 * @param n - The number of days to add.
 * @returns The new day.
 */
export const addDays = (day: string, n: number): string =>
  new Date(Date.parse(day) + n * 86_400_000).toISOString().slice(0, 10);
/**
 * Get the time zone of this device.
 *
 * @returns The name of the time zone, or "UTC" if the device does not give
 *   one.
 */
export const zone = (): string =>
  Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
/**
 * Make the ID of a push notification from a change and the user who gets it.
 *
 * The same change and the same user always give the same ID.
 *
 * @param change - The ID of the change.
 * @param to - The user ID of the person who gets the notification.
 * @returns The ID, as a UUID.
 */
export const alertId = (change: Bytes, to: Bytes): string =>
  uuid(wire.blake2b(wire.concat(change, to), null, 16));
/**
 * Change the ID fields from hex to bytes, for the log.
 *
 * @param x - The fields from the screens.
 * @returns The fields, with the ID fields as bytes.
 */
export const idsIn = (x: wire.Fields): wire.Fields =>
  Object.fromEntries(
    Object.entries(x).map(([k, v]) => [
      k,
      ID_FIELDS.includes(k) ? wire.fromHex(readers.str(v)) : v,
    ])
  );
// A value for the page: bytes as hex, at all levels.
export type Plain =
  | boolean
  | number
  | string
  | Plain[]
  | {[key: string]: Plain};
// The fields of a record for the page. The bytes at the top level are hex.
// The values in them are as the log has them.
export type FieldsOut = {[key: string]: Exclude<wire.Value, Uint8Array>};
/**
 * Change a value for JSON: bytes as hex, at all levels.
 *
 * @param v - The value.
 * @returns The value for JSON.
 */
const jsonOut = (v: wire.Value): Plain =>
  v instanceof Uint8Array
    ? wire.hex(v)
    : Array.isArray(v)
      ? v.map(jsonOut)
      : typeof v === 'object'
        ? fieldsJson(v)
        : v;
/**
 * Change fields for JSON: bytes as hex, at all levels.
 *
 * @param x - The fields.
 * @returns The fields for JSON.
 */
export const fieldsJson = (x: wire.Fields): {[key: string]: Plain} =>
  Object.fromEntries(Object.entries(x).map(([k, v]) => [k, jsonOut(v)]));
// The typed fields of each kind of record, for the rows of the Log (review
// C.1.7). Each name has one kind in all the shapes.
export type AnyFields = EntryFields & HeadFields & AccountFields & GroupFields;
/** The fields of an entry for the page, with its typed fields. */
export type EntryFieldsOut = FieldsOut & EntryFields;
/**
 * Read the typed fields of a record of a type.
 *
 * @param type - The type of the record.
 * @param x - The fields, as the log has them.
 * @returns The typed fields, or no fields for a type with no shape.
 * @throws Malformed if a field has an incorrect type.
 */
const typedFor = (type: string, x: wire.Fields): AnyFields =>
  ENTRY_TYPES.includes(type) || type === 'move'
    ? entryFields(x)
    : type === 'head'
      ? headFields(x)
      : type === 'account'
        ? accountFields(x)
        : type === 'group'
          ? groupFields(x)
          : {};
/**
 * Change fields of a record for the page: IDs as hex, and the typed fields.
 *
 * @param type - The type of the record.
 * @param x - The fields.
 * @returns The fields for the page.
 * @throws Malformed if a field has an incorrect type.
 */
export const fieldsOut = (
  type: string,
  x: wire.Fields
): FieldsOut & AnyFields => merged(idsOut(x), typedFor(type, x));
/**
 * Change the fields of an entry for the page: IDs as hex, and the typed fields.
 *
 * @param x - The fields.
 * @returns The fields for the page.
 * @throws Malformed if a field has an incorrect type.
 */
export const entryOut = (x: wire.Fields): EntryFieldsOut =>
  merged(idsOut(x), entryFields(x));
/**
 * Change fields for the page: the bytes at the top level as hex.
 *
 * @param x - The fields.
 * @returns The fields for the page.
 */
export const idsOut = (x: wire.Fields): FieldsOut =>
  Object.fromEntries(
    Object.entries(x).map(([k, v]) => [
      k,
      v instanceof Uint8Array ? wire.hex(v) : v,
    ])
  );
/**
 * Check that a type is an entry type.
 *
 * @param type - The type.
 * @returns The same type.
 * @throws Error if the type is not an entry type.
 */
export function entryType(type: string): string {
  if (!ENTRY_TYPES.includes(type)) throw new Fault('not_entry');
  return type;
}

/**
 * Tell if the workspace has an export on or after a day, and up to another
 * day.
 *
 * The reminder, Backups and the sticker use this test (review C.2.7).
 *
 * @param ws - The workspace.
 * @param start - The first day.
 * @param until - The last day. Without it, all the days after `start` count.
 * @returns `true` if the workspace has an export in these days.
 */
export const exportedSince = (
  ws: Workspace,
  start: string,
  until = '9999'
): boolean =>
  ws
    .entities('export')
    .some(
      x =>
        readers.str(x.fields.day) >= start && readers.str(x.fields.day) <= until
    );

/**
 * Make the key of a share from its head and month.
 *
 * @param head - The ID of the head.
 * @param month - The month.
 * @returns The key.
 */
export const shareKey = (head: Bytes, month: string): string =>
  `${wire.hex(head)} ${month}`;

/**
 * Get a plan as the screen reads it, with the shares as hex and the typed
 * fields of a head.
 *
 * @param p - The plan.
 * @returns The plan.
 * @throws Malformed if a field has an incorrect type.
 */
export const plansOut = (p: wire.Fields): wire.Fields & HeadFields =>
  merged(
    p.shares ? merged(p, {shares: sharesOut(wire.fieldsList(p.shares))}) : p,
    headFields(p)
  );
