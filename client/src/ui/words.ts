// The words that the screens show, and the checks that the screens do.
// These are plain functions, with no page or engine behind them. Thus, unit
// tests can run them in Node.
// The file holds the words for codes and dates, the check of the recovery
// code, the descriptions of roles, and the names of devices.
import {currencyName, formatAmount} from '../money.ts';
import {LOCALE, shortDay} from '../dates.ts';
import {readFault} from '../faults.ts';
import {
  fixedMonth,
  localDay,
  monthIndex,
  monthStart,
  targetMonth,
} from '../months.ts';
import {LONG_KINDS} from '../limits.ts';
import {paidFromText, snapshotMeta, snapshotWhat} from '../alerts.ts';
import * as readers from '../check.ts';
import type {Notification} from '../engine.ts';
import type {Day, Month} from '../months.ts';
// `matchRank` stays in palette.ts because that file is pure (review C.1.22).
export {matchRank} from '../palette.ts';

/**
 * Write a message from the engine or the server as a sentence.
 *
 * @param e - The error, or a different value that the code threw.
 * @returns The sentence.
 */
export function sentence(e: unknown): string {
  if (readers.isRec(e) && e.code === 'too_many_passwords')
    return TOO_MANY_PASSWORDS;
  const code = readers.isRec(e) ? e.code : undefined;
  const data = readers.isRec(e) && readers.isRec(e.data) ? e.data : {};
  const m =
    typeof code === 'string' && Object.hasOwn(FAULTS, code)
      ? faultWords(code, data)
      : e instanceof Error
        ? e.message
        : String(e);
  const s = m.charAt(0).toUpperCase() + m.slice(1);
  return /[.!?]$/.test(s) ? s : `${s}.`;
}

/**
 * Write a part in hundredths of a percent as a percent.
 *
 * @param part - The part: 1250 is 12.5%.
 * @returns The percent as text, for example "12.5%".
 */
export const pct = (part: number): string =>
  `${(part / 100).toLocaleString(LOCALE, {maximumFractionDigits: 2})}%`;

/**
 * Write a part in hundredths of a percent as the text of a form field.
 *
 * @param part - The part: 1250 is "12.5".
 * @returns The percent as text, with no "%".
 */
export const pctField = (part: number): string => String(part / 100);

/**
 * Read the percent that the user typed as a part in hundredths of a percent
 * (review C.1.2).
 *
 * @param text - The percent, for example "12.5".
 * @returns The part, for example 1250. Text that is not a number gives NaN.
 */
export const pctIn = (text: string): number => Math.round(Number(text) * 100);

/**
 * Give a value of the data of a fault as text.
 *
 * @param data - The data.
 * @param key - The name of the value.
 * @returns The value as text, or "" if it is not there.
 */
const val = (data: Record<string, unknown>, key: string): string => {
  const v = data[key];
  if (typeof v === 'number') return v.toLocaleString(LOCALE);
  return typeof v === 'string' ? v : '';
};

// The words for each code of a fault of the engine (review C.3.6). The data
// of the fault fills each {name}.
export const FAULTS: Record<string, string> = {
  locked: 'locked',
  signed_in: 'this device is signed in',
  bad_kdf:
    'the server asked for password settings that Tallybound does not allow. Possibly, a person tampered with the server',
  master_key_wrong: "the master key does not open this account's keys",
  keys_mismatch: "the account's public keys do not match its private keys",
  recovery_wrong: 'that recovery code is not correct',
  approve_again: 'start again to approve this device',
  approval_not_yours: 'the approval did not come from your other device',
  no_waiting_device: 'no new device waits for approval with that code',
  password_for_keys: 'type your password to replace your keys',
  no_workspace: 'no such workspace on this device',
  cannot_change_workspace: 'you cannot change this workspace now',
  invite_other_workspace:
    'this is not the workspace that the invite link was for',
  log_other_workspace: 'this log belongs to another workspace',
  workspace_unverifiable:
    'cannot verify this workspace. Possibly, a person tampered with the server',
  account_gone: 'no such account',
  not_balanced: 'it does not balance any more. Look at it again',
  close_nonzero: 'you can close only an account at a zero balance',
  two_currencies:
    'This one is in two currencies: stop it and add it again with the two amounts',
  no_personal: 'no personal workspace',
  transfer_rows:
    'You cannot save the transfer on {date} ({problem}). Save its rows apart instead',
  import_gone: 'no such import',
  no_history: 'no history for that',
  answered_first: 'another person answered that first',
  set_month_day: "Set the month's day first",
  month_started_pick_one: 'That month started. Pick a later one.',
  month_before_today:
    'With that day, the month would start before today. Pick a later one.',
  month_before_empty:
    'The month before would have no days. Pick a later month.',
  month_would_move:
    '{draft} is live from {month}: its month would move. Change the day from a month after it.',
  early_7_days: 'Up to 7 days early only',
  only_start_day: 'Only on the day that it started',
  spent_from: 'Someone spent money from it',
  draft_gone: 'That draft is not here any more',
  month_started_plan: 'That month started. Plan a later month.',
  draft_fixed: 'You cannot change that draft now',
  month_started_pick_month: 'That month started. Pick a later month.',
  parts_100: 'The total of the parts must be 100%',
  live_stays: 'A draft made live stays',
  is_live: 'It is live',
  behind_live:
    '{draft} became live after this draft started. Make this draft current first.',
  draft_month_started: 'Its month started. Move this draft to a later month.',
  month_day_changed:
    "The month's day changed after this draft started. Move it first.",
  no_change_yet: 'This draft does not change anything yet',
  head_balance: '{name} has {money} {side}. Move money first, then close it.',
  head_into_stops: '{into} that {name} goes into also stops. Pick another.',
  month_gone: 'That month is not there any more',
  three_at_most: 'Three at most: delete one first',
  scenario_gone: 'That scenario is not here any more',
  no_memory:
    'This device does not have sufficient free memory for the password. Close other apps and tabs, then try again',
  not_entry: 'not an entry',
  copy_writers_only: 'Only earners and spenders keep a copy to check',
  log_stopped_early: 'The server stopped the log before its end.',
  rules_too_old:
    'this version of the app cannot write here. Reload the app to get a newer version',
  newer_rules: 'a change follows content rules that this app does not know yet',
  // Why the device stopped applying the log (Status).
  not_sealed_to_you: 'the key for epoch {epoch} is not sealed to you',
  key_not_signed:
    'the key for epoch {epoch} does not match the one its rotation signed',
  no_key: 'no key for epoch {epoch}',
  missing_key:
    'no key for epoch {epoch}: possibly, the server does not send it',
  log_skips: 'the log skips from {from} to {to}',
  entry_malformed: 'entry {seq} is malformed',
  control_invalid: 'control entry {seq} is invalid ({code})',
  // Why the device did not use a saved copy (Status).
  file_short: 'the file stops before its end',
  file_long: 'the file continues after its end',
  piece_changed: 'a piece of the file was changed',
  control_other_workspace: 'the control entries belong to another workspace',
  maker_not_current_then:
    'the device that made it was not a current device then',
  maker_not_member_then:
    'the member whose device made it was not a member then',
  maker_cannot_write_then:
    'the member whose device made it could not write then',
  unknown_key: 'it names a key that the log does not have',
  maker_not_current_now: 'the device that made it is not a current device now',
  maker_cannot_write_now: 'the member whose device made it cannot write now',
  old_key: 'it uses an old key',
  file_not_described: 'the file is not the one the server describes',
  snapshot_bad_signature: 'its signature does not match',
  wrong_seq: 'it holds the log up to {have}, not {want}',
  control_differs: "its control entries are not the log's",
  key_differs: 'its key for epoch {epoch} does not match the log',
  found_bad_before: 'this device found it bad before',
  over_limit: 'it is larger than the limit of the server',
  no_key_for_it: 'this member has no key for it',
  larger_than_said: 'it is larger than the server said',
  control_out_of_order: 'the server sent the control entries out of order',
  unsafe_db: 'the database cannot be made safe to read',
  not_a_copy: 'the file inside is not a saved copy',
  newer_app: 'a newer version of the app made it',
  wrong_tables: 'its tables are not the tables of a saved copy',
  damaged: 'the file inside is damaged',
  wrong_values: 'its table {table} has wrong values',
};

/**
 * Give the words of a fault of the engine.
 *
 * @param code - The code.
 * @param data - The values for the words.
 * @returns The words, or the code if it has no words.
 */
export const faultWords = (
  code: string,
  data: Record<string, unknown> = {}
): string => {
  if (!Object.hasOwn(FAULTS, code)) return code;
  const amount = data.amount;
  const currency = data.currency;
  const minor = data.minor;
  const filled: Record<string, unknown> = {
    ...data,
    into: val(data, 'into') || 'A head',
    money:
      typeof amount === 'number' && typeof currency === 'string'
        ? formatAmount(amount, currency, typeof minor === 'number' ? minor : 2)
        : '',
  };
  return FAULTS[code].replace(/\{([a-z_]+)\}/g, (all, k: string) =>
    val(filled, k)
  );
};

/**
 * Give the words for text that the engine kept: a fault as JSON, or text
 * from before codes.
 *
 * @param text - The kept text.
 * @returns The words.
 */
export function keptWords(text: string): string {
  const f = readFault(text);
  return 'text' in f ? f.text : faultWords(f.code, f.data);
}

// The per-username limit of sign-ins with a password (review B.1.4).
export const TOO_MANY_PASSWORDS =
  'Too many incorrect passwords for this username. Sign in with a passkey or a reset link, or try again after one hour.';

const DAY = new Intl.DateTimeFormat(LOCALE, {day: 'numeric', month: 'short'});
const DAY_YEAR = new Intl.DateTimeFormat(LOCALE, {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
});
/**
 * Write a time as a day: "7 Dec", or "7 Dec 2025" if it is not this year.
 *
 * @param ms - The time, in milliseconds.
 * @param now - The time to compare with, in milliseconds.
 * @returns The day.
 */
export function day(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  return (
    d.getFullYear() !== new Date(now).getFullYear() ? DAY_YEAR : DAY
  ).format(d);
}

// --- accounts and codes ----------------------------------------------------------------------------------------

const USERNAME = /^[a-z0-9][a-z0-9_.-]{2,39}$/;

/**
 * Check a username with the rules of the server (accounts/views.py).
 *
 * @param name - The username.
 * @returns The problem with the username, or "" if there is no problem.
 */
export const usernameProblem = (name: string): string =>
  USERNAME.test(name)
    ? ''
    : "A username has 3 to 40 characters: letters, digits, '.', '_' or '-'. The first character is a letter or a digit";

/**
 * Divide a recovery code into its groups.
 *
 * @param code - The recovery code, with `-` between the groups.
 * @returns The groups.
 */
export const codeGroups = (code: string): string[] => code.split('-');

/**
 * Write a code that a user typed in its plain form.
 *
 * Crockford base32 lets a user type small or capital letters, spaces and
 * dashes. It reads I and L as 1, and O as 0.
 *
 * @param s - The code, as the user typed it.
 * @returns The code in capital letters, without spaces and dashes, with 1 for
 *   I and L, and 0 for O.
 */
export const plainCode = (s: string): string =>
  s
    .toUpperCase()
    .replace(/[\s-]/g, '')
    .replace(/[IL]/g, '1')
    .replace(/O/g, '0');

/**
 * Check that the user saved the recovery code, during the sign-up.
 *
 * The user must type each selected group as the screen shows it.
 *
 * @param code - The recovery code.
 * @param picks - The selected groups, as indexes that start at 0.
 * @param typed - The text that the user typed for each selected group.
 * @returns `true` if each typed group agrees with its group in the code.
 */
export const groupsMatch = (
  code: string,
  picks: number[],
  typed: string[]
): boolean =>
  picks.every((g, i) => plainCode(typed[i] ?? '') === codeGroups(code)[g]);

/**
 * Select two different groups of the eight groups, in their sequence.
 *
 * @param random - The function that gives a random number from 0 to 1.
 * @returns The indexes of the two groups, from low to high. They start at 0.
 */
export function pickGroups(random = Math.random): number[] {
  const first = Math.floor(random() * 8);
  const second = (first + 1 + Math.floor(random() * 7)) % 8;
  return [first, second].toSorted((a, b) => a - b);
}

// --- workspaces ------------------------------------------------------------------------------------------------

/** A workspace: only the fields for its name. */
export type WorkspaceName = {name?: string | null; kind?: string};

/**
 * Give the name of a workspace.
 *
 * @param w - The workspace, or undefined.
 * @returns The name of the workspace. If it has no name, "Personal" for a
 *   personal workspace, or "A household" for others.
 */
export const wsName = (w: WorkspaceName | undefined): string =>
  w?.name ?? (w?.kind === 'personal' ? 'Personal' : 'A household');
/**
 * Give the first letter of a name, as a capital letter.
 *
 * @param name - The name.
 * @returns The letter, or "?" if the name is empty.
 */
export const initial = (name: string): string =>
  name.trim().charAt(0).toUpperCase() || '?';

// --- roles -----------------------------------------------------------------------------------------------------

export const PRESETS: Record<string, string> = {
  earner: 'Everything, including members, roles and income',
  spender:
    'Adds, edits and deletes spends, refunds, transfers and EMIs, and imports them. Records and settles debts between members',
  viewer: 'Sees everything, changes nothing',
};
export const KINDS: Array<[entity: string, label: string]> = [
  ['spend', 'Spends'],
  ['refund', 'Refunds'],
  ['transfer', 'Transfers'],
  ['emi', 'EMIs'],
  ['debt', 'Debts'],
  ['settle', 'Settlings'],
];
export const ACTIONS: Array<[action: string, label: string]> = [
  ['create', 'Add'],
  ['update', 'Edit'],
  ['delete', 'Delete'],
];

/**
 * Find if a role is one of the preset roles.
 *
 * @param role - The ID of the role.
 * @returns `true` if it is a preset role.
 */
export const isPreset = (role: string): boolean => Object.hasOwn(PRESETS, role);
/** A role: only the fields for its label. */
export type RoleName = {preset?: boolean; name: string};
/** A role: only the fields that tell what it can do. */
export type RoleScopes = {
  id?: string;
  preset?: boolean;
  scopes?: readonly string[];
};

/**
 * Give the label of a role.
 *
 * @param r - The role.
 * @returns The name, with a capital first letter for a preset role.
 */
export const roleLabel = (r: RoleName): string =>
  r.preset ? r.name.charAt(0).toUpperCase() + r.name.slice(1) : r.name;

/**
 * Tell in words what a role can do.
 *
 * For a preset role, give its line. For a custom role, give its scopes.
 *
 * @param r - The role.
 * @returns The words.
 */
export function describeRole(r: RoleScopes): string {
  if (r.preset) return PRESETS[r.id ?? ''];
  const scopes = r.scopes ?? [];
  const parts = KINDS.map(([entity, label]) => {
    const can = ACTIONS.filter(([action]) =>
      scopes.includes(`${entity}:${action}`)
    ).map(([, l]) => l.toLowerCase());
    return can.length
      ? `${can.join(', ')} ${label === 'EMIs' ? label : label.toLowerCase()}`
      : '';
  }).filter(Boolean);
  if (scopes.includes('console:create')) parts.push('the SQL console');
  return parts.length
    ? `Your own role: ${parts.join('; ')}`
    : 'Your own role: sees everything, changes nothing';
}

// --- devices ---------------------------------------------------------------------------------------------------

/**
 * Select the icon for a device from its name.
 *
 * @param name - The name of the device.
 * @returns "phone", "tablet" or "laptop".
 */
export const deviceIcon = (name: string): string =>
  /phone/i.test(name)
    ? 'phone'
    : /tablet|ipad/i.test(name)
      ? 'tablet'
      : 'laptop';

/**
 * Tell how long ago a time was, for example "5 minutes ago".
 *
 * @param iso - The time, as ISO 8601 text.
 * @param now - The time to compare with, in milliseconds.
 * @returns The words: "just now", a number of minutes, or "at" and the time of
 *   day if the time was 60 minutes ago or more.
 */
export function since(iso: string, now = Date.now()): string {
  const minutes = Math.floor((now - Date.parse(iso)) / 60000);
  if (minutes < 1) return 'just now';
  if (minutes === 1) return '1 minute ago';
  if (minutes < 60) return `${minutes} minutes ago`;
  return `at ${new Date(iso).toLocaleTimeString(LOCALE, {hour: '2-digit', minute: '2-digit'})}`;
}

/**
 * Write the "Last used" line for a time.
 *
 * @param iso - The time of the last use, as ISO 8601 text.
 * @param now - The time to compare with, in milliseconds.
 * @returns The line: "Last used today", the day if it was less than 30 days
 *   ago, "a month ago" if it was 30 to 59 days ago, or a number of months ago.
 */
export function lastUsed(iso: string, now = Date.now()): string {
  const days = Math.floor((now - Date.parse(iso)) / 86400000);
  if (days < 1) return 'Last used today';
  if (days < 30) return `Last used ${day(Date.parse(iso), now)}`;
  if (days < 60) return 'Last used a month ago';
  return `Last used ${Math.floor(days / 30)} months ago`;
}

// --- problems with changes -----------------------------------------------

// The server kept a change, but it must refuse such a change (rules 1-3).
// These words tell what each check means, in plain words.
const PROBLEMS: Record<string, string> = {
  malformed: 'is not in a format that Tallybound reads',
  unknown_version: 'uses a format that this app does not know',
  wrong_workspace: 'belongs to another workspace',
  device_not_current: 'came from a device that was signed out at that time',
  bad_signature: 'was changed after it was signed',
  not_allowed: 'came from a person whose role does not let them make it',
  seen_seq_ahead: 'says that it saw changes that came after it',
  stale_epoch: 'was locked with an old key',
  device_seq_gap:
    'comes after a change from the same device, and that change is missing',
  replayed: 'is a copy of a change that Tallybound applied before',
};

/**
 * Tell why a change that the server kept is incorrect.
 *
 * @param seq - The seq of the change.
 * @param verdict - The check that found the problem.
 * @returns The sentence.
 */
export const problemLine = (seq: number, verdict: string): string =>
  `Change ${seq} ${PROBLEMS[verdict] ?? `was refused (${verdict})`}.`;

// A change of yours that did not count: what it was, and why.
const ENTITIES: Record<string, string> = {
  workspace: 'the name',
  leftover: "a month's leftover",
  profile: 'your name',
  account: 'an account',
  spend: 'a spend',
  refund: 'a refund',
  transfer: 'a transfer',
  income: 'income',
  correction: 'a correction',
  reconcile: 'a reconcile',
  moved: 'a copy from a household',
  group: 'a group',
  head: 'a budget head',
  move: 'a move',
  emi: 'an EMI',
  held: 'where long-term money is held',
  import: 'an import',
  columns: "how a bank's file is read",
  share: "a month's share of a household",
  rule: 'a recurring entry',
  due: 'an entry waiting for a yes',
  draft: 'a draft budget',
  draft_head: "a draft's budget head",
  model: 'a budget model',
  scenario: 'a what-if',
  statement: "a card's statement",
  debt: 'a debt',
  settle: 'a payment for a debt',
  view: 'a saved view',
  snippet: 'a SQL snippet',
  export: 'an export',
}; // all the content types (review C.3.5)
const WHY: Record<string, string> = {
  not_allowed: 'Your role no longer allows this',
  no_such_entity: 'It was deleted on another device first',
  not_deletable: 'You cannot delete that',
  not_zero: 'Its balance was not zero by then',
  account_closed: 'Its account was closed by then',
  no_account: 'Its account was gone by then',
  has_entries: 'That account had entries by then',
  same_account: 'Both sides were the same account',
  not_member: 'It named a person who was not a member',
  before_start: 'It was dated before its account starts',
  member_account:
    "A member's account can only take transfers with the household's own accounts",
  bad_tick: 'It ticked an entry that was not on that account',
  no_head: 'Its budget head was gone by then',
  head_used: 'That budget head was in use by then',
  has_heads: 'That group had budget heads by then',
  no_group: 'Its group was gone by then',
  same_head: 'Both sides were the same budget head',
  bad_shares:
    'Its shares were not correct for the members of the household by then',
  already_set: 'Another device set it first',
  not_restorable: 'You cannot restore that',
  not_deleted: 'It was not deleted: another device restored it first',
  already_answered: 'Another person answered that first',
  stale_epoch: "The household's keys changed before it synced",
  unreadable: 'Tallybound could not read it',
  // Versions 15 to 27, and the `malformed` changes (review C.3.5).
  bad_field: 'A part of it was not correct',
  missing_field: 'A necessary part of it was missing',
  fixed_field: 'It changed a part that must not change',
  wrong_entity_id: 'Tallybound could not read it',
  unknown_entity_type: 'Only a newer version of the app can read it',
  not_due: 'It was not due on that day',
  skipped: 'That day was skipped by then',
  no_rule: 'Its recurring entry was gone by then',
  not_as_rule: 'It was different from its recurring entry',
  settles_debt: 'That transfer settles a debt',
  same_member: 'Both sides were the same member',
  nothing_to_change: 'There was nothing to change',
  no_transfer: 'Its transfer was gone by then',
  no_ratio: 'The household had no ratio to share it by',
  no_month_day: "The month's day was not set by then",
  no_import: 'Its import was gone or undone by then',
  holds_money: 'That account held long-term money by then',
};

// A change to the record of the workspace gets the name of the setting that
// it changed.
const SETTINGS: Array<[field: string, name: (workspace: string) => string]> = [
  ['expected', () => 'your expected income'],
  ['ratio', w => `${w}'s ratio`],
  ['month_day', () => "the month's day"],
  ['currency', () => 'the main currency'],
  ['name', () => 'the name'],
  ['stickers', () => 'the stickers setting'],
  ['days', () => "the month's day"],
  ['early', () => "a month's early start"],
  ['remind_at', () => "your reminders' time"],
  ['remind_off', () => 'which reminders you get'],
  ['my_exports', () => 'your exports'],
  ['export_remind', () => 'the export reminder'],
  ['my_auto_export', () => 'your automated exports'],
  ['auto_export', () => 'automated exports'],
];

/** A change of yours that did not count: only the fields for its title. */
export type ChangeWords = {
  entity_type?: string | null;
  action?: string | null;
  fields?: readonly string[] | null;
};

/**
 * Give the title of a change of yours that did not count.
 *
 * @param a - The change.
 * @param workspace - The name of the workspace.
 * @returns The title, for example "An edit to a spend in Home".
 */
export function changeTitle(a: ChangeWords, workspace: string): string {
  const setting =
    a.entity_type === 'workspace'
      ? SETTINGS.find(([k]) => (a.fields ?? []).includes(k))
      : undefined;
  if (setting) return `An edit to ${setting[1](workspace)} in ${workspace}`;
  const thing =
    ENTITIES[a.entity_type ?? ''] ?? `a ${a.entity_type ?? 'change'}`;
  const how =
    a.action === 'update'
      ? `An edit to ${thing}`
      : a.action === 'delete'
        ? `Deleting ${thing}`
        : a.action === 'restore'
          ? `Restoring ${thing}`
          : thing.charAt(0).toUpperCase() + thing.slice(1);
  return `${how} in ${workspace}`;
}

/**
 * Tell why a change did not count.
 *
 * @param code - The error code.
 * @returns The cause, or "The rules did not allow it any more" if the code is
 *   not known.
 */
export const changeWhy = (code: string): string =>
  WHY[code] ?? 'The rules did not allow it any more';
// The items that have their own words, for the coverage test.
export const worded = {
  /**
   * Find if a content type has its own words.
   *
   * @param t - The content type.
   * @returns `true` if it has its own words.
   */
  type: (t: string): boolean => Object.hasOwn(ENTITIES, t),
  /**
   * Find if an error code has its own words.
   *
   * @param c - The error code.
   * @returns `true` if it has its own words.
   */
  code: (c: string): boolean => Object.hasOwn(WHY, c),
  /**
   * Find if a field of the workspace has its own words, as a setting.
   *
   * @param k - The field.
   * @returns `true` if it has its own words.
   */
  setting: (k: string): boolean => SETTINGS.some(([f]) => f === k),
};

// --- snapshots (step 7) -------------------------------------------------------------------------------------------

/**
 * Write a number of bytes as MB, with one digit after the point.
 *
 * @param n - The number of bytes.
 * @returns The number of MB, as text.
 */
const mb = (n: number) => (n / 1_000_000).toFixed(1);
/**
 * Give the line for the time when a new device, or the device of a viewer,
 * starts from a snapshot (7a).
 *
 * @param name - The name of the workspace.
 * @param d - The number of bytes that the device has, and the number of
 *   bytes in the snapshot.
 * @returns The line.
 */
export const downloadLine = (
  name: string,
  d: {got: number; size: number}
): string =>
  `Downloading a saved copy of ${name}: ${mb(d.got)} of ${mb(d.size)} MB`;
/**
 * Give the line for the time when a check replays the log (6a).
 *
 * @param name - The name of the workspace.
 * @param c - The number of changes that the check replayed, and the total.
 * @returns The line.
 */
export const checkWords = (
  name: string,
  c: {done: number; total: number}
): string =>
  `Checking ${name}: ${c.done.toLocaleString(LOCALE)} of ${c.total.toLocaleString(LOCALE)} changes replayed`;
/** A difference that a check found between a saved copy and the log. */
export type DifferedNotice = {
  seq?: number;
  madeAt?: number | null;
  maker?: string | null;
  mine?: boolean;
  replaced?: boolean;
};

/**
 * Give the line for a difference that a check found (13a, and 4a in round 2).
 *
 * The line shows at the top of each screen until the user closes it.
 *
 * @param name - The name of the workspace.
 * @param n - The difference.
 * @param device - The word for this device, for example "phone".
 * @returns The line.
 */
export function differedLine(
  name: string,
  n: DifferedNotice,
  device: string
): string {
  const made =
    (n.madeAt ? ` of ${day(n.madeAt)}` : '') +
    (n.maker ? `, made by ${n.maker},` : '');
  if (!n.seq)
    return `${name}'s copy on this ${device} was different from the log. It now uses a copy rebuilt from the log.`;
  const did =
    n.mine && n.replaced
      ? 'now uses a copy rebuilt from the log, and uploaded it in its place'
      : n.replaced
        ? 'uploaded a new one, rebuilt from the log'
        : 'now uses a copy rebuilt from the log';
  return `${name}'s saved copy${made} was different from the log. This ${device} ${did}.`;
}
/** A problem with a saved copy, in the list on the Status screen. */
export type SnapshotProblem = {
  kind: string;
  seq?: number | null;
  at?: number;
  why?: string | null;
  size?: number | null;
  maker?: string | null;
};

/**
 * Give the words for the result of the last check of a workspace, in Backups.
 *
 * @param result - "matched", "differed" or "log_differed".
 * @returns The words.
 */
export function checkResultWords(result: string): string {
  if (result === 'matched') return 'it was the same as the log';
  if (result === 'log_differed')
    return "the server's log was different from the one that this device checked. This device kept its copy";
  return 'it was different from the log';
}

/**
 * Give the line for a problem with a snapshot, in the details on Status.
 *
 * The problem can be one of these:
 * - The check of a snapshot found a problem (Q4).
 * - A snapshot did not agree with the log (13).
 * - The snapshot of this device is too large (Q3).
 *
 * @param n - The problem.
 * @returns The line.
 */
export function snapshotLine(n: SnapshotProblem): string {
  if (n.kind === 'log')
    return `The server's log was different from the log that this device checked, from change ${(n.seq ?? 0).toLocaleString(LOCALE)}, on ${day(n.at ?? 0)}. This device kept its copy, and told the other earners. No member is the cause.`;
  if (n.kind === 'bad' && !n.maker)
    return `The server's saved copy up to change ${(n.seq ?? 0).toLocaleString(LOCALE)} did not pass the check: ${keptWords(n.why ?? '')}. This device replayed the log instead.`;
  if (n.kind === 'differed')
    return n.seq
      ? `The saved copy up to change ${n.seq.toLocaleString(LOCALE)}${n.maker ? `, made by ${n.maker},` : ''} was different from the log when this device checked it on ${day(n.at ?? 0)}.`
      : `This device's copy was different from the log when the device checked it on ${day(n.at ?? 0)}. The device then rebuilt its copy from the log.`;
  if (n.kind === 'too_big')
    return `This device's saved copy, ${mb(n.size ?? 0)} MB, is more than the server's limit of 200 MB, so the device did not upload it. It tries again in 7 days. Until then, new devices replay the log.`;
  return `The saved copy up to change ${(n.seq ?? 0).toLocaleString(LOCALE)}${n.maker ? `, made by ${n.maker},` : ''} did not pass the check: ${keptWords(n.why ?? '')}. This device replayed the log instead.`;
}

// --- notifications -------------------------------------------------------------------------------------------------

/**
 * Write a time as "Today", "Yesterday", or the day.
 *
 * @param ms - The time, in milliseconds.
 * @param now - The time to compare with, in milliseconds.
 * @returns The label.
 */
export function dayLabel(ms: number, now = Date.now()): string {
  const midnight = new Date(now).setHours(0, 0, 0, 0);
  if (ms >= midnight) return 'Today';
  if (ms >= new Date(midnight).setDate(new Date(midnight).getDate() - 1))
    return 'Yesterday';
  return day(ms, now);
}

/**
 * Give the label of a role from its name.
 *
 * @param name - The name of the role.
 * @returns The label.
 */
const roleWord = (name: string): string =>
  roleLabel({preset: isPreset(name), name});

// One notification: its text, a second line, the path that it opens on a tap,
// and the label for that path.
export type NoteRow = {
  what: string;
  meta: string;
  path: string;
  label: string;
  personal?: boolean;
}; // personal: it opens in your own books

/** A notification: only the fields for its row. */
export type NoteIn = Partial<Notification>;

/**
 * Give the row for a notification.
 *
 * @param n - The notification.
 * @param household - The name of the household.
 * @returns The row.
 */
export function noteRow(n: NoteIn, household: string): NoteRow {
  switch (n.kind) {
    case 'joined':
      return {
        what: `${n.who ?? 'Someone new'} joined ${household}${n.roleName ? ` as ${roleWord(n.roleName)}` : ''}`,
        meta: 'Check their role and fingerprint',
        path: `/members/${n.member}`,
        label: 'Members',
      };
    case 'let-in':
      return {
        what: `You are now a member of ${household}`,
        meta: '',
        path: '/',
        label: 'Open',
      };
    case 'cancelled':
      return {
        what: 'The household canceled the invite that you used',
        meta: 'Ask the person who sent it for a new one',
        path: `/waiting/${n.workspaceId}`,
        label: 'Details',
      };
    case 'device-waiting':
      return {
        what: `A new device waits for your approval: ${n.name ?? 'unnamed'}`,
        meta: 'Approve it with the code it shows',
        path: '/settings/devices',
        label: 'Devices',
      };
    case 'device-revoked':
      return {
        what: `${n.name ?? 'One of your devices'} was ${n.lost ? 'reported lost' : 'signed out'}`,
        meta: 'It cannot sync any more',
        path: '/settings/devices',
        label: 'Devices',
      };
    case 'role':
      return {
        what: `Your role in ${household} is now ${roleWord(n.roleName ?? n.role ?? '')}`,
        meta: n.byName ? `Changed by ${n.byName}` : '',
        path: '/members',
        label: 'Members',
      };
    case 'gone':
      return {
        what: `You are no longer a member of ${household}`,
        meta: 'You left on another device, an earner removed you, or the server lost it. This device keeps your copy',
        path: '/workspace',
        label: 'Details',
      };
    case 'didnt-count':
      return {
        what: 'A change that you made did not count',
        meta: `In ${household}. ${changeWhy(n.code ?? '')}`,
        path: '/changes',
        label: 'Review',
      };
    case 'entry-changed':
    case 'entry-deleted':
    case 'entry-restored':
      return {
        what: `${n.byName ?? 'Someone'} ${n.kind === 'entry-deleted' ? 'deleted' : n.kind === 'entry-restored' ? 'restored' : 'changed'} your ${n.entityType === 'emi' ? 'EMI' : n.entityType !== undefined && ['income', 'spend', 'refund'].includes(n.entityType) ? n.entityType : 'transfer'}`,
        meta: n.entry
          ? `In ${household}: ${entrySummary(n.entry)}.`
          : `In ${household}.`,
        path: n.seq ? `/#log-${n.seq}` : '/',
        label: 'Log',
      };
    case 'paid-from': {
      // A spend, refund or transfer with your account (10, 22, 23).
      // It opens your copy.
      const y = n.yours;
      const by = n.byName ?? 'Someone';
      if (!y)
        return {
          what: `${by} recorded something with one of your accounts`,
          meta: `In ${household}.`,
          path: '/books',
          label: 'Books',
        };
      const what = paidFromText({
        by,
        type: n.entityType ?? '',
        action: n.action ?? '',
        yours: `your ${y.name}`,
        amount: formatAmount(y.amount, y.currency, y.minor),
        head: y.head ?? undefined,
        side: y.side === 'from' || y.side === 'to' ? y.side : undefined,
        other: y.other ?? undefined,
      });
      const date = n.entry?.date;
      return {
        what,
        meta: `${date ? `${isoDay(date)}. ` : ''}In ${household}`,
        path: `/books/${y.id}`,
        label: 'Books',
        personal: true,
      };
    }
    // Your own reminder, in words from your copy as it is now
    // (step 4, part 4, and 3a).
    case 'reminder':
      return {
        what: n.text ?? 'A reminder',
        meta: `In ${household}.`,
        path: n.path ?? '/',
        label: 'Open',
      };
    // A draft that a different earner made live (step 5, and 2a in round 2).
    case 'model':
      return {
        what: n.text ?? `${n.byName ?? 'Someone'} changed the budget`,
        meta: `In ${household}.`,
        path: '/budget',
        label: 'Budget',
      };
    // A debt or a "settling" that names you (step 4, part 2, and 9a).
    case 'debt':
      return {
        what: n.text ?? `${n.byName ?? 'Someone'} recorded a debt with you`,
        meta: `In ${household}.`,
        path: '/books',
        label: 'Books',
      };
    // A snapshot that the device of a different member found incorrect
    // (step 7, Q4 b).
    case 'snapshot-bad':
      return {
        what: snapshotWhat(household, !!n.differed),
        meta: snapshotMeta(
          n.maker ?? null,
          n.madeAt ? shortDay(n.madeAt) : null
        ),
        path: '/settings/backups',
        label: 'Backups',
      };
    // The device of a different member found that the server changed the log
    // (review A.2, 10a).
    case 'server-log':
      return {
        what: `${household}: the server's log is different from the one that ${n.byName ? `“${n.byName}”` : 'a member'}'s device checked`,
        meta: `On ${day(n.at ?? 0)}. Open Tallybound to see it`,
        path: '/settings/backups',
        label: 'Backups',
      };
    case 'server-problem':
      return {
        what: `The server stored ${n.count === 1 ? 'a change' : `${n.count} changes`} to ${household} that ${n.count === 1 ? 'is' : 'are'} not correct`,
        meta: '',
        path: '/workspace',
        label: 'Details',
      };
    default:
      // A kind of notification from a newer version.
      return {what: 'Something changed', meta: '', path: '/', label: ''};
  }
}

// --- accounts (build.md, Step 2) -------------------------------------------------------------------------------------

// The types of account, as "Add an account" shows them: key, label and icon.
export const ACCOUNT_TYPES: Array<[key: string, label: string, icon: string]> =
  [
    ['savings', 'Savings', 'bank'],
    ['current', 'Current', 'bank'],
    ['card', 'Credit card', 'card'],
    ['cash', 'Cash', 'cash'],
    ['wallet', 'Wallet', 'wallet'],
    ['deposit', 'Deposit', 'bank'],
    ['pf', 'Provident fund', 'bank'],
    ['mf', 'Mutual fund', 'bank'],
    ['loan_taken', 'Loan taken', 'loan'],
    ['loan_given', 'Loan given', 'loan'],
    ['own', 'Your own type', 'bank'],
  ];
/**
 * An account: only the fields for the words of its type. `own_type` is the
 * name that the account gives to its type.
 */
export type AccountType = {type: string; own_type?: unknown};

/**
 * Give the label of the type of an account.
 *
 * @param a - The account.
 * @returns The label. For the type `own`, this is `own_type`, or "Other" if
 *   it is not set. For a type that is not known, this is the type.
 * @throws `Malformed` if `own_type` is not text.
 */
export const typeLabel = (a: AccountType): string =>
  a.type === 'own'
    ? (readers.optStr(a.own_type, 'own_type') ?? 'Other')
    : (ACCOUNT_TYPES.find(t => t[0] === a.type)?.[1] ?? a.type);
/**
 * Give the icon of the type of an account.
 *
 * @param a - The account.
 * @returns The name of the icon, or "bank" if the type is not known.
 */
export const typeIcon = (a: AccountType): string =>
  ACCOUNT_TYPES.find(t => t[0] === a.type)?.[2] ?? 'bank';
export {owes} from '../content.ts';
/**
 * Give the title of a copy of a transfer of a household.
 *
 * The title tells the direction in which the transfer moved the money of
 * this account.
 *
 * @param amount - The amount. A negative amount moved out of this account.
 * @param where - The name of the other side.
 * @returns "Moved to" or "Moved from", and the name.
 */
export const movedTitle = (amount: number, where: string): string =>
  `${amount < 0 ? 'Moved to' : 'Moved from'} ${where}`;
/**
 * A copy of an entry of a household in your books: only the fields for its
 * words.
 */
export type CopyWords = {
  kind?: unknown;
  spent_on?: unknown;
  where?: unknown;
  moved?: unknown;
  head?: unknown;
};

/**
 * Give the title of a copy (version 9).
 *
 * Examples: "Moved to Home" for a transfer, "Cabs, paid for Home" for a spend.
 *
 * @param e - The copy.
 * @returns The title.
 * @throws `Malformed` if a field of the copy has an incorrect type.
 */
export const copyTitle = (e: CopyWords): string =>
  e.kind === 'spend'
    ? `${readers.str(e.spent_on, 'spent_on')}, paid for ${readers.str(e.where, 'where')}`
    : e.kind === 'refund'
      ? `${readers.str(e.spent_on, 'spent_on')}, refunded in ${readers.str(e.where, 'where')}`
      : movedTitle(
          readers.num(e.moved, 'moved'),
          readers.str(e.where, 'where')
        );
/**
 * Tell where a copy comes from, or goes into, in your books.
 *
 * This is only for a copy that names your budget head for the household,
 * for example Home.
 *
 * @param e - The copy.
 * @returns The sentence, or "" if the copy names no budget head.
 * @throws `Malformed` if a field of the copy has an incorrect type.
 */
export const copyHead = (e: CopyWords): string =>
  e.head
    ? `${readers.num(e.moved, 'moved') < 0 ? 'Out of' : 'Back into'} your budget head for ${readers.str(e.where, 'where')}. `
    : '';
export {owedSign} from '../loan.ts';

/**
 * Write a day without a time, for example "2026-12-01", as "1 Dec".
 *
 * @param iso - The day, as `YYYY-MM-DD`.
 * @param now - The time to compare with, in milliseconds.
 * @returns The day in words.
 */
export const isoDay = (iso: string, now = Date.now()): string =>
  day(
    new Date(
      +iso.slice(0, 4),
      +iso.slice(5, 7) - 1,
      +iso.slice(8, 10)
    ).getTime(),
    now
  );
export {localDay};

/**
 * Give the part of the words for a day after its number: " Dec" in "1 Dec".
 *
 * @param s - The day, in words.
 * @returns The text after the number of the day.
 */
const tail = (s: string): string => s.slice(s.indexOf(' '));

const LIST = new Intl.ListFormat(LOCALE, {type: 'conjunction'});
/**
 * Write the days when an item came in.
 *
 * Examples: "1 and 15 Dec", or "28 Dec and 3 Jan" across two calendar months.
 *
 * @param days - The days, as `YYYY-MM-DD`.
 * @param now - The time to compare with, in milliseconds.
 * @returns The words.
 */
export function daysWord(days: string[], now = Date.now()): string {
  const said = days.map(d => isoDay(d, now));
  return said.every(s => tail(s) === tail(said[0]))
    ? LIST.format(said.map(s => s.slice(0, s.indexOf(' ')))) + tail(said[0])
    : LIST.format(said);
}

/**
 * Give the label for a second amount, for an item in a currency that is not
 * the main currency of the workspace.
 *
 * Example: "In Indian rupees".
 *
 * @param main - The main currency, as a code.
 * @returns The label.
 */
export const inMain = (main: string): string =>
  `In ${currencyName(main, true)}`;

// --- entries (build.md, Step 2) -------------------------------------------------------------------------------------

export const INCOME_KINDS: Array<[key: string, label: string]> = [
  ['salary', 'Salary'],
  ['interest', 'Interest'],
  ['gain', 'Investment gain'],
  ['other', 'Other'],
];
/**
 * Give the label for a kind of income.
 *
 * @param key - The key of the kind.
 * @returns The label, or "Income" if the key is not known.
 */
export const incomeKind = (key: string): string =>
  INCOME_KINDS.find(k => k[0] === key)?.[1] ?? 'Income';

/** An entry: only the fields for its summary on one line. */
export type EntrySummaryIn = {
  type?: string;
  kind?: unknown;
  date?: unknown;
  accountName?: string | null;
  fromName?: string | null;
  toName?: string | null;
};

/**
 * Give the summary of an entry on one line.
 *
 * Examples: "Joint savings to Travel card, dated 12 Dec", or
 * "Interest into Joint savings, dated 11 Dec".
 *
 * @param e - The entry.
 * @returns The summary.
 * @throws `Malformed` if `kind` or `date` is not text.
 */
export function entrySummary(e: EntrySummaryIn): string {
  const what =
    e.type === 'income'
      ? `${incomeKind(readers.optStr(e.kind, 'kind') ?? '')} into ${e.accountName ?? 'an account'}`
      : `${e.fromName ?? 'An account'} to ${e.toName ?? 'an account'}`;
  const date = readers.optStr(e.date, 'date');
  return date ? `${what}, dated ${isoDay(date)}` : what;
}

// --- reconcile (build.md, Step 2) -------------------------------------------

/** An account: only the fields for a reconcile. */
export type ReconcileState = {
  type?: string;
  changedSince?: boolean;
  balancedOn?: string | null;
};

/**
 * Find the reconcile state of an account, for the line of the account.
 *
 * The line shows "Balanced 7 Dec", or "Changed since it balanced" in the
 * accent color. If the account never balanced, the line tells this.
 *
 * @param a - The account.
 * @returns `changed`, `balanced` or `never`.
 */
export const reconcileStatus = (
  a: ReconcileState
): 'changed' | 'balanced' | 'never' =>
  a.changedSince ? 'changed' : a.balancedOn ? 'balanced' : 'never';

/**
 * Find the data for the reconcile line on Books (build.md, Books).
 *
 * Only the accounts with a statement count. These are all the accounts that
 * are not cash. The data has these parts:
 * - The accounts that did not balance, or that changed after they balanced.
 * - The last day when one of the accounts with a statement balanced. The
 *   stamp shows this day when no account is left. It is "" if no account
 *   ever balanced.
 *
 * @param open - The open accounts.
 * @returns The data, or null if no account has a statement.
 */
export function toReconcile<A extends ReconcileState>(
  open: A[]
): {left: A[]; last: string} | null {
  const statement = open.filter(a => a.type !== 'cash');
  if (!statement.length) return null;
  return {
    left: statement.filter(a => reconcileStatus(a) !== 'balanced'),
    last: statement
      .map(a => a.balancedOn ?? '')
      .toSorted()
      .at(-1)!,
  };
}

// --- budget heads ------------------------------------------------------------------------------------------------

/**
 * Write the name of a month and its year, for example "December 2027".
 *
 * @param iso - The month as `YYYY-MM`, or a day in it.
 * @returns The name.
 */
export const monthOf = (iso: string): string =>
  new Date(+iso.slice(0, 4), +iso.slice(5, 7) - 1, 1).toLocaleDateString(
    LOCALE,
    {month: 'long', year: 'numeric'}
  );

/**
 * A budget head: only the fields for its words. The code reads the fields of
 * the head (`amount` and the others) where it uses them.
 */
export type HeadWords = {
  kind: string;
  currency: string;
  minor: number;
  amount?: unknown;
  every?: unknown;
  target?: unknown;
  by?: unknown;
  refill?: unknown;
  balance?: number;
  months?: ReadonlyArray<{start: string; left: number; put: number}>;
  month?: Partial<Month> | null;
};

/**
 * Calculate the amount that a budget head gets for the month of a day.
 *
 * The amount is as months.ts gives it (review C.1.4). For a target, the amount
 * comes from the money that was put in before this month. With `refill`, it
 * comes from the money that was left. Thus, the "a month" value in the head
 * form is the amount that the month gets.
 *
 * @param h - The budget head. `h.months` holds the months of the head until
 *   now, if it has months.
 * @param today - The day. The default is the day of the call.
 * @param monthDay - The month's day: the day when each month starts.
 * @returns The amount for the month, in minor units.
 * @throws `Malformed` if a field of the budget head has an incorrect type.
 */
export function perMonth(
  h: HeadWords,
  today = localDay(),
  monthDay: Day = 1
): number {
  if (h.kind !== 'target')
    return (
      fixedMonth(
        h.kind,
        readers.optNum(h.amount, 'amount') ?? 0,
        readers.optNum(h.every, 'every')
      ) ?? 0
    );
  const start = monthStart(today, monthDay);
  const before = (h.months ?? []).filter(m => m.start < start).at(-1);
  return targetMonth(
    readers.num(h.target, 'target'),
    readers.str(h.by, 'by').slice(0, 7),
    before ? (h.refill ? before.left : before.put) : 0,
    start,
    monthDay
  );
}

/**
 * Write a month, as `YYYY-MM`, as its name: "December".
 *
 * If the month is 12 months or more away, add its year: "December 2025".
 *
 * @param ym - The month.
 * @param today - The day to compare with.
 * @returns The name.
 */
export function monthWord(ym: string, today = localDay()): string {
  const away = Math.abs(monthIndex(ym) - monthIndex(today));
  return away >= 12
    ? monthOf(ym)
    : new Date(+ym.slice(0, 4), +ym.slice(5, 7) - 1, 1).toLocaleDateString(
        LOCALE,
        {month: 'long'}
      );
}

const LONG = LONG_KINDS;
/**
 * Find if a budget head is long-term.
 *
 * @param h - The budget head.
 * @returns `true` if its `kind` is one of the long-term kinds.
 */
export const isLongTerm = (h: {kind: string}): boolean => LONG.includes(h.kind);
/**
 * Find if a target counts the money put in, and some of that money was spent.
 *
 * If so, the head shows the money that it holds as "left", and below it, the
 * money that was put in.
 *
 * @param h - The budget head.
 * @returns `true` for this type of target.
 */
export const spentEarly = (h: HeadWords): boolean =>
  h.kind === 'target' && !h.refill && h.balance !== h.month?.put;

/**
 * Give the line for a target in this month, as its choices made it.
 *
 * Example: "Target by March 2029, ₹7,500.00 a month". Other lines end in
 * "reached" or "stopped", or are "Waiting for a choice".
 *
 * @param h - The budget head.
 * @param saved - `true` to add the money that was put in, if `spentEarly` is
 *   `true` for the head.
 * @returns The line.
 * @throws `Malformed` if a field of the budget head has an incorrect type.
 */
function targetLine(h: HeadWords, saved = true): string {
  const m: Partial<Month> = h.month ?? {};
  if (m.state === 'waiting') return 'Waiting for a choice';
  const by = `Target by ${monthOf(m.by ?? readers.str(h.by, 'by'))}`;
  if (m.state === 'stopped' || m.state === 'reached')
    return `${by}, ${m.state}`;
  const line = `${by}, ${formatAmount(m.given ?? 0, h.currency, h.minor)} a month`;
  return saved && spentEarly(h)
    ? `${line}. ${formatAmount(m.put ?? 0, h.currency, h.minor)} of ${formatAmount(m.target ?? readers.num(h.target, 'target'), h.currency, h.minor)} added`
    : line;
}

/**
 * Give the second line of a row on the Budget screen.
 *
 * If the balance of the head is less than zero, and the month of the head is
 * not stopped and not waiting, the line also tells which money pays it back:
 * "Monthly. January's money repays this first".
 *
 * @param h - The budget head.
 * @param next - The next month, as `YYYY-MM`.
 * @returns The line.
 * @throws `Malformed` if a field of the budget head has an incorrect type.
 */
export function headLine(h: HeadWords, next: string): string {
  const line =
    h.kind === 'monthly'
      ? 'Monthly'
      : h.kind === 'target'
        ? targetLine(h)
        : `${h.kind === 'yearly' ? 'Yearly' : `Every ${readers.optNum(h.every, 'every')} years`}, ${formatAmount(h.month?.given ?? perMonth(h), h.currency, h.minor)} a month`;
  return (h.balance ?? 0) < 0 &&
    h.month?.state !== 'stopped' &&
    h.month?.state !== 'waiting'
    ? `${line}. ${monthWord(next)}'s money repays this first`
    : line;
}

/**
 * Give the line below the name of a budget head on its page, after its group.
 *
 * Examples: "Monthly, ₹3,500.00", or the line of a target.
 *
 * @param h - The budget head.
 * @returns The line.
 */
export const headLede = (h: HeadWords): string =>
  h.kind === 'target' ? targetLine(h, false) : kindLine(h);

/**
 * Give the kind and the amount of a budget head in words.
 *
 * Example: "Monthly, ₹3,500.00".
 *
 * @param h - The budget head.
 * @returns The words.
 * @throws `Malformed` if a field of the budget head has an incorrect type.
 */
export function kindLine(h: HeadWords): string {
  if (h.kind === 'monthly')
    return `Monthly, ${formatAmount(readers.num(h.amount, 'amount'), h.currency, h.minor)}`;
  if (h.kind === 'yearly')
    return `Yearly, ${formatAmount(readers.num(h.amount, 'amount'), h.currency, h.minor)}`;
  if (h.kind === 'years')
    return `Every ${readers.num(h.every, 'every')} years, ${formatAmount(readers.num(h.amount, 'amount'), h.currency, h.minor)}`;
  return `Save ${formatAmount(readers.num(h.target, 'target'), h.currency, h.minor)} by ${monthOf(readers.str(h.by, 'by'))}`;
}

/**
 * An entry: only the fields for its title. A copy of an entry of a household
 * gets the title that `copyTitle` gives it.
 */
export type EntryTitleIn = CopyWords & {
  type: string;
  headName?: string | null;
  loanName?: string | null;
  toName?: string | null;
  fromName?: string | null;
};

/**
 * Give the name of an entry in a reconcile, or on the page of an account.
 *
 * @param e - The entry.
 * @returns The name.
 * @throws `Malformed` if a field of the entry has an incorrect type.
 */
export function entryTitle(e: EntryTitleIn): string {
  if (e.type === 'income')
    return incomeKind(readers.optStr(e.kind, 'kind') ?? '');
  if (e.type === 'moved') return copyTitle(e); // a copy of a household's entry
  if (e.type === 'correction') return 'Correction';
  if (e.type === 'spend' || e.type === 'refund')
    return e.headName ?? 'A budget head';
  if (e.type === 'emi') return `EMI, ${e.loanName ?? 'a loan'}`;
  return readers.num(e.moved, 'moved') < 0
    ? `To ${e.toName ?? 'an account'}`
    : `From ${e.fromName ?? 'an account'}`;
}

/**
 * Give the notice for an update that is earlier than a release that ran
 * (review A.9).
 *
 * @param newest - The newest release that ran on this device.
 * @param version - The release of the update.
 * @returns The notice.
 */
export const OLDER_UPDATE = (newest: string, version: string): string =>
  `This update is an earlier version (${newest} → ${version}). An earlier version can have problems that a later version corrected. Speak to the person who operates your server about this update.`;
export const KEEP_VERSION = 'Keep this version';
export const USE_UPDATE = 'Use this update';
/**
 * Give the warning in About while an earlier release runs.
 *
 * @param newest - The newest release that ran on this device.
 * @param device - The word for this device.
 * @returns The warning.
 */
export const OLDER_RUNS = (newest: string, device: string): string =>
  `This version is earlier than ${newest}, which this ${device} used before. An earlier version can have problems that a later version corrected. Speak to the person who operates your server about this version.`;
