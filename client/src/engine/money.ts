// Accounts, entries, recurring entries, reminders, imports, debts and history (review C.3.3).
import * as wire from '../wire.ts';
import {Fault} from '../faults.ts';
import {monthLong, shortDay} from '../dates.ts';
import * as rules from '../rules.ts';
import * as f from '../formats.ts';
import {ApiError} from '../api.ts';
import {Workspace, type Pending} from '../workspace.ts';
import {
  ENTRY_TYPES,
  HOME_KIND,
  RESTORABLE,
  LOAN_TYPES,
  MEMBER_ACCOUNT_TYPES,
  PLAN_NONE,
  RULES_VERSION,
  sideAmount,
  contentProblem,
  accountsNamed,
  effects,
  memberAccountClosed,
  owes,
} from '../content.ts';
import {clip, NAME_MAX} from '../limits.ts';
import {allSquare, netDebts} from '../debts.ts';
import {formatAmount, minorUnits, type Side} from '../money.ts';
import {shareMonths, type ShareHead, type ShareMonth} from '../home.ts';
import {
  QUEUE_DAYS,
  queueDay,
  ruleDay,
  STALE_QUEUE_MS,
  dates,
  datesOf,
  weekendsOf,
  onceFor,
  prevDay,
  releaseAt,
  ruleEntry,
  ruleLoan,
} from '../repeat.ts';
import {plan, readLoan, type Loan} from '../loan.ts';
import {
  dueFor,
  statementAfter,
  statementOn,
  statementsBetween,
  cardDays,
} from '../card.ts';
import {
  flowMonth,
  lastDayOk,
  headInMain,
  monthDays,
  daysBetween,
  type Day,
  localDay,
  monthStart,
  nextStart,
  type Month,
} from '../months.ts';
import {type Model} from '../models.ts';
import * as readers from '../check.ts';
import {accountFields} from '../records.ts';
import {
  DEBT_PEOPLE,
  DEBT_TYPES,
  HISTORY_AMOUNTS,
  HISTORY_SKIP,
  OFFLINE,
  REMIND_AT,
  Refused,
  SEND_MAX,
  addDays,
  byDateDesc,
  entryType,
  exportedSince,
  firstMember,
  headIn,
  idsIn,
  idsOut,
  localTime,
  memoByKey,
  merged,
  readDraft,
  readReminderData,
  shareKey,
  shareParts,
  uuid,
  zone,
  entryRow,
  entryOut,
  type AccountView,
  type Budget,
  type Bytes,
  type Changed,
  type DebtsView,
  type HeadStop,
  type HeadlessView,
  type HistoryView,
  type ImportSummary,
  type ImportView,
  type MemberAccount,
  type ReconcileDraft,
  type ReconcileView,
  type ReminderData,
  type RepeatingView,
  type RulePage,
  type RuleSummary,
  type SharingRow,
  type UndoView,
  type UpcomingReminder,
  type WaitingDue,
  type YourSide,
} from './shared.ts';
import {EngineSnapshots} from './snapshots.ts';
import type {Engine} from '../engine.ts';

// The time in which the rows of an import can come from a different device.
const ARRIVING_MS = 86_400_000;

/**
 * Accounts, entries, recurring entries, reminders, imports, debts and history.
 */
export abstract class EngineMoney extends EngineSnapshots {
  // The parts above this one give these (review C.3.3).
  protected abstract allMonths(
    ws: Workspace,
    today: string,
    ahead?: boolean,
    models?: Model[],
    until?: string
  ): Map<string, {fields: wire.Fields; months: Month[]; stop: HeadStop | null}>;
  protected abstract budget(hex: string, today?: string): Promise<Budget>;
  protected abstract countsIn(
    ws: Workspace,
    b: Budget,
    day: Day
  ): (hid: string, date: string) => {head: string; at: string};
  protected abstract draftAnswers(
    ws: Workspace
  ): Map<string, {draft: string; month: string; reason: string}>;
  protected abstract exportReminded(ws: Workspace, off: boolean): boolean;
  protected abstract modelHeads(
    ws: Workspace,
    models?: Model[]
  ): Array<{id: Bytes; fields: wire.Fields; conflict: boolean}>;
  protected abstract modelsIn(ws: Workspace): Model[];
  protected abstract planHead(
    hex: string,
    draft: string,
    head: string,
    headPlan: wire.Fields
  ): Promise<void>;
  protected abstract startDraft(
    hex: string,
    month: string,
    reason: string,
    today?: string
  ): Promise<string>;
  protected abstract withMain(
    ws: Workspace,
    type: string,
    fields: wire.Fields,
    was?: wire.Fields | null
  ): wire.Fields;
  protected abstract wsFields(ws: Workspace, models?: Model[]): wire.Fields;

  // --- accounts (build.md, Step 2) -----------------------------------------
  // All the functions here must have a connection. Only spends and refunds work
  // offline.

  /**
   * Make sure that the device is online.
   *
   * @throws ApiError ("offline") if the device is offline.
   */
  protected needOnline(): void {
    if (!this.online) throw new ApiError(0, 'offline');
  }

  /**
   * Set the main currency of a workspace.
   *
   * A personal workspace has no record of its own until this function makes
   * one (it has no name).
   *
   * @param hex - The hex of the workspace.
   * @param currency - The code of the currency.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async setMainCurrency(hex: string, currency: string): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    await this.write(
      hex,
      'workspace',
      ws.id,
      ws.existing('workspace', ws.id).exists ? 'update' : 'create',
      {currency}
    );
  }

  /**
   * Get the accounts of a workspace, the oldest first.
   *
   * `balance` is in the smallest unit of the currency, with the sign as for a
   * held account. `side` tells where Books adds the account to a total.
   *
   * The engine keeps the list until something changes or the day changes.
   * This is because the spend sheet and the palette ask for names
   * (review C.4.12).
   *
   * @param hex - The hex of the workspace.
   * @returns The accounts.
   */
  async accounts(hex: string): Promise<AccountView[]> {
    const ws = await this.open(hex);
    const key = `${localDay()}|${ws.version}|${ws.appliedSeq}`;
    const kept = this.accountsKept.get(hex);
    // A workspace that the engine opens again counts its versions from 0.
    if (kept?.key === key && kept.ws === ws) return kept.value;
    const value = this.workAccounts(ws);
    this.accountsKept.set(hex, {ws, key, value});
    return value;
  }

  /**
   * Calculate the accounts of a workspace (see `accounts`).
   *
   * @param ws - The workspace.
   * @returns The accounts.
   */
  private workAccounts(ws: Workspace) {
    const live = ws.liveEntries();
    const reconciles = ws.entities('reconcile');
    const moved = new Map<string, number>();
    for (const e of live)
      for (const [a, n] of effects(e.type, e.fields))
        moved.set(wire.hex(a), (moved.get(wire.hex(a)) ?? 0) + n);
    const emis = live.filter(e => e.type === 'emi').map(e => e.fields);
    return ws.entities('account').map(({id, fields: a}) => {
      const side: Side = owes(readers.str(a.type), a.owed === true)
        ? 'owed'
        : 'held';
      const closedAt =
        a.closed === true
          ? (ws.fieldChange('account', id, 'closed')?.at ?? null)
          : null;
      const k = wire.hex(id);
      const r = this.reconciled(
        ws,
        id,
        readers.num(a.opening),
        live,
        reconciles
      );
      return merged(merged(merged({id: k}, a), accountFields(a)), {
        name: readers.str(a.name, 'name'),
        type: readers.str(a.type, 'type'),
        currency: readers.str(a.currency, 'currency'),
        minor: readers.num(a.minor, 'minor'),
        opening: readers.num(a.opening, 'opening'),
        opened: readers.str(a.opened, 'opened'),
        closed: a.closed === true,
        closedAt,
        side,
        balance: readers.num(a.opening) + (moved.get(k) ?? 0),
        hasEntries: moved.has(k),
        balancedOn: r.balancedOn,
        balancedSeq: r.balancedSeq,
        changedSince: r.changedSince,
        corrections: r.corrections,
        ...(LOAN_TYPES.includes(readers.str(a.type))
          ? {
              emiDues: emis
                .filter(e => wire.equal(readers.bytes(e.loan), id) && e.due)
                .map(e => readers.str(e.due)),
            }
          : {}),
        ...(a.type === 'card' && a.statement_day !== undefined
          ? {card: this.cardStatus(ws, id, a, live)}
          : {}),
      });
    });
  }

  /**
   * Calculate the latest statement of a card (step 4, part 5).
   *
   * The engine calculates the statement from the records, and never stores
   * it. The statement tells what the card owed on its statement day. It tells
   * what the user paid in since then (the transfers into the card), and what
   * is left. It tells the minimum that the user typed from the statement, and
   * when the statement is due. The earlier statements come with it, the
   * newest first (2b). Before the first statement, it tells only the date of
   * that statement.
   *
   * @param ws - The workspace.
   * @param id - The ID of the card.
   * @param a - The fields of the card.
   * @param live - The live entries of the workspace.
   * @param today - The date of today.
   * @returns The latest statement and the earlier statements, or only the
   *   date of the first statement if that date is in the future.
   * @throws Malformed if a field has an incorrect type.
   */
  private cardStatus(
    ws: Workspace,
    id: Bytes,
    a: wire.Fields,
    live = ws.liveEntries(),
    today = localDay()
  ) {
    const days = cardDays(a);
    const latest = statementOn(days, today);
    if (latest < readers.str(a.opened))
      return {
        next: statementsBetween(
          days,
          readers.str(a.opened),
          statementAfter(days, readers.str(a.opened))
        )[0],
      };
    const on = live.flatMap(e =>
      effects(e.type, e.fields)
        .filter(([x]) => wire.equal(x, id))
        .map(([, n]) => ({e, n}))
    );
    /**
     * Calculate what the card owed at the end of a day.
     *
     * @param day - The date.
     * @returns The amount, 0 or more.
     * @throws Malformed if a field has an incorrect type.
     */
    const owedAt = (day: string) =>
      Math.max(
        0,
        -(
          readers.num(a.opening) +
          on
            .filter(x => readers.str(x.e.fields.date) <= day)
            .reduce((s, x) => s + x.n, 0)
        )
      );
    /**
     * Get the minimum that the user typed from the statement of a day.
     *
     * @param day - The statement date.
     * @returns The minimum, or undefined if there is none or if it is 0.
     * @throws Malformed if a field has an incorrect type.
     */
    const minimumOf = (day: string) =>
      readers.optNum(
        ws.entity('statement', f.statementId(id, day))?.fields.minimum
      ) || undefined;
    const paid = on
      .filter(
        x =>
          x.e.type === 'transfer' &&
          x.n > 0 &&
          readers.str(x.e.fields.date) > latest
      )
      .reduce((s, x) => s + x.n, 0);
    const owed = owedAt(latest);
    const earlier = statementsBetween(days, readers.str(a.opened), latest)
      .toReversed()
      .slice(1, 12)
      .map(day => ({
        date: day,
        owed: owedAt(day),
        minimum: minimumOf(day),
        due: dueFor(days, day),
      }));
    return {
      statement: latest,
      owed,
      paid,
      left: Math.max(0, owed - paid),
      minimum: minimumOf(latest),
      due: dueFor(days, latest),
      next: statementAfter(days, latest),
      earlier,
    };
  }

  /**
   * Record the minimum due, as the user typed it from a statement (2b).
   *
   * There is one record for each card and statement date. The value 0 means
   * that there is no minimum.
   *
   * @param hex - The hex of the workspace.
   * @param accountId - The hex of the card.
   * @param date - The statement date.
   * @param minimum - The minimum due, or 0 for none.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async setStatementMinimum(
    hex: string,
    accountId: string,
    date: string,
    minimum: number
  ): Promise<void> {
    const ws = await this.open(hex);
    const account = wire.fromHex(accountId);
    const id = f.statementId(account, date);
    if (ws.existing('statement', id).exists)
      await this.write(hex, 'statement', id, 'update', {minimum});
    else
      await this.write(hex, 'statement', id, 'create', {
        account,
        date,
        minimum,
      });
  }

  /**
   * Calculate how an account compares with the bank
   * (build.md, Step 2: Reconciling).
   *
   * The engine calculates this each time, and never stores it. `base` is the
   * starting balance of the account plus each entry that a reconcile ticked.
   * The entries are as they are now, so a later edit shows as a difference.
   *
   * ponytail: this reads each reconcile and each entry for each account. If
   * workspaces become large, keep an index for each account.
   *
   * @param ws - The workspace.
   * @param account - The ID of the account.
   * @param opening - The starting balance of the account.
   * @param live - The live entries of the workspace.
   * @param reconciles - The reconciles of the workspace.
   * @returns The base, the ticked entries, the entries on the account, the
   *   last reconcile, the corrections, and if something changed since.
   * @throws Malformed if a field has an incorrect type.
   */
  private reconciled(
    ws: Workspace,
    account: Bytes,
    opening: number,
    live: Array<{type: string; id: Bytes; fields: wire.Fields}>,
    reconciles = ws.entities('reconcile')
  ) {
    const mine = reconciles.filter(r =>
      wire.equal(readers.bytes(r.fields.account), account)
    );
    const ticked = new Set(
      mine.flatMap(r =>
        readers.listOf(r.fields.ticked, readers.bytes).map(x => wire.hex(x))
      )
    );
    const on = live.flatMap(e =>
      effects(e.type, e.fields)
        .filter(([a]) => wire.equal(a, account))
        .map(([, n]) => ({e, n}))
    );
    const base =
      opening +
      on
        .filter(x => ticked.has(wire.hex(x.e.id)))
        .reduce((sum, x) => sum + x.n, 0);
    const last = mine.at(-1);
    let changedSince = false;
    const lastSeq = last ? (ws.creator('reconcile', last.id)?.seq ?? 0) : 0;
    if (last) {
      // The numbers of the last reconcile do not add up now. Or, after that
      // reconcile, a user added an entry with a date before its statement day.
      changedSince =
        base !== last.fields.balance ||
        on.some(
          x =>
            !ticked.has(wire.hex(x.e.id)) &&
            readers.str(x.e.fields.date) < readers.str(last.fields.date) &&
            (ws.creator(x.e.type, x.e.id)?.seq ?? 0) > lastSeq
        );
    }
    const corrections = on
      .filter(x => x.e.type === 'correction')
      .map(x => ({
        id: wire.hex(x.e.id),
        amount: x.n,
        date: readers.str(x.e.fields.date),
        note: readers.optStr(x.e.fields.note) ?? '',
      }));
    return {
      base,
      ticked,
      on,
      balancedOn: readers.optStr(last?.fields.date) ?? null,
      balancedSeq: lastSeq,
      changedSince,
      corrections,
    };
  }

  /**
   * Get the start point of a reconcile.
   *
   * It tells the base, and the date that the reconcile starts from. It gives
   * the entries that are not ticked yet, the oldest first. It gives the
   * corrections of the account, for the top. It gives the ticks that this
   * device kept from the last time (1a). It also gives what changed since the
   * last reconcile.
   *
   * @param hex - The hex of the workspace.
   * @param accountId - The hex of the account.
   * @returns The start point of the reconcile.
   * @throws Error if there is no such account.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async reconcileView(hex: string, accountId: string): Promise<ReconcileView> {
    const ws = await this.open(hex);
    const id = wire.fromHex(accountId);
    const a = ws.entity('account', id);
    if (!a || a.deleted) throw new Fault('account_gone');
    const r = this.reconciled(
      ws,
      id,
      readers.num(a.fields.opening),
      ws.liveEntries()
    );
    const entries = r.on
      .filter(x => !r.ticked.has(wire.hex(x.e.id)))
      .map(x =>
        merged(entryRow(this.entryJson(ws, x.e.type, x.e.id)), {moved: x.n})
      )
      .toSorted(
        (p, q) =>
          readers.str(p.date).localeCompare(readers.str(q.date)) ||
          p.seq - q.seq
      );
    const draft = this.db.selectValue(
      'select data from reconcile_drafts where workspace_id = ? and account_id = ?',
      [ws.id, id]
    );
    const changed = r.balancedSeq ? this.changedSince(ws, id, r) : [];
    const names = await this.nameMap(
      hex,
      ws,
      new Set(changed.flatMap(c => (c.by ? [c.by] : [])))
    );
    for (const c of changed) {
      const n = c.by ? names[c.by] : undefined;
      c.byName = n?.name ?? null;
      c.byIsUsername = !!n?.username;
    }
    return {
      base: r.base,
      since: r.balancedOn ?? readers.str(a.fields.opened),
      first: !r.balancedOn,
      entries,
      corrections: r.corrections,
      draft: draft ? readDraft(JSON.parse(readers.str(draft))) : null,
      changed,
      changedTotal: changed
        .filter(c => c.change !== 'added')
        .reduce((sum, c) => sum + c.now - c.was, 0),
    };
  }

  /**
   * Find what changed since the account balanced the last time, so that a
   * reconcile can name it.
   *
   * It finds the ticked entries that a user edited or deleted since then, by
   * what they add to the account. It finds the entries with a date before the
   * statement that a user added after the reconcile. It also finds a change
   * to the starting balance.
   *
   * @param ws - The workspace.
   * @param account - The ID of the account.
   * @param r - What `reconciled` gives for the account.
   * @returns The changes.
   * @throws Malformed if a field has an incorrect type.
   */
  private changedSince(
    ws: Workspace,
    account: Bytes,
    r: ReturnType<Engine['reconciled']>
  ): Changed[] {
    const seq = r.balancedSeq;
    /**
     * Calculate what an entry adds to the account.
     *
     * @param type - The type of the entry.
     * @param entryFields - The fields of the entry.
     * @returns The amount, with the sign as for a held account.
     */
    const on = (type: string, entryFields: wire.Fields) =>
      effects(type, entryFields)
        .filter(([x]) => wire.equal(x, account))
        .reduce((sum, [, n]) => sum + n, 0);
    const out: Changed[] = [];
    for (const idHex of r.ticked) {
      const id = wire.fromHex(idHex);
      const type = ENTRY_TYPES.find(t => ws.entity(t, id));
      if (!type) continue;
      const then = ws.fieldsAt(type, id, seq);
      const now = ws.entity(type, id)!;
      const was = then.live ? on(type, then.fields) : 0;
      const is = now.deleted ? 0 : on(type, now.fields);
      const change = ws.lastChangeAfter(type, id, seq);
      if (was === is || !change) continue;
      out.push(
        merged(entryRow(this.entryJson(ws, type, id)), {
          change: now.deleted ? ('deleted' as const) : ('edited' as const),
          moved: was || is,
          was,
          now: is,
          by: wire.hex(change.author),
          at: change.at,
        })
      );
    }
    for (const x of r.on) {
      const made = ws.creator(x.e.type, x.e.id);
      if (
        r.ticked.has(wire.hex(x.e.id)) ||
        !made ||
        made.seq <= seq ||
        readers.str(x.e.fields.date) >= (r.balancedOn ?? '')
      )
        continue;
      out.push(
        merged(entryRow(this.entryJson(ws, x.e.type, x.e.id)), {
          change: 'added' as const,
          moved: x.n,
          was: 0,
          now: x.n,
          by: wire.hex(made.author),
          at: made.at,
        })
      );
    }
    /**
     * Get the starting balance of the account at a seq.
     *
     * @param s - The seq.
     * @returns The starting balance.
     * @throws Malformed if a field has an incorrect type.
     */
    const opening = (s: number) =>
      readers.num(ws.fieldsAt('account', account, s).fields.opening);
    const nowOpening = readers.num(
      ws.entity('account', account)!.fields.opening
    );
    if (opening(seq) !== nowOpening) {
      // The value differs from the value at seq. Thus the last change to it
      // is after seq.
      const c = ws.fieldChange('account', account, 'opening');
      out.push({
        change: 'opening',
        was: opening(seq),
        now: nowOpening,
        by: c ? wire.hex(c.author) : null,
        at: c?.at ?? null,
      });
    }
    return out;
  }

  /**
   * Keep the ticks on this device until the reconcile balances.
   *
   * @param hex - The hex of the workspace.
   * @param accountId - The hex of the account.
   * @param data - The ticks, or null to forget them.
   */
  saveReconcileDraft(
    hex: string,
    accountId: string,
    data: ReconcileDraft | null
  ): void {
    const key = [wire.fromHex(hex), wire.fromHex(accountId)];
    if (data)
      this.db.exec({
        sql: 'insert or replace into reconcile_drafts values (?, ?, ?)',
        bind: [...key, JSON.stringify(data)],
      });
    else
      this.db.exec({
        sql: 'delete from reconcile_drafts where workspace_id = ? and account_id = ?',
        bind: key,
      });
  }

  /**
   * Save a reconcile when the two balances agree.
   *
   * The reconcile holds the statement day, the balance of the bank, and the
   * ticked entries. The balance has the sign as for a held account. The
   * engine removes the ticks for entries that are not on the account now.
   * These entries were deleted, or moved off the account since. The
   * reconcile must still balance with the entries as they are now.
   *
   * @param hex - The hex of the workspace.
   * @param accountId - The hex of the account.
   * @param r - The statement date, the balance of the bank, and the hex of
   *   each ticked entry.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Error if there is no such account, or if it does not balance now.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async saveReconcile(
    hex: string,
    accountId: string,
    r: {date: string; balance: number; ticked: string[]}
  ): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const id = wire.fromHex(accountId);
    const a = ws.entity('account', id);
    if (!a || a.deleted) throw new Fault('account_gone');
    const now = this.reconciled(
      ws,
      id,
      readers.num(a.fields.opening),
      ws.liveEntries()
    );
    const open = new Map(
      now.on
        .filter(x => !now.ticked.has(wire.hex(x.e.id)))
        .map(x => [wire.hex(x.e.id), x.n])
    );
    const ticked = [...new Set(r.ticked)].filter(t => open.has(t));
    if (
      now.base + ticked.reduce((sum, t) => sum + open.get(t)!, 0) !==
      r.balance
    )
      throw new Fault('not_balanced');
    await this.write(hex, 'reconcile', f.newId(), 'create', {
      account: id,
      date: r.date,
      balance: r.balance,
      ticked: ticked.map(x => wire.fromHex(x)),
    });
    this.saveReconcileDraft(hex, accountId, null);
  }

  /**
   * Add an account.
   *
   * @param hex - The hex of the workspace.
   * @param a - The fields of the account. These are `name`, `type`,
   *   `own_type` and `owed` (for your own type), `currency`, `opening` (with
   *   the sign as for a held account) and `opened`. A loan also has
   *   `lent_to`, `principal`, `first_emi` and `terms` (loan.ts).
   * @returns The hex of the new account.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async addAccount(hex: string, a: wire.Fields): Promise<string> {
    this.needOnline();
    const id = f.newId();
    await this.write(hex, 'account', id, 'create', {
      ...a,
      minor: minorUnits(readers.str(a.currency)),
    });
    return wire.hex(id);
  }

  /**
   * Change an account.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the account.
   * @param changes - The fields to change.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async editAccount(
    hex: string,
    id: string,
    changes: wire.Fields
  ): Promise<void> {
    this.needOnline();
    // A household that can use the account sees its name and starting day.
    // Thus these changes go to the household first, because Home can refuse
    // the day.
    const follow = Object.fromEntries(
      Object.entries(changes).filter(([k]) => k === 'name' || k === 'opened')
    );
    if (hex === this.personalHex() && Object.keys(follow).length)
      for (const h of await this.sharing(id))
        if (h.listed) await this.setShared(h.id, id, follow);
    return this.write(hex, 'account', wire.fromHex(id), 'update', changes);
  }

  /**
   * Close an account.
   *
   * The account must have a zero balance. Each device also checks this
   * (not_zero), but a check here first gives an error that is easier to
   * understand. When the account closes, each household stops its use of
   * the account (5a). Before that, the engine copies what the household
   * recorded up to then.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the account.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Error if there is no such account, or if its balance is not zero.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async closeAccount(hex: string, id: string): Promise<void> {
    this.needOnline();
    /**
     * Make sure that the account exists and has a zero balance.
     *
     * @throws Error if there is no such account, or if its balance is not
     *   zero.
     */
    const zero = async () => {
      const a = (await this.accounts(hex)).find(x => x.id === id);
      if (!a) throw new Fault('account_gone');
      if (a.balance !== 0) throw new Fault('close_nonzero');
    };
    await zero();
    if (hex === this.personalHex())
      for (const h of await this.sharing(id))
        if (h.uses) await this.setShared(h.id, id, {stopped: true});
    await zero(); // a copy written at the stop can change the balance
    await this.editAccount(hex, id, {closed: true});
  }

  // --- a member's account that a household can use ------------------------
  // (build.md, Step 2, and protocol.md, D2)
  // The account is on the profile of the member in the household. Only that
  // member can write the profile. The household sees the name, the currency
  // and the starting day of the account. The devices of the owner copy each
  // transfer with the account into the personal books of the owner.

  /**
   * Find the personal workspace of this user.
   *
   * @returns The hex of the workspace, or null if there is none.
   * @throws Malformed if a field has an incorrect type.
   */
  protected personalHex(): string | null {
    const id = readers.optBytes(
      this.db.selectValue(
        "select id from workspaces where kind = 'personal' and status = 'ok'"
      )
    );
    return id ? wire.hex(id) : null;
  }

  /**
   * Name the account of a member, as a household shows it.
   *
   * Examples are "Partner's Savings" and "Your Savings".
   *
   * @param ws - The household.
   * @param owner - The ID of the member.
   * @param name - The name of the account.
   * @returns The name, as the household shows it.
   * @throws Malformed if a field has an incorrect type.
   */
  private memberLabel(ws: Workspace, owner: Bytes, name: string): string {
    if (wire.hex(owner) === this.userHex) return `Your ${name}`;
    return `${readers.optStr(ws.entity('profile', owner)?.fields.name) ?? 'A member'}'s ${name}`;
  }

  /**
   * Get the name of an account of the workspace or of a member.
   *
   * @param ws - The workspace.
   * @param id - The ID of the account.
   * @returns The name, or null if the workspace does not know the account.
   * @throws Malformed if a field has an incorrect type.
   */
  protected accountName(ws: Workspace, id: Bytes): string | null {
    const own = readers.optStr(ws.entity('account', id)?.fields.name);
    if (own !== undefined) return own;
    const m = ws.context().member(id);
    return m ? this.memberLabel(ws, m.owner, readers.str(m.fields.name)) : null;
  }

  /**
   * Get the accounts of members that a household can use, the oldest first.
   *
   * There is no balance, because the household cannot see one.
   *
   * @param hex - The hex of the household.
   * @returns The accounts.
   */
  async memberAccounts(hex: string): Promise<MemberAccount[]> {
    const ws = await this.open(hex);
    const live = ws.liveEntries();
    return ws.entities('profile').flatMap(p =>
      wire.fieldsList(p.fields.accounts ?? [], 'accounts').map(x => {
        const owner = wire.hex(p.id);
        return {
          id: wire.hex(readers.bytes(x.id)),
          name: readers.str(x.name, 'name'),
          label: this.memberLabel(ws, p.id, readers.str(x.name)),
          currency: readers.str(x.currency, 'currency'),
          minor: readers.num(x.minor, 'minor'),
          opened: readers.str(x.opened, 'opened'),
          owner,
          ownerName: readers.optStr(p.fields.name) ?? null,
          mine: owner === this.userHex,
          member: true,
          stopped: x.stopped === true,
          closed: memberAccountClosed(x, rules.isMember(ws.state, owner)),
          hasEntries: live.some(e =>
            effects(e.type, e.fields).some(([a]) =>
              wire.equal(a, readers.bytes(x.id))
            )
          ),
        };
      })
    );
  }

  /**
   * List each household that you are a member of, with the state of this
   * personal account there.
   *
   * `listed` tells if the household lists the account. `uses` tells if the
   * household can use it now. `waiting` tells if the last sync of the
   * household failed. In that case, it is possible that some copies did not
   * go yet.
   *
   * @param accountId - The hex of the personal account.
   * @returns The households.
   * @throws Malformed if a column or a field has an incorrect type.
   */
  async sharing(accountId: string): Promise<SharingRow[]> {
    const id = wire.fromHex(accountId);
    const out = [];
    for (const r of this.db.selectObjects(
      "select id from workspaces where kind = 'household' and status = 'ok' order by rowid"
    )) {
      const hex = wire.hex(readers.bytes(r.id));
      const ws = await this.open(hex);
      if (!rules.isMember(ws.state, this.userHex)) continue;
      const x = ws
        .profileAccounts(this.account!.user_id)
        .find(y => wire.equal(readers.bytes(y.id), id));
      out.push({
        id: hex,
        name: readers.optStr(ws.record()?.name) ?? null,
        listed: !!x,
        uses: !!x && x.stopped !== true,
        waiting: this.failures.has(hex),
      });
    }
    return out;
  }

  /**
   * Let a household use one of your personal accounts, or stop that use.
   *
   * @param homeHex - The hex of the household.
   * @param accountId - The hex of the personal account.
   * @param stopped - False to let the household use the account, or true to
   *   stop.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Error if there is no personal workspace or no such account, or
   *   if the account is closed and `stopped` is false.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async shareAccount(
    homeHex: string,
    accountId: string,
    stopped = false
  ): Promise<void> {
    this.needOnline();
    const personal = this.personalHex();
    const a = personal
      ? (await this.open(personal)).entity('account', wire.fromHex(accountId))
      : null;
    if (!a || a.deleted || (a.fields.closed === true && !stopped))
      throw new Fault('account_gone');
    await this.setShared(homeHex, accountId, {
      name: a.fields.name,
      currency: a.fields.currency,
      minor: a.fields.minor,
      opened: a.fields.opened,
      stopped,
    });
  }

  /**
   * Change the data of this account on your profile in a household.
   *
   * If the account is not on the profile, the engine adds it. A stop copies
   * what came before.
   *
   * @param homeHex - The hex of the household.
   * @param accountId - The hex of the personal account.
   * @param changes - The fields to change.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  private async setShared(
    homeHex: string,
    accountId: string,
    changes: wire.Fields
  ): Promise<void> {
    const home = await this.ws(homeHex);
    // The engine writes back the full list, so start from the latest list.
    await this.pull(home);
    const me = this.account!.user_id;
    const id = wire.fromHex(accountId);
    const profile = home.entity('profile', me);
    const items = home.profileAccounts(me).slice();
    const at = items.findIndex(x => wire.equal(readers.bytes(x.id), id));
    if (
      at >= 0 &&
      Object.entries(changes).every(([k, v]) => items[at][k] === v)
    )
      return;
    if (at < 0) items.push({id, ...changes});
    else items[at] = {...items[at], ...changes};
    await this.write(
      homeHex,
      'profile',
      me,
      profile ? 'update' : 'create',
      profile
        ? {accounts: items}
        : {name: this.account!.username, accounts: items}
    );
    if (changes.stopped === true) await this.copyMoves(home);
  }

  /**
   * Copy what a household recorded with your accounts into your personal
   * books.
   *
   * Copy your shares first, so that your Home heads exist. Then make the
   * copies, which come out of those heads (protocol.md, D2 and D3).
   *
   * @param home - The household.
   */
  protected async copyMoves(home: Workspace): Promise<void> {
    await this.copyShares(home);
    await this.copyEntries(home);
  }

  /**
   * Keep the copies in your personal books the same as the household (D2).
   *
   * The copies are of the transfers, spends and refunds of a household that
   * use your accounts. The engine writes, changes and deletes them. From
   * version 9, each copy comes out of your Home head. That head is in the
   * currency of the account. If not, it is in the currency of the household's
   * side, at the amount there. If the engine cannot write a copy (because its
   * account closed), the copy waits. The next sync tries again.
   *
   * @param home - The household.
   * @throws ApiError if the sync fails for a cause other than offline.
   * @throws Malformed if a field has an incorrect type.
   */
  private async copyEntries(home: Workspace): Promise<void> {
    const mine = home
      .profileAccounts(this.account!.user_id)
      .map(x => readers.bytes(x.id));
    const personal = this.personalHex();
    if (!mine.length || !personal) return;
    const ps = await this.open(personal);
    // The copies come only from these two logs.
    const at = `${home.appliedSeq}:${ps.appliedSeq}`;
    if (this.copied.get(home.hex) === at) return;
    const umk = this.account!.umk!;
    const where = readers.optStr(home.record()?.name) ?? 'A household';
    // Find your Home head by what it is, not by an ID from your keys.
    // "Report lost" changes those keys (as in copyShares, review A.6).
    const pctx = ps.context();
    /**
     * Find your live Home head for the household and a currency.
     *
     * @param currency - The currency.
     * @returns The ID of the head, or null if there is none.
     */
    const homeHead = (currency: string) => pctx.homeHead(home.id, currency);
    // Do each lookup one time for each pass, not one time for each entry
    // (review C.4.4).
    const currencyOf = memoByKey(a => this.accountCurrency(home, a));
    const nameOf = memoByKey(a => this.accountName(home, a));
    const headOf = memoByKey(h => home.entity('head', h)?.fields);
    const nameBy = memoByKey(u =>
      readers.optStr(home.entity('profile', u)?.fields.name)
    );
    const creators = new Map(
      MEMBER_ACCOUNT_TYPES.map(t => [t, home.creators(t)])
    );
    // The ID of a copy needs a replay of the history of the entry and two key
    // derivations. Thus calculate it only for a copy that the engine makes.
    // The map is by entry and account. A key replacement (D7) changes the
    // UMK, but not the copies.
    const want = new Map<string, {id: () => Bytes; fields: wire.Fields}>();
    for (const e of home.liveEntries()) {
      if (e.type !== 'transfer' && e.type !== 'spend' && e.type !== 'refund')
        continue;
      for (const [a, n] of effects(e.type, e.fields)) {
        if (!mine.some(m => wire.equal(m, a))) continue;
        const by = creators.get(e.type)!.get(wire.hex(e.id))!.author;
        const byName = nameBy(by);
        const currency = currencyOf(a);
        const fields: wire.Fields = {
          account: a,
          amount: n,
          date: e.fields.date,
          household: home.id,
          entry: e.id,
          where,
          recorded_by: by,
          kind: e.type,
          ...(byName ? {recorded_by_name: byName} : {}),
        };
        let head = currency ? homeHead(currency) : null;
        // The household's side, in its own currency, when your Home head is in
        // that currency.
        let there = 0;
        if (e.type === 'transfer') {
          const other = readers.bytes(
            wire.equal(a, readers.bytes(e.fields.from))
              ? e.fields.to
              : e.fields.from
          );
          fields.other = nameOf(other) ?? 'An account';
          const otherCurrency = currencyOf(other);
          if (!head && otherCurrency)
            [head, there] = [
              homeHead(otherCurrency),
              wire.equal(other, readers.bytes(e.fields.to))
                ? readers.optNum(e.fields.amount_to) ||
                  readers.num(e.fields.amount)
                : readers.num(e.fields.amount),
            ];
        } else {
          const h = e.fields.head
            ? headOf(readers.bytes(e.fields.head))
            : undefined; // an entry from an import can have no head
          fields.other = fields.spent_on =
            readers.optStr(h?.name) ?? 'A budget head';
          if (!head && h)
            [head, there] = [
              homeHead(readers.str(h.currency)),
              readers.optNum(e.fields.amount_head) || 0,
            ];
        }
        if (head) fields.head = head;
        if (head && there) fields.amount_head = there;
        want.set(`${wire.hex(e.id)}:${wire.hex(a)}`, {
          id: () =>
            f.copyId(
              umk,
              home.id,
              e.id,
              this.namedSince(home, e.type, e.id, a)
            ),
          fields,
        });
      }
    }
    let wrote = false;
    let failed = false;
    /**
     * Write a change to a copy, and record if it worked or failed.
     *
     * @param id - The ID of the copy.
     * @param action - What the change does to the copy.
     * @param fields - The fields of the change.
     */
    const put = async (
      id: Bytes,
      action: 'create' | 'update' | 'delete',
      fields: wire.Fields
    ) => {
      try {
        await this.write(personal, 'moved', id, action, fields, false);
        wrote = true;
      } catch {
        failed = true; // it waits, for example if its account closed since
      }
    };
    // Do not write a copy two times. Copies that the engine wrote but did not
    // send yet wait for their sync.
    const unsent = new Set(
      this.db
        .selectObjects(
          "select entity_id from outbox where workspace_id = ? and entity_type = 'moved'",
          [ps.id]
        )
        .map(r => wire.hex(readers.bytes(r.entity_id)))
    );
    for (const c of ps.entities('moved')) {
      if (
        !wire.equal(readers.bytes(c.fields.household), home.id) ||
        unsent.has(wire.hex(c.id))
      )
        continue;
      const k = `${wire.hex(readers.bytes(c.fields.entry))}:${wire.hex(readers.bytes(c.fields.account))}`;
      const w = want.get(k);
      want.delete(k);
      if (!w) {
        await put(c.id, 'delete', {});
        continue;
      }
      // A copy written before version 9 continues to have no kind. The kind
      // cannot change after the engine writes the copy.
      const diff = Object.fromEntries(
        Object.entries(w.fields).filter(
          ([n, v]) =>
            !['account', 'household', 'entry', 'kind'].includes(n) &&
            !wire.same(c.fields[n], v)
        )
      );
      // A field stays after a change sets it. Thus a second amount that the
      // copy does not need now goes to 0 (review A.19). The copy does not need
      // it if there is no Home head, or if the head is in its own currency.
      if (c.fields.amount_head && !w.fields.amount_head)
        Object.assign(diff, {amount_head: 0});
      if (Object.keys(diff).length) await put(c.id, 'update', diff);
    }
    for (const w of want.values()) {
      const id = w.id();
      if (!unsent.has(wire.hex(id)) && !ps.existing('moved', id).exists)
        await put(id, 'create', w.fields);
    }
    if (!wrote && !failed) this.copied.set(home.hex, at);
    if (wrote)
      await this.sync(personal, 'after').catch(e => {
        if (!(e instanceof ApiError && e.code === 'offline')) throw e;
      });
  }

  /**
   * Find which of your accounts an entry named, for "paid from your account"
   * (10, 23).
   *
   * The engine reads the entry as it was at seq. For a delete, it reads the
   * entry just before seq. It gives the account by its own name, and the
   * amount on your side.
   *
   * @param ws - The household.
   * @param type - The type of the entry.
   * @param id - The ID of the entry.
   * @param seq - The seq of the change.
   * @returns Your account and the amount on your side, or null if the entry
   *   named none of your accounts.
   * @throws Malformed if a field has an incorrect type.
   */
  protected yourSide(
    ws: Workspace,
    type: string,
    id: Bytes,
    seq: number
  ): YourSide {
    const x = ws.fieldsAt(
      type,
      id,
      ws.applied(type, id).some(c => c.seq === seq && c.action === 'delete')
        ? seq - 1
        : seq
    ).fields;
    for (const k of ['account', 'from', 'to']) {
      const m =
        x[k] instanceof Uint8Array
          ? ws.context().member(readers.bytes(x[k]))
          : null;
      if (!m || wire.hex(m.owner) !== this.userHex) continue;
      const amount = sideAmount(x, k);
      const other = k === 'from' ? x.to : k === 'to' ? x.from : null;
      return {
        id: wire.hex(readers.bytes(x[k])),
        side: k,
        name: readers.str(m.fields.name, 'name'),
        currency: readers.str(m.fields.currency, 'currency'),
        minor: readers.num(m.fields.minor, 'minor'),
        amount,
        head: x.head
          ? (readers.optStr(
              ws.entity('head', readers.bytes(x.head))?.fields.name
            ) ?? null)
          : null,
        other: other ? this.accountName(ws, readers.bytes(other)) : null,
      };
    }
    return null;
  }

  /**
   * Get the currency of an account of the household or of a member.
   *
   * @param ws - The workspace.
   * @param id - The ID of the account.
   * @returns The currency, or null if the workspace does not know the
   *   account.
   * @throws Malformed if a field has an incorrect type.
   */
  protected accountCurrency(ws: Workspace, id: Bytes): string | null {
    const key = `${ws.typeVersion('account')}|${ws.typeVersion('profile')}`;
    let c = this.currencyMemo.get(ws);
    if (c?.key !== key) {
      // Get the currency of each live account and member account, one time
      // for each change to them (review C.4.3).
      const map = new Map<string, string>();
      for (const a of ws.entities('account'))
        map.set(wire.hex(a.id), readers.str(a.fields.currency));
      for (const p of ws.entities('profile'))
        for (const x of wire.fieldsList(p.fields.accounts ?? []))
          if (!map.has(wire.hex(readers.bytes(x.id))))
            map.set(wire.hex(readers.bytes(x.id)), readers.str(x.currency));
      this.currencyMemo.set(ws, (c = {key, map}));
    }
    return (
      c.map.get(wire.hex(id)) ??
      readers.optStr(ws.entity('account', id)?.fields.currency) ??
      null
    ); // the engine looks up a deleted account
  }

  /**
   * Make a function that gives the first day of each head (review C.4.3).
   *
   * The function uses the kept list, and looks up a deleted head.
   *
   * @param ws - The workspace.
   * @returns A function that gives the first day of a head from its hex.
   */
  protected headFrom(ws: Workspace): (hid: string) => string {
    const froms = new Map(
      ws.entities('head').map(h => [wire.hex(h.id), readers.str(h.fields.from)])
    );
    return hid =>
      froms.get(hid) ??
      readers.str(ws.entity('head', wire.fromHex(hid))?.fields.from);
  }

  /**
   * Find the seq of the change from which a household entry names this
   * account.
   *
   * The engine replays the changes of the entry.
   *
   * @param home - The household.
   * @param type - The type of the entry.
   * @param entry - The ID of the entry.
   * @param account - The ID of the account.
   * @returns The seq, or 0 if the entry does not name the account.
   */
  private namedSince(
    home: Workspace,
    type: string,
    entry: Bytes,
    account: Bytes
  ): number {
    let fields: wire.Fields = {};
    let since = 0;
    /**
     * Tell if the fields of the entry name the account.
     *
     * @param x - The fields.
     * @returns True if the fields name the account.
     */
    const names = (x: wire.Fields) =>
      accountsNamed(type, x).some(a => wire.equal(a, account));
    for (const c of home.applied(type, entry)) {
      const was = names(fields);
      fields = {...fields, ...c.fields};
      if (!was && names(fields)) since = c.seq;
    }
    return since;
  }

  /**
   * Calculate the share of each member in the budget heads of a household,
   * by month and currency, up to this month (home.ts).
   *
   * If there is no ratio, the member who made the household has all of it,
   * until an earner sets a ratio (build.md, Months).
   *
   * @param home - The household.
   * @param today - The date of today.
   * @returns The shares, the month's day, the main currency, and the active
   *   members.
   * @throws Malformed if a field has an incorrect type.
   */
  protected homeShares(
    home: Workspace,
    today: string
  ): {shares: ShareMonth[]; day: Day; main: string | null; members: string[]} {
    const models = this.modelsIn(home);
    const w = this.wsFields(home, models);
    const day = monthDays(w);
    const main = readers.optStr(w.currency) ?? null;
    const all = this.allMonths(home, today, false, models);
    const members = [...home.state.members]
      .filter(([, m]) => m.active)
      .map(([u]) => u);
    const heads = this.modelHeads(home, models)
      .filter(h => h.fields.kind !== HOME_KIND)
      .map(({id, fields: h}): ShareHead => {
        const months = all
          .get(wire.hex(id))!
          .months.filter(m => m.state !== 'ahead');
        return {
          name: readers.str(h.name),
          currency: readers.str(h.currency),
          shares: shareParts(h.shares),
          reshared: wire.fieldsList(h.reshared ?? []).map(r => ({
            from: readers.str(r.from),
            shares: shareParts(r.shares),
          })),
          months: months.map(m => ({start: m.start, given: m.given})),
          inMain: h.currency === main ? undefined : n => headInMain(h, n),
        };
      });
    const ratio = wire.fieldsList(w.ratio ?? []).map(r => ({
      from: readers.str(r.from),
      shares: shareParts(r.shares),
    }));
    return {
      shares: shareMonths(heads, ratio, day, firstMember(home)),
      day,
      main,
      members,
    };
  }

  /**
   * Keep your Home heads and your shares the same as the household
   * (D3, and build.md, Your Home head).
   *
   * There is one Home head for each currency, in a "Households" group, and
   * your share of each month. Each has an ID that comes from the household,
   * so your devices write it one time.
   *
   * @param home - The household.
   * @throws Malformed if a field has an incorrect type.
   */
  private async copyShares(home: Workspace): Promise<void> {
    const personal = this.personalHex();
    if (!personal) return;
    const ps = await this.open(personal);
    const today = localDay();
    const at = `${home.appliedSeq}:${ps.appliedSeq}:${today}`;
    if (this.shared.get(home.hex) === at) return;
    const umk = this.account!.umk!;
    const all = this.homeShares(home, today);
    const myMain = readers.optStr(ps.record()?.currency);
    const mine = all.shares.flatMap(m => {
      const s = m.byMember.get(this.userHex);
      // Also give the share in your main currency, at the rate of Home, if
      // the main currency of Home is your main currency (8b, 19b).
      const main =
        m.currency !== myMain && all.main === myMain
          ? {amount_main: s?.main ?? 0}
          : {};
      return s
        ? [
            {
              start: m.start,
              currency: m.currency,
              amount: s.amount,
              heads: s.heads,
              ...main,
            },
          ]
        : [];
    });
    const unsent = new Set(
      this.db
        .selectObjects('select entity_id from outbox where workspace_id = ?', [
          ps.id,
        ])
        .map(r => wire.hex(readers.bytes(r.entity_id)))
    );
    /**
     * Tell if an item is in the personal workspace or in its outbox.
     *
     * @param type - The type of the item.
     * @param id - The ID of the item.
     * @returns True if the item is there.
     */
    const known = (type: string, id: Bytes) =>
      unsent.has(wire.hex(id)) || ps.existing(type, id).exists;
    let [wrote, failed] = [false, false];
    /**
     * Write a change to the personal workspace, and record if it worked or
     * failed.
     *
     * @param type - The type of the item.
     * @param id - The ID of the item.
     * @param action - What the change does to the item.
     * @param fields - The fields of the change.
     */
    const put = async (
      type: string,
      id: Bytes,
      action: 'create' | 'update' | 'delete',
      fields: wire.Fields
    ) => {
      try {
        await this.write(personal, type, id, action, fields, false);
        unsent.add(wire.hex(id));
        wrote = true;
      } catch {
        failed = true; // the next sync tries again
      }
    };
    const where = readers.optStr(home.record()?.name) ?? 'A household';
    // Find the items by what they are, not by the IDs that they got at the
    // start. "Report lost" (D7) changes the key that those IDs come from
    // (review A.6). A derived ID names a new item, so each device writes it
    // one time. If an item used the ID before (and is deleted since), the new
    // item gets a random ID.
    /**
     * Make the ID for a new item.
     *
     * @param type - The type of the item.
     * @param label - The label for the derived ID.
     * @param scope - The ID that the derived ID comes from.
     * @returns The derived ID, or a random ID if an item used the derived ID
     *   before.
     */
    const fresh = (type: string, label: string, scope = home.id) => {
      const id = f.homeId(umk, scope, label);
      return known(type, id) ? f.newId() : id;
    };
    /**
     * Tell if the personal workspace has a live item.
     *
     * @param type - The type of the item.
     * @param id - The ID of the item.
     * @returns True if the item is there and not deleted.
     */
    const live = (type: string, id: Bytes) =>
      !!ps.entity(type, id) && !ps.entity(type, id)!.deleted;
    const ctx = ps.context();
    const homeHeads = ps
      .entities('head')
      .filter(h => h.fields.kind === HOME_KIND);
    let group: Bytes | null =
      homeHeads
        .map(h => readers.bytes(h.fields.group))
        .find(g => live('group', g)) ?? null;
    const heads = new Map<string, Bytes>();
    for (const currency of new Set(mine.map(x => x.currency))) {
      const had = ctx.homeHead(home.id, currency);
      if (had) {
        heads.set(currency, had);
        continue;
      }
      const derived = f.homeId(umk, home.id, `head ${currency}`);
      if (unsent.has(wire.hex(derived))) {
        heads.set(currency, derived);
        continue;
      }
      if (!group) {
        const g = f.homeId(umk, new Uint8Array(16), 'group households');
        group =
          unsent.has(wire.hex(g)) || live('group', g)
            ? g
            : fresh('group', 'group households', new Uint8Array(16));
        if (!unsent.has(wire.hex(group)) && !live('group', group))
          await put('group', group, 'create', {
            name: 'Households',
            colour: 'neutral',
          });
      }
      const id = fresh('head', `head ${currency}`);
      heads.set(currency, id);
      await put('head', id, 'create', {
        name: where,
        group,
        currency,
        minor: minorUnits(currency),
        kind: HOME_KIND,
        household: home.id,
        from: mine.find(x => x.currency === currency)!.start,
      });
    }
    // Find the shares by head and month (review A.16). The engine can write a
    // deleted share again, with a new ID.
    const want = new Map<string, wire.Fields>();
    for (const {start, currency, amount, heads: parts, ...x} of mine)
      want.set(shareKey(heads.get(currency)!, start), {
        head: heads.get(currency)!,
        month: start,
        amount,
        heads: parts,
        ...('amount_main' in x ? {amount_main: x.amount_main} : {}),
      });
    const ours = new Set(
      [...ps.entities('head')]
        .filter(
          h =>
            h.fields.kind === HOME_KIND &&
            wire.equal(readers.bytes(h.fields.household), home.id)
        )
        .map(h => wire.hex(h.id))
    );
    for (const c of ps.entities('share')) {
      if (
        !ours.has(wire.hex(readers.bytes(c.fields.head))) ||
        unsent.has(wire.hex(c.id))
      )
        continue;
      const k = shareKey(
        readers.bytes(c.fields.head),
        readers.str(c.fields.month)
      );
      const w = want.get(k);
      want.delete(k);
      if (!w) await put('share', c.id, 'delete', {});
      else {
        const diff = Object.fromEntries(
          Object.entries(w).filter(
            ([n, v]) =>
              n !== 'head' && n !== 'month' && !wire.same(c.fields[n], v)
          )
        );
        if (c.fields.amount_main !== undefined && w.amount_main === undefined)
          diff.amount_main = 0; // a field stays after a change sets it
        if (Object.keys(diff).length) await put('share', c.id, 'update', diff);
      }
    }
    const pending = new Set(
      this.db
        .selectObjects(
          "select entity_id, payload from outbox where workspace_id = ? and entity_type = 'share'",
          [ps.id]
        )
        .map(r => {
          const p = wire.decode(readers.bytes(r.payload));
          return p.head
            ? shareKey(readers.bytes(p.head), readers.str(p.month))
            : '';
        })
    );
    const currencyOf = new Map([...heads].map(([c, h]) => [wire.hex(h), c]));
    for (const [k, w] of want)
      if (!pending.has(k))
        await put(
          'share',
          fresh(
            'share',
            `share ${readers.str(w.month)} ${currencyOf.get(k.slice(0, 32))}`
          ),
          'create',
          w
        );
    if (!wrote && !failed) this.shared.set(home.hex, at);
    if (wrote)
      await this.sync(personal, 'after').catch(e => {
        if (!(e instanceof ApiError && e.code === 'offline')) throw e;
      });
  }

  /**
   * Open a closed account again.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the account.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  reopenAccount(hex: string, id: string): Promise<void> {
    return this.editAccount(hex, id, {closed: false});
  }

  /**
   * Delete an account.
   *
   * The account must have no entries (has_entries). Each household that uses
   * the account stops that use first, as when the account closes.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the account.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async deleteAccount(hex: string, id: string): Promise<void> {
    this.needOnline();
    if (hex === this.personalHex())
      for (const h of await this.sharing(id))
        if (h.uses) await this.setShared(h.id, id, {stopped: true});
    return this.write(hex, 'account', wire.fromHex(id), 'delete', {});
  }

  // --- entries: transfers, income, corrections, spends and refunds --------
  // A transfer has `from`, `to`, `date` and `note`. It also has `amount`
  // (in the units of `from`), and `amount_to` (in the units of `to`, when
  // the currencies differ).
  // Income has `account`, `amount`, `kind`, `whose`, `date` and `note`.
  // A correction has `account`, `amount` (with the sign as for a held
  // account), `date` and `note`. The only change to a correction is a delete.
  // A spend or a refund has `account`, `head`, `date` and `note`. It also has
  // `amount` (in the units of the account), and `amount_head` (in the units
  // of the head, when they differ).
  // IDs come in and go out as hex. Only spends and refunds work offline.

  /**
   * Add an entry.
   *
   * @param hex - The hex of the workspace.
   * @param type - The type of the entry.
   * @param fields - The fields of the entry.
   * @returns The hex of the new entry.
   * @throws ApiError ("offline") if the device is offline and the entry
   *   cannot be made offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async addEntry(
    hex: string,
    type: string,
    fields: wire.Fields
  ): Promise<string> {
    if (!OFFLINE.includes(type)) this.needOnline();
    const id = f.newId();
    const ws = await this.ws(hex);
    await this.write(
      hex,
      entryType(type),
      id,
      'create',
      this.withMain(ws, type, idsIn(fields))
    );
    return wire.hex(id);
  }

  /**
   * Change an entry.
   *
   * @param hex - The hex of the workspace.
   * @param type - The type of the entry.
   * @param id - The hex of the entry.
   * @param changes - The fields to change.
   * @throws ApiError ("offline") if the device is offline and the entry
   *   cannot change offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async editEntry(
    hex: string,
    type: string,
    id: string,
    changes: wire.Fields
  ): Promise<void> {
    if (!OFFLINE.includes(type)) this.needOnline();
    const ws = await this.ws(hex);
    const was = ws.entity(entryType(type), wire.fromHex(id))?.fields ?? null;
    return this.write(
      hex,
      entryType(type),
      wire.fromHex(id),
      'update',
      this.withMain(ws, type, idsIn(changes), was)
    );
  }

  /**
   * Delete an entry.
   *
   * @param hex - The hex of the workspace.
   * @param type - The type of the entry.
   * @param id - The hex of the entry.
   * @throws ApiError ("offline") if the device is offline and the entry
   *   cannot change offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  deleteEntry(hex: string, type: string, id: string): Promise<void> {
    if (!OFFLINE.includes(type)) this.needOnline();
    return this.write(hex, entryType(type), wire.fromHex(id), 'delete', {});
  }

  /**
   * Change a transfer into an EMI, for "This was an EMI" (10a).
   *
   * The engine records the EMI first, and then deletes the transfer. Thus
   * there is never a time with neither of them. If the delete fails, the EMI
   * stays, and the page of the transfer offers to delete the transfer again.
   *
   * @param hex - The hex of the workspace.
   * @param transferId - The hex of the transfer.
   * @param fields - The fields of the EMI.
   * @returns The hex of the EMI, and true if the engine deleted the transfer.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user add the
   *   EMI, or if the EMI is not correct.
   */
  async emiFromTransfer(
    hex: string,
    transferId: string,
    fields: wire.Fields
  ): Promise<{id: string; deleted: boolean}> {
    const id = await this.addEntry(hex, 'emi', fields);
    try {
      await this.deleteEntry(hex, 'transfer', transferId);
      return {id, deleted: true};
    } catch {
      return {id, deleted: false};
    }
  }

  // --- entries that repeat (build.md, Step 4, PR 3) -----------------------
  // The engine writes the first entry of a rule now. The server queues the
  // other entries QUEUE_DAYS ahead. On each sync, a device tops up the queue
  // if its member can add that kind of entry (16a). A rule that asks first
  // queues a `due` record (5a), not an entry.

  /**
   * Add a new rule, and the entry that it starts with.
   *
   * EMI rules ask first, and follow the schedule of the loan (7b).
   *
   * @param hex - The hex of the workspace.
   * @param r - The rule and its first entry.
   * @returns The hex of the new rule.
   * @throws ApiError ("offline") if the device is offline.
   * @throws ApiError if the sync fails for a cause other than offline.
   * @throws Refused if the role of the user does not let the user add the
   *   rule or the entry. Also if one of them is not correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async addRule(
    hex: string,
    r: {
      kind: string;
      entry: wire.Fields;
      every?: number;
      unit?: string;
      last_day?: boolean;
      weekends: string;
      ask: boolean;
      first: wire.Fields;
      follows?: string;
    }
  ): Promise<string> {
    this.needOnline();
    const ws = await this.ws(hex);
    const id = f.newId();
    const start =
      r.kind === 'emi' ? readers.str(r.first.due) : readers.str(r.first.date);
    const rule: wire.Fields = {
      kind: r.kind,
      entry: this.withMain(ws, r.kind, idsIn(r.entry)),
      start,
      weekends: r.weekends,
      ask: r.kind === 'emi' || r.ask,
      tz: zone(),
      ...(r.kind === 'emi'
        ? {}
        : {
            every: r.every!,
            unit: r.unit!,
            // The one test (review C.2.9).
            ...(r.last_day && lastDayOk(start, r.unit) ? {last_day: true} : {}),
          }),
      ...(r.follows ? {follows: wire.fromHex(r.follows)} : {}),
    };
    this.toOutbox(ws, 'rule', id, 'create', rule);
    this.toOutbox(
      ws,
      entryType(r.kind),
      f.occurrenceId(id, start, 'entry'),
      'create',
      {...this.withMain(ws, r.kind, idsIn(r.first)), rule: id, rule_due: start}
    );
    await this.sync(hex).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
    return wire.hex(id);
  }

  /**
   * Change a rule from now on (answer 1).
   *
   * This rule ends before `from`, and a new rule starts there. The new rule
   * points back to this rule.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the rule.
   * @param from - The date that the new rule starts on.
   * @param c - The changes.
   * @returns The hex of the new rule.
   * @throws Refused if the rule is gone. Also if the role of the user does
   *   not let the user make a change, or if a change is not correct.
   * @throws ApiError ("offline") if the device is offline.
   * @throws ApiError if the sync fails for a cause other than offline.
   * @throws Malformed if a field has an incorrect type.
   */
  async changeRule(
    hex: string,
    id: string,
    from: string,
    c: {
      entry?: wire.Fields;
      every?: number;
      unit?: string;
      last_day?: boolean;
      weekends?: string;
      ask?: boolean;
    }
  ): Promise<string> {
    this.needOnline();
    const ws = await this.ws(hex);
    const old = ws.entity('rule', wire.fromHex(id))?.fields;
    if (!old) throw new Refused('that rule is gone', 'no_rule');
    const nid = f.newId();
    const unit = c.unit ?? readers.optStr(old.unit);
    const lastDay =
      (c.last_day ?? old.last_day === true) && lastDayOk(from, unit);
    const rule: wire.Fields = {
      kind: old.kind,
      entry: this.withMain(
        ws,
        readers.str(old.kind),
        c.entry ? idsIn(c.entry) : wire.fields(old.entry)
      ), // review A.12
      start: from,
      weekends: c.weekends ?? old.weekends,
      ask: old.kind === 'emi' || (c.ask ?? old.ask === true),
      tz: zone(),
      follows: wire.fromHex(id),
      ...(old.kind === 'emi'
        ? {}
        : {
            every: c.every ?? old.every,
            unit: unit!,
            ...(lastDay ? {last_day: true} : {}),
          }),
    };
    // A rule from before version 24 can lack the amount in the main currency,
    // and the engine has no rate to make it (review B.1.3).
    const posts = wire.fields(rule.entry);
    const main = ws.record()?.currency;
    if (
      (old.kind === 'spend' || old.kind === 'refund') &&
      posts.account instanceof Uint8Array &&
      !posts.amount_main &&
      main &&
      this.accountCurrency(ws, posts.account) !== main
    )
      throw new Fault('two_currencies');
    if (!old.ends || readers.str(old.ends) > from)
      this.toOutbox(ws, 'rule', wire.fromHex(id), 'update', {ends: from});
    this.toOutbox(ws, 'rule', nid, 'create', rule);
    await this.sync(hex).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
    return wire.hex(nid);
  }

  /**
   * Change only one date of a rule (4a).
   *
   * The date can be skipped. Or, it can have other amounts, another day or
   * another note. A null change puts the date back as the rule has it.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the rule.
   * @param due - The due date.
   * @param change - The change for that date, or null.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the rule is gone. Also if the role of the user does
   *   not let the user make the change, or if the change is not correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async ruleOnce(
    hex: string,
    id: string,
    due: string,
    change: {skip: true} | {fields: wire.Fields} | null
  ): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const r = ws.entity('rule', wire.fromHex(id))?.fields;
    if (!r) throw new Refused('that rule is gone', 'no_rule');
    const once = wire.fieldsList(r.once ?? []).filter(o => o.due !== due);
    if (change)
      once.push({
        due,
        ...('skip' in change
          ? {skip: true}
          : {
              fields: this.withMain(
                ws,
                readers.str(r.kind),
                change.fields,
                wire.fields(r.entry, 'entry')
              ),
            }),
      }); // review A.12
    once.sort((a, b) => readers.str(a.due).localeCompare(readers.str(b.due)));
    await this.write(hex, 'rule', wire.fromHex(id), 'update', {once});
  }

  /**
   * Stop a rule from a day.
   *
   * Nothing on or after that day posts. The entries that the rule made
   * before stay.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the rule.
   * @param from - The first day that does not post.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async stopRule(hex: string, id: string, from = localDay()): Promise<void> {
    this.needOnline();
    const start = readers.optStr(
      (await this.open(hex)).entity('rule', wire.fromHex(id))?.fields.start
    );
    await this.write(hex, 'rule', wire.fromHex(id), 'update', {
      ends: start && start > from ? start : from,
    }); // a rule that did not start yet posts nothing
  }

  /**
   * Delete a rule.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the rule.
   * @throws ApiError ("offline") if the device is offline.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  deleteRule(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'rule', wire.fromHex(id), 'delete', {});
  }

  /**
   * Confirm an occurrence that waits (5a).
   *
   * The entry has what the rule posts for it, or what the person changed
   * first.
   *
   * @param hex - The hex of the workspace.
   * @param dueId - The hex of the `due` record.
   * @param fields - The fields of the entry.
   * @throws Refused if the `due` record or its rule is gone. Also if the role
   *   of the user does not let the user add the entry, or if the entry is not
   *   correct.
   * @throws Malformed if a field has an incorrect type.
   */
  async confirmDue(
    hex: string,
    dueId: string,
    fields: wire.Fields
  ): Promise<void> {
    const ws = await this.open(hex);
    const d = ws.entity('due', wire.fromHex(dueId))?.fields;
    const r = d && ws.entity('rule', readers.bytes(d.rule))?.fields;
    if (!d || !r) throw new Refused('that is gone', 'no_rule');
    const due = readers.str(d.rule_due);
    const extra: wire.Fields = r.kind === 'emi' ? {due} : {};
    await this.write(
      hex,
      entryType(readers.str(r.kind)),
      f.occurrenceId(readers.bytes(d.rule), due, 'entry'),
      'create',
      {
        ...this.withMain(ws, readers.str(r.kind), idsIn(fields)),
        ...extra,
        rule: d.rule,
        rule_due: due,
      }
    ); // review A.12
  }

  /**
   * Skip an occurrence that waits.
   *
   * @param hex - The hex of the workspace.
   * @param dueId - The hex of the `due` record.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  skipDue(hex: string, dueId: string): Promise<void> {
    return this.write(hex, 'due', wire.fromHex(dueId), 'update', {
      skipped: true,
    });
  }

  /**
   * Get what a rule posts on a due date.
   *
   * This uses the function in repeat.ts, which the content rules also use
   * (review A.4).
   *
   * @param r - The fields of the rule.
   * @param due - The due date.
   * @returns The fields of the entry.
   */
  private ruleEntry(r: wire.Fields, due: string): wire.Fields {
    return ruleEntry(r, due);
  }

  /**
   * Get the loan of a rule.
   *
   * This uses the function in repeat.ts, which the content rules also use
   * (review A.4).
   *
   * @param ws - The workspace.
   * @param r - The fields of the rule.
   * @returns The loan, or null if the rule has no usable loan.
   */
  private ruleLoan(ws: Workspace, r: wire.Fields): Loan | null {
    return ruleLoan(r, id => ws.entity('account', id));
  }

  /**
   * Get the state of each date of a rule, from `from` to `to`.
   *
   * A date is made (its entry or its record that waits exists), skipped, or
   * still to come.
   *
   * @param ws - The workspace.
   * @param id - The ID of the rule.
   * @param r - The fields of the rule.
   * @param from - The first date.
   * @param to - The last date.
   * @returns The dates and their states. The list is empty for an EMI rule
   *   that has no loan.
   * @throws Malformed if a field has an incorrect type.
   */
  private ruleDates(
    ws: Workspace,
    id: Bytes,
    r: wire.Fields,
    from: string,
    to: string
  ): Array<{
    due: string;
    day: string;
    state: 'made' | 'waiting' | 'skipped' | 'next';
    entry: string | null;
  }> {
    const loan = this.ruleLoan(ws, r);
    if (r.kind === 'emi' && !loan) return [];
    const type = entryType(readers.str(r.kind));
    return dates(datesOf(r), from, to, loan).map(due => {
      const eid = f.occurrenceId(id, due, 'entry');
      const once = onceFor(r, due);
      const day = ruleDay(r, due);
      if (
        ws.existing(type, eid).exists ||
        (loan &&
          ws.context().emiFor(readers.bytes(wire.fields(r.entry).loan), due))
      )
        return {due, day, state: 'made' as const, entry: wire.hex(eid)};
      if (once?.skip) return {due, day, state: 'skipped' as const, entry: null};
      const d =
        r.ask === true
          ? ws.entity('due', f.occurrenceId(id, due, 'due'))
          : null;
      if (d)
        return {
          due,
          day,
          state: d.fields.skipped ? ('skipped' as const) : ('waiting' as const),
          entry: null,
        };
      return {due, day, state: 'next' as const, entry: null};
    });
  }

  /**
   * Top up the queue of the rules on each sync (16a).
   *
   * The engine queues what is due in the next QUEUE_DAYS, if the queue does
   * not have it since the last change to the rule. It removes the queued
   * items that are out of date, where this member can. If a date went by and
   * nothing was made, the engine writes it now if it still can. If not, the
   * date stops its rule, and the engine tells the cause (8b). Failures here
   * never delay the sync.
   *
   * @param ws - The workspace.
   * @returns True if all the steps worked.
   * @throws ApiError if the session ended.
   * @throws Malformed if a field has an incorrect type.
   */
  protected async topUpRules(ws: Workspace): Promise<boolean> {
    if (!this.online) return false;
    if (!ws.entities('rule').length) return true;
    // False when a step failed. Then the next sync runs it again (review N3).
    let complete = true;
    const me = this.me();
    const now = Date.now();
    // Use UTC, so that devices in different time zones agree on the last day
    // in the queue (review A.19).
    const horizon = queueDay(now);
    const back = queueDay(now, -QUEUE_DAYS);
    let queued: Array<{
      entity: string;
      seen: number;
      change: Bytes;
      author: string;
      release: number;
    }>;
    try {
      const list = await this.get(`workspaces/${uuid(ws.id)}/queue/list`);
      queued = readers.listOf(list.items, readers.rec, 'items').map(x => ({
        entity: wire.hex(wire.b64d(readers.str(x.entity_id, 'entity_id'))),
        seen: readers.num(x.seen_seq, 'seen_seq'),
        change: wire.b64d(readers.str(x.change_id, 'change_id')),
        author: wire.hex(wire.b64d(readers.str(x.author, 'author'))),
        release: readers.num(x.release_at, 'release_at'),
      }));
    } catch (e) {
      if (e instanceof ApiError && !e.endsSession) return false;
      throw e;
    }
    // Group the queue by item, so that there is no scan of the queue for each
    // date (review C.4.1).
    const byEntity = new Map<string, typeof queued>();
    for (const q of queued) {
      // Add to the list in place, not a new copy each time (review C.4.11).
      const list = byEntity.get(q.entity);
      if (list) list.push(q);
      else byEntity.set(q.entity, [q]);
    }
    const fresh: Array<{p: Pending; at: number; alerts: Bytes[]}> = [];
    // The queued copies that are still as their rule makes them.
    const keep = new Set<string>();
    const earner = rules.isEarner(ws.state, this.userHex);
    let wrote = false;
    for (const {id, fields: r} of ws.entities('rule')) {
      if (
        !rules.may(
          ws.state,
          this.userHex,
          entryType(readers.str(r.kind)),
          'create'
        )
      )
        continue;
      const lastSeq = ws.applied('rule', id).at(-1)?.seq ?? 0;
      const from = readers.str(r.start) > back ? readers.str(r.start) : back;
      for (const d of this.ruleDates(ws, id, r, from, horizon)) {
        if (d.state !== 'next') continue;
        const ask = r.ask === true;
        const type = ask ? 'due' : entryType(readers.str(r.kind));
        const eid = f.occurrenceId(id, d.due, ask ? 'due' : 'entry');
        const fields: wire.Fields = ask
          ? {rule: id, rule_due: d.due}
          : {...this.ruleEntry(r, d.due), rule: id, rule_due: d.due};
        const at = releaseAt(d.day, readers.str(r.tz));
        // If the queue still lists a copy 2 hours after its release, the
        // server will not release it. Thus the engine withdraws it, and
        // writes it here (review A.18).
        const good = (byEntity.get(wire.hex(eid)) ?? []).find(
          q => q.seen >= lastSeq && q.release >= now - STALE_QUEUE_MS
        );
        if (good) {
          keep.add(wire.hex(good.change));
          continue;
        }
        const problem = contentProblem(
          ws.hex,
          type,
          wire.hex(eid),
          'create',
          fields,
          ws.existing(type, eid),
          RULES_VERSION,
          ws.context(me.userId)
        );
        if (at < now - STALE_QUEUE_MS) {
          // The date went by, and nothing was made for it.
          if (!problem) this.toOutbox(ws, type, eid, 'create', fields);
          else
            this.toOutbox(ws, 'rule', id, 'update', {
              ends: d.due,
              failed: {due: d.due, code: problem},
            });
          wrote = true;
          if (problem) break;
          continue;
        }
        // It can be correct by its day (for example, if an account opens
        // later). If not, it stops the rule on that day.
        if (problem) continue;
        const p: Pending = {
          id: 0,
          change_id: f.newChangeId(),
          entity_type: type,
          entity_id: eid,
          action: 'create',
          payload: wire.encode(fields),
          seen_seq: ws.appliedSeq,
          epoch: ws.state.epoch,
          client_time: now,
        };
        fresh.push({
          p,
          at,
          alerts: ask ? [] : this.queuedAlerts(ws, type, fields),
        });
      }
    }
    // The other queued items are out of date, or they are duplicates. An item
    // is out of date if a user changed, skipped, stopped or deleted its rule
    // since. Withdraw these items where this member can.
    const stale = queued
      .filter(
        q =>
          !keep.has(wire.hex(q.change)) && (earner || q.author === this.userHex)
      )
      .map(q => q.change);
    if (stale.length) {
      await this.post(`workspaces/${uuid(ws.id)}/queue/withdraw`, {
        change_ids: stale.map(uuid),
      }).catch(() => {
        complete = false;
      }); // their notifications go too
    }
    for (let i = 0; i < fresh.length; i += 100) {
      const batch = fresh.slice(i, i + 100);
      try {
        await this.post(`workspaces/${uuid(ws.id)}/queue`, {
          items: batch.map(x => ({
            entry: ws.change(me, x.p, null),
            release_at: x.at,
          })),
        });
      } catch (e) {
        // The change IDs are new for each batch, and the server adds a batch
        // in one transaction. Thus "duplicate" tells that an earlier try of
        // this batch got in, with no response in time (review B.1.10).
        const inQueue = e instanceof ApiError && e.code === 'duplicate';
        // The queue is full (too_many_queued), or the server refused the
        // batch. The next sync tries again.
        if (!inQueue && e instanceof ApiError && !e.endsSession) {
          complete = false;
          break;
        }
        if (!inQueue) throw e;
      }
      const failed: Bytes[] = [];
      for (const x of batch) {
        if (
          x.alerts.length &&
          !(await this.sendAlerts(
            ws,
            x.alerts.map(to => ({
              to,
              what: {
                workspace: ws.id,
                type: x.p.entity_type,
                action: 'create',
                entity: x.p.entity_id,
              },
            })),
            x.at,
            x.p.change_id
          ))
        )
          failed.push(x.p.change_id);
      }
      if (failed.length) {
        complete = false;
        // Withdraw them, so that the next sync queues them again with their
        // notifications (review A.25).
        await this.post(`workspaces/${uuid(ws.id)}/queue/withdraw`, {
          change_ids: failed.map(uuid),
        }).catch(() => {});
        break;
      }
    }
    // Push in the job of the workspace, so that a sync never sends the same
    // rows at the same time.
    if (wrote) await this.coalesce(ws.hex, () => this.push(ws));
    return complete;
  }

  /**
   * Find who gets a notification about an occurrence on its day (9a).
   *
   * These are the owners of the accounts of members that the occurrence
   * uses, other than you.
   *
   * @param ws - The workspace.
   * @param type - The type of the entry.
   * @param x - The fields of the entry.
   * @returns The IDs of the owners.
   * @throws Malformed if a field has an incorrect type.
   */
  private queuedAlerts(ws: Workspace, type: string, x: wire.Fields): Bytes[] {
    if (ws.state.kind !== 'household' || !MEMBER_ACCOUNT_TYPES.includes(type))
      return [];
    const ctx = ws.context();
    const owners = new Set<string>();
    for (const a of type === 'transfer' ? [x.from, x.to] : [x.account]) {
      const m = ctx.member(readers.bytes(a));
      if (m && wire.hex(m.owner) !== this.userHex)
        owners.add(wire.hex(m.owner));
    }
    return [...owners].map(wire.fromHex);
  }

  /**
   * List the rules for "Repeating" (More).
   *
   * The list has each rule that no other rule continues from, with its next
   * date. The rule with the earliest next date is first. A rule with no next
   * date is last.
   *
   * @param hex - The hex of the workspace.
   * @param today - The date of today.
   * @returns The rules, and if this user can add a rule.
   */
  async repeating(hex: string, today = localDay()): Promise<RepeatingView> {
    const ws = await this.open(hex);
    const all = ws.entities('rule');
    const followed = new Set(
      all
        .filter(r => r.fields.follows)
        .map(r => wire.hex(readers.bytes(r.fields.follows)))
    );
    const list = all
      .filter(r => !followed.has(wire.hex(r.id)))
      .map(({id, fields: r}) => {
        // Look one month ahead first. Look more only if there is no next
        // date in that month. Then a daily rule does not need to calculate
        // 400 dates (review C.4.10).
        /**
         * Find the first date to come in a number of days from today.
         *
         * @param days - The number of days.
         * @returns The date, or undefined if there is none.
         */
        const within = (days: number) =>
          this.ruleDates(
            ws,
            id,
            r,
            today,
            localDay(new Date(Date.now() + days * 86_400_000))
          ).find(d => d.state !== 'made' && d.state !== 'skipped');
        const next = within(35) ?? within(400);
        return {...this.ruleSummary(ws, id, r), next: next?.day ?? null};
      });
    return {
      rules: list.toSorted((a, b) =>
        (a.next ?? '~').localeCompare(b.next ?? '~')
      ),
      may: rules.may(ws.state, this.userHex, 'rule', 'create'),
    };
  }

  /**
   * Make the summary of a rule for the screens.
   *
   * @param ws - The workspace.
   * @param id - The ID of the rule.
   * @param r - The fields of the rule.
   * @returns The summary.
   * @throws Malformed if a field has an incorrect type.
   */
  protected ruleSummary(ws: Workspace, id: Bytes, r: wire.Fields): RuleSummary {
    const e = wire.fields(r.entry, 'entry');
    const str = readers.optStr;
    const num = readers.optNum;
    const failed = r.failed === undefined ? undefined : wire.fields(r.failed);
    /**
     * Get the name of an account, if the value is the ID of an account.
     *
     * @param a - The value.
     * @returns The name, or null.
     */
    const acct = (a: unknown) =>
      a instanceof Uint8Array ? this.accountName(ws, a) : null;
    const head =
      e.head instanceof Uint8Array
        ? (readers.optStr(ws.entity('head', e.head)?.fields.name) ?? null)
        : null;
    const account = ws.entity(
      'account',
      readers.bytes(e.account ?? e.from ?? e.loan)
    )?.fields;
    return {
      id: wire.hex(id),
      kind: readers.str(r.kind, 'kind'),
      every: num(r.every, 'every') ?? null,
      unit: str(r.unit, 'unit') ?? null,
      last_day: r.last_day === true,
      weekends: weekendsOf(r.weekends),
      ask: r.ask === true,
      start: readers.str(r.start, 'start'),
      ends: str(r.ends, 'ends') ?? null,
      failed: failed
        ? {
            due: readers.str(failed.due, 'failed.due'),
            code: readers.str(failed.code, 'failed.code'),
          }
        : null,
      note: str(e.note, 'note') ?? null,
      head,
      account: acct(e.account ?? e.from),
      to: acct(e.to),
      loan: acct(e.loan),
      amount: num(e.amount, 'amount') ?? null,
      currency: str(account?.currency, 'currency') ?? null,
      minor: num(account?.minor, 'minor') ?? null,
      entry: entryOut(e),
    };
  }

  /**
   * Get the data for the page of a rule.
   *
   * The page shows the rule, and the dates to come, which the user can
   * change or skip. It also shows what the rule made, and the rules before
   * it.
   *
   * @param hex - The hex of the workspace.
   * @param id - The hex of the rule.
   * @param today - The date of today.
   * @returns The data for the page, or null if there is no such rule.
   * @throws Malformed if a field has an incorrect type.
   */
  async rulePage(
    hex: string,
    id: string,
    today = localDay()
  ): Promise<RulePage> {
    const ws = await this.open(hex);
    const rid = wire.fromHex(id);
    const rec = ws.entity('rule', rid);
    if (!rec) return null;
    const r = rec.fields;
    const chain: Bytes[] = [rid];
    for (
      let p = readers.optBytes(r.follows);
      p && chain.length < 100;
      p = readers.optBytes(ws.entity('rule', p)?.fields.follows)
    )
      chain.push(p);
    const coming = rec.deleted
      ? []
      : this.ruleDates(ws, rid, r, today, queueDay(Date.now()))
          .filter(d => d.state !== 'made')
          .map(d => ({
            ...d,
            entry: entryOut(this.ruleEntry(r, d.due)),
            once: !!onceFor(r, d.due),
          }));
    const made = ws
      .liveEntries()
      .filter(
        e =>
          e.fields.rule instanceof Uint8Array &&
          chain.some(c => wire.equal(c, readers.bytes(e.fields.rule)))
      )
      .toSorted((a, b) =>
        readers.str(b.fields.date).localeCompare(readers.str(a.fields.date))
      )
      .slice(0, 24)
      .map(e => ({
        id: wire.hex(e.id),
        type: e.type,
        date: readers.str(e.fields.date, 'date'),
        amount: readers.optNum(e.fields.amount, 'amount'),
      }));
    const creator = ws.creator('rule', rid);
    return {
      ...this.ruleSummary(ws, rid, r),
      deleted: rec.deleted,
      coming,
      made,
      by: creator
        ? (readers.optStr(ws.entity('profile', creator.author)?.fields.name) ??
          'A member')
        : null,
      before: chain.slice(1).map(c => ({
        id: wire.hex(c),
        start: readers.optStr(ws.entity('rule', c)?.fields.start) ?? null,
      })),
      may:
        !rec.deleted &&
        rules.may(
          ws.state,
          this.userHex,
          entryType(readers.str(r.kind)),
          'create'
        ),
      today,
    };
  }

  /**
   * List the occurrences that wait for a yes (5a), for the top of the Log.
   *
   * The list is the oldest first, and tells what each occurrence posts.
   *
   * @param hex - The hex of the workspace.
   * @returns The occurrences.
   * @throws Malformed if a field has an incorrect type.
   */
  async waitingDues(hex: string): Promise<WaitingDue[]> {
    const ws = await this.open(hex);
    // Find the latest entry of each rule in one pass, not with a sort for each
    // due date (review C.4.14).
    const latest = new Map<string, wire.Fields>();
    for (const e of ws.liveEntries()) {
      if (!(e.fields.rule instanceof Uint8Array)) continue;
      const k = wire.hex(e.fields.rule);
      if (
        !latest.has(k) ||
        readers.str(latest.get(k)!.date) < readers.str(e.fields.date)
      )
        latest.set(k, e.fields);
    }
    return ws
      .entities('due')
      .filter(d => !d.fields.skipped)
      .flatMap(({id, fields: d}) => {
        const r = ws.entity('rule', readers.bytes(d.rule));
        const due = readers.str(d.rule_due);
        if (
          !r ||
          r.deleted ||
          ws.existing(
            entryType(readers.str(r.fields.kind)),
            f.occurrenceId(readers.bytes(d.rule), due, 'entry')
          ).exists
        )
          return [];
        if (
          r.fields.kind === 'emi' &&
          ws
            .context()
            .emiFor(readers.bytes(wire.fields(r.fields.entry).loan), due)
        )
          return [];
        const last = latest.get(wire.hex(readers.bytes(d.rule)));
        return [
          {
            id: wire.hex(id),
            due,
            rule: this.ruleSummary(ws, readers.bytes(d.rule), r.fields),
            entry: entryOut({
              ...this.ruleEntry(r.fields, due),
              ...(last?.amount !== undefined ? {amount: last.amount} : {}),
            }),
            may: rules.may(
              ws.state,
              this.userHex,
              entryType(readers.str(r.fields.kind)),
              'create'
            ),
          },
        ];
      })
      .toSorted((a, b) => readers.str(a.due).localeCompare(readers.str(b.due)));
  }

  // --- reminders (build.md, Step 4, PR 4) ---------------------------------
  // Your own devices write your own reminders on each sync, 60 days ahead
  // (2b). The reminders are sealed to you (1a). They do not contain words.
  // Thus the device that opens a reminder writes the words from its copy, as
  // the data is at that time (3a).

  /**
   * Get your reminder time, and the kinds of reminders that you turned off.
   *
   * The record of your personal workspace keeps them (4a), so they are the
   * same on each device.
   *
   * @returns The time, and the kinds that are off.
   * @throws Malformed if a field has an incorrect type.
   */
  async reminderPrefs(): Promise<{at: string; off: string[]}> {
    const ps = this.personalHex();
    const w = ps ? (await this.open(ps)).record() : undefined;
    return {
      at: readers.optStr(w?.remind_at) ?? REMIND_AT,
      off: readers.listOf(w?.remind_off ?? [], readers.str),
    };
  }

  /**
   * Set your reminder time, or the kinds of reminders that are off.
   *
   * @param p - The new time, the kinds that are off, or the two.
   * @throws Error if there is no personal workspace.
   * @throws Refused if the role of the user does not let the user make the
   *   change, or if the change is not correct.
   */
  async setReminderPrefs(p: {at?: string; off?: string[]}): Promise<void> {
    const ps = this.personalHex();
    if (!ps) throw new Fault('no_personal');
    const ws = await this.open(ps);
    const fields: wire.Fields = {
      ...(p.at ? {remind_at: p.at} : {}),
      ...(p.off ? {remind_off: p.off} : {}),
    };
    await this.write(
      ps,
      'workspace',
      ws.id,
      ws.existing('workspace', ws.id).exists ? 'update' : 'create',
      fields
    );
  }

  /**
   * Find the reminders that you must get from this workspace in the next 60
   * days.
   *
   * An occurrence that waits for a yes gets a reminder on its day. Each
   * entry that posts without a yes gets a reminder on the day before. An EMI
   * that no rule pays gets a reminder 3 days before and one on the day (6a:
   * in Home, only earners get them).
   *
   * @param ws - The workspace.
   * @param prefs - Your reminder time, the kinds that are off, and the
   *   settings for the export reminders.
   * @param now - The time now, in milliseconds.
   * @returns The reminders, with their IDs and the times to send them.
   * @throws Malformed if a field has an incorrect type.
   */
  private wantedReminders(
    ws: Workspace,
    prefs: {at: string; off: string[]; exportRemind?: wire.Fields[]},
    now = Date.now()
  ): Array<{id: string; sendAt: number; data: ReminderData}> {
    const today = localDay(new Date(now));
    const horizon = queueDay(now);
    const home = ws.state.kind === 'household';
    const out: Array<{id: string; sendAt: number; data: ReminderData}> = [];
    /**
     * Add a reminder, unless its kind is off or its due date went by.
     *
     * @param kind - The kind of reminder.
     * @param entity - The ID of the item that the reminder is about.
     * @param due - The due date.
     * @param day - The day to send the reminder.
     * @param when - "day" or "before", or a snooze.
     */
    const add = (
      kind: string,
      entity: Bytes,
      due: string,
      day: string,
      when: string
    ) => {
      if (prefs.off.includes(kind) || due < today) return;
      const at = localTime(day, prefs.at);
      const id = uuid(
        wire.blake2b(
          wire.concat(
            ws.id,
            entity,
            new TextEncoder().encode(`${kind}:${due}:${when}`)
          ),
          null,
          16
        )
      );
      out.push({
        id,
        sendAt: Math.max(at, now),
        data: {kind, ref: wire.hex(entity), due, when},
      }); // a reminder past its time goes immediately (7b)
    };
    const creators = ws.creators('rule');
    for (const {id, fields: r} of ws.entities('rule')) {
      if (
        home &&
        (wire.hex(creators.get(wire.hex(id))?.author ?? new Uint8Array()) !==
          this.userHex ||
          !rules.isMember(ws.state, this.userHex))
      )
        continue; // 18a
      for (const d of this.ruleDates(ws, id, r, today, horizon)) {
        if (d.state === 'made' || d.state === 'skipped') continue;
        if (r.ask === true) add('waiting', id, d.due, d.day, 'day');
        else add('day_before', id, d.due, prevDay(d.day), 'before');
      }
    }
    if (!home || rules.isEarner(ws.state, this.userHex)) {
      // A rule that ended still pays before its end (review A.26).
      const paidByRule = ws
        .entities('rule')
        .filter(r => r.fields.kind === 'emi');
      for (const {id, fields: a} of ws.entities('account')) {
        if (
          !LOAN_TYPES.includes(readers.str(a.type)) ||
          a.closed === true ||
          !(Array.isArray(a.terms) && a.terms.length)
        )
          continue;
        const ctx = ws.context();
        for (const row of plan(readLoan(a))) {
          if (
            row.date < today ||
            row.date > horizon ||
            ctx.emiFor(id, row.date)
          )
            continue;
          if (
            paidByRule.some(
              r =>
                wire.equal(
                  readers.bytes(wire.fields(r.fields.entry).loan),
                  id
                ) &&
                row.date >= readers.str(r.fields.start) &&
                (!r.fields.ends || row.date < readers.str(r.fields.ends))
            )
          )
            continue;
          add('emi', id, row.date, addDays(row.date, -3), 'before');
          add('emi', id, row.date, row.date, 'day');
        }
      }
    }
    // The export of the month (12a, 8a). The reminder goes on the first day of
    // each month at your time, to the earners of the workspace. In your
    // personal workspace, it goes to you. It does not go if it is off for
    // this workspace, or if the export is done. A snooze sends it at the time
    // of the snooze, until the next month comes.
    const mine = wire
      .fieldsList(prefs.exportRemind ?? [])
      .find(x => wire.equal(readers.bytes(x.workspace), ws.id));
    if (
      this.exportReminded(
        ws,
        mine?.off === true || prefs.off.includes('export')
      )
    ) {
      const day = monthDays(ws.record());
      /**
       * Tell if a member did the export since the start of a month.
       *
       * @param start - The first day of the month.
       * @returns True if the export is done.
       */
      const done = (start: string) => exportedSince(ws, start);
      const cur = monthStart(today, day);
      const until = readers.optNum(mine?.until);
      if (
        until &&
        until > now &&
        localDay(new Date(until)) < nextStart(cur, day) &&
        !done(cur)
      ) {
        const id = uuid(
          wire.blake2b(
            wire.concat(
              ws.id,
              new TextEncoder().encode(`export:${cur}:${until}`)
            ),
            null,
            16
          )
        );
        out.push({
          id,
          sendAt: until,
          data: {
            kind: 'export',
            ref: wire.hex(ws.id),
            due: cur,
            when: `snooze:${until}`,
          },
        });
      }
      for (let s = nextStart(cur, day); s <= horizon; s = nextStart(s, day))
        if (!done(s)) add('export', ws.id, s, s, 'day');
    }
    // The statement of a card, until it is paid. The reminder goes 3 days
    // before and on its due day. In Home, it goes to each member who can pay
    // it (5b).
    if (!home || rules.may(ws.state, this.userHex, 'transfer', 'create')) {
      const live = ws.liveEntries();
      for (const {id, fields: a} of ws.entities('account')) {
        if (
          a.type !== 'card' ||
          a.statement_day === undefined ||
          a.closed === true
        )
          continue;
        const c = this.cardStatus(ws, id, a, live, today);
        if (!c.left || c.due > horizon) continue;
        add('card', id, c.due, addDays(c.due, -3), 'before');
        add('card', id, c.due, c.due, 'day');
      }
    }
    return out;
  }

  /**
   * Send and withdraw your reminders on each sync.
   *
   * The engine sends new reminders and reminders that moved. It withdraws
   * the reminders that are no longer due. Each reminder whose time came also
   * goes into Notifications (8a). Failures here never delay the sync.
   *
   * @param ws - The workspace.
   * @returns True if all the steps worked.
   * @throws ApiError if the session ended.
   * @throws Malformed if a column has an incorrect type.
   */
  protected async topUpReminders(ws: Workspace): Promise<boolean> {
    if (!this.online) return false;
    let complete = true;
    const me = this.me();
    const cert = [...ws.state.devices.values()]
      .filter(d => d.userId === this.userHex && !d.revoked)
      .at(-1);
    if (!cert) return true;
    const now = Date.now();
    const ps = this.personalHex();
    const exportRemind = wire.fieldsList(
      ps ? ((await this.open(ps)).record()?.export_remind ?? []) : [],
      'export_remind'
    );
    const wanted = this.wantedReminders(
      ws,
      {...(await this.reminderPrefs()), exportRemind},
      now
    );
    const had = new Map(
      this.db
        .selectObjects(
          'select id, send_at, data from reminders_sent where workspace_id = ?',
          [ws.id]
        )
        .map(r => [readers.str(r.id), r])
    );
    const fresh = wanted.filter(
      w =>
        had.get(w.id)?.send_at !== w.sendAt &&
        !(had.has(w.id) && readers.num(had.get(w.id)!.send_at) <= now)
    );
    const keep = new Set(wanted.map(w => w.id));
    const stale = [...had.values()]
      .filter(r => !keep.has(readers.str(r.id)) && readers.num(r.send_at) > now)
      .map(r => readers.str(r.id));
    try {
      if (stale.length) {
        await this.post('reminders/withdraw', {ids: stale});
        // Delete the rows only after the server withdraws the reminders. If
        // the withdraw fails, the next sync tries again (review A.22).
        this.db.exec({
          sql: `delete from reminders_sent where id in (${stale.map(() => '?').join(',')})`,
          bind: stale,
        });
      }
      for (let i = 0; i < fresh.length; i += 100) {
        const batch = fresh.slice(i, i + 100);
        const reminders = batch.map(w => {
          const what = {
            workspace: ws.id,
            type: 'remind',
            action: `${w.data.kind}:${w.data.due}:${w.data.when}`,
            entity: wire.fromHex(w.data.ref),
          };
          const sealed = f.sealAlert(
            what,
            me.userId,
            me.userId,
            w.sendAt,
            me.identitySk,
            cert.notifyPk
          );
          return {
            id: w.id,
            workspace_id: uuid(ws.id),
            recipient: uuid(me.userId),
            sealed: wire.b64e(sealed),
            send_at: w.sendAt,
          };
        });
        await this.post('reminders', {reminders});
        this.db.exec('begin');
        for (const w of batch)
          this.db.exec({
            sql: 'insert or replace into reminders_sent (id, workspace_id, send_at, data) values (?, ?, ?, ?)',
            bind: [w.id, ws.id, w.sendAt, JSON.stringify(w.data)],
          });
        this.db.exec('commit');
      }
    } catch (e) {
      if (!(e instanceof ApiError) || e.endsSession) throw e;
      complete = false;
    }
    for (const r of this.db.selectObjects(
      'select id, send_at, data from reminders_sent where workspace_id = ? and send_at <= ?',
      [ws.id, now]
    )) {
      this.notify(
        `reminder:${readers.str(r.id)}`,
        'reminder',
        ws.id,
        readers.num(r.send_at),
        readReminderData(JSON.parse(readers.str(r.data)))
      );
    }
    this.db.exec({
      sql: 'delete from reminders_sent where workspace_id = ? and send_at < ?',
      bind: [ws.id, now - 7 * 86_400_000],
    }); // the reminders that went a long time ago
    return complete;
  }

  /**
   * Write the words of a reminder from the copy on this device, as the copy
   * is now (3a).
   *
   * Examples are "Rent ₹42,000.00 posts tomorrow", "Electricity is waiting
   * for your yes" and "Car loan's EMI of ₹15,000.00 is due in 3 days". The
   * words can also tell that the entry is already recorded.
   *
   * @param ws - The workspace.
   * @param d - The data of the reminder.
   * @param today - The date of today.
   * @returns The words, and the path that the reminder opens.
   * @throws Malformed if a field has an incorrect type.
   */
  protected reminderText(
    ws: Workspace,
    d: ReminderData,
    today = localDay()
  ): {text: string; path: string} {
    /**
     * Tell a day in relation to today, for example "tomorrow" or
     * "in 3 days".
     *
     * @param day - The date.
     * @returns The words for the day.
     */
    const rel = (day: string) => {
      const n = daysBetween(today, day);
      return n === 0
        ? 'today'
        : n === 1
          ? 'tomorrow'
          : n > 1
            ? `in ${n} days`
            : `on ${day}`;
    };
    const id = wire.fromHex(d.ref);
    if (d.kind === 'card') {
      // "Credit card is due in 3 days: ₹23,450.00, minimum ₹1,200.00" (11a),
      // or that the card is paid
      const a = ws.entity('account', id);
      const name = readers.optStr(a?.fields.name) ?? 'A card';
      if (!a || a.deleted || a.fields.statement_day === undefined)
        return {text: `${name}: no longer has a due date`, path: '/books'};
      // Keep the status until something changes, because Notifications asks
      // again for each reminder row (review C.4.8).
      const k = `${ws.hex}|${d.ref}|${today}|${ws.version}`;
      if (this.cardKept?.k !== k)
        this.cardKept = {
          k,
          c: this.cardStatus(ws, id, a.fields, this.liveOnce(ws), today),
        };
      const c = this.cardKept.c;
      /**
       * Format an amount in the currency of the card.
       *
       * @param n - The amount, in the smallest unit of the currency.
       * @returns The formatted amount.
       * @throws Malformed if a field has an incorrect type.
       */
      const money = (n: number) =>
        formatAmount(
          n,
          readers.str(a.fields.currency),
          readers.num(a.fields.minor)
        );
      // There is a later statement since.
      if (c.due !== d.due)
        return {text: `${name} was due ${d.due}`, path: `/books/${d.ref}`};
      if (!c.left) return {text: `${name}: paid`, path: `/books/${d.ref}`};
      return {
        text: `${name} is due ${rel(d.due)}: ${money(c.left)}${c.minimum ? `, minimum ${money(c.minimum)}` : ''}`,
        path: `/books/${d.ref}`,
      };
    }
    if (d.kind === 'export') {
      // "Export Home: January started. Last export 1 Dec" (12a),
      // or that the export is done
      const name = readers.optStr(ws.record()?.name) ?? 'your data';
      const xs = ws
        .entities('export')
        .map(x => readers.str(x.fields.day))
        .toSorted();
      if (exportedSince(ws, d.due))
        return {
          text: `${name === 'your data' ? 'Your data' : name}: exported this month`,
          path: '/settings/backups',
        };
      const month = monthLong(d.due);
      return {
        text: `Export ${name}: ${month} started${xs.length ? `. Last export ${shortDay(xs.at(-1)!)}` : ''}`,
        path: '/settings/export',
      };
    }
    if (d.kind === 'emi') {
      const a = ws.entity('account', id)?.fields;
      const name = readers.optStr(a?.name) ?? 'A loan';
      if (!a || ws.context().emiFor(id, d.due))
        return {
          text: `${name}'s EMI due ${d.due}: recorded`,
          path: `/books/${d.ref}`,
        };
      const row = plan(readLoan(a)).find(x => x.date === d.due);
      const amount = row
        ? ` of ${formatAmount(row.emi, readers.str(a.currency), readers.num(a.minor))}`
        : '';
      return {
        text: `${name}'s EMI${amount} is due ${rel(d.due)}`,
        path: `/books/${d.ref}`,
      };
    }
    const rec = ws.entity('rule', id);
    const s = rec ? this.ruleSummary(ws, id, rec.fields) : null;
    const name = s
      ? readers.str(s.note ?? s.head ?? s.account ?? 'A repeating entry')
      : 'A repeating entry';
    const path = d.kind === 'waiting' ? '/' : `/repeating/${d.ref}`;
    if (!rec || rec.deleted)
      return {text: `${name}: no longer repeats`, path: '/repeating'};
    const day = this.ruleDates(ws, id, rec.fields, d.due, d.due).find(
      x => x.due === d.due
    );
    if (!day) return {text: `${name}: no longer due ${d.due}`, path};
    if (day.state === 'made') return {text: `${name}: recorded`, path};
    if (day.state === 'skipped')
      return {text: `${name}: skipped this time`, path};
    if (d.kind === 'waiting') return {text: `${name} waits for your yes`, path};
    const e = this.ruleEntry(rec.fields, d.due);
    const amount =
      typeof e.amount === 'number' && s?.currency
        ? ` ${formatAmount(e.amount, readers.str(s.currency), readers.num(s.minor))}`
        : '';
    return {text: `${name}${amount} posts ${rel(day.day)}`, path};
  }

  /**
   * Get the reminders that this device sent for a workspace.
   *
   * The list starts with the first reminder to send. Settings and the tests
   * use this list.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The reminders, each with its ID, its time, its data and its text.
   */
  async upcomingReminders(hex: string): Promise<UpcomingReminder[]> {
    const ws = await this.open(hex);
    return this.db
      .selectObjects(
        'select id, send_at, data from reminders_sent where workspace_id = ? order by send_at',
        [ws.id]
      )
      .map(r => {
        const d = readReminderData(JSON.parse(readers.str(r.data)));
        return {
          id: readers.str(r.id, 'id'),
          sendAt: readers.num(r.send_at, 'send_at'),
          ...d,
          ...this.reminderText(ws, d),
        };
      });
  }

  // --- import (build.md, PR 7) -----------------------------------------------
  // The screens on the device read the file. This part gives the data that
  // the check needs. It also saves, resumes and undoes an import.

  /**
   * Get the data that the Import screen and the check use.
   *
   * The data has these parts:
   * - The accounts that the import can go into. Each account has the columns
   *   that tell how to read the files of its bank.
   * - The entries that are already recorded, for duplicates and pairs. Each
   *   amount has a sign and an account. An entry is `waiting` if it is an
   *   imported spend or income that no person changed.
   * - The budget heads.
   * - The last budget head of each note.
   * - The changes that this member can record.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns An object with `accounts`, `known`, `heads` and `noteHeads`.
   *   It also has `me` (the user), `main` (the main currency), `monthDay`,
   *   and `may` (the changes that the member can make).
   * @throws Malformed if a field has an incorrect type.
   */
  async importView(hex: string): Promise<ImportView> {
    const ws = await this.open(hex);
    const columns = new Map(
      ws
        .entities('columns')
        .map(c => [
          wire.hex(readers.bytes(c.fields.account)),
          merged({id: wire.hex(c.id)}, idsOut(c.fields)),
        ])
    );
    const accounts = ws
      .entities('account')
      .filter(
        a =>
          !a.fields.closed && !LOAN_TYPES.includes(readers.str(a.fields.type))
      )
      .map(a => ({
        id: wire.hex(a.id),
        name: readers.str(a.fields.name, 'name'),
        type: readers.str(a.fields.type, 'type'),
        currency: readers.str(a.fields.currency, 'currency'),
        minor: readers.num(a.fields.minor, 'minor'),
        opened: readers.str(a.fields.opened, 'opened'),
        columns: columns.get(wire.hex(a.id)) ?? null,
      }));
    const own = new Set(accounts.map(a => a.id));
    const known: Array<{
      id: string;
      type: string;
      account: string;
      amount: number;
      date: string;
      waiting: boolean;
    }> = [];
    const noteHeads: Record<string, string> = {};
    for (const e of ws
      .liveEntries()
      .toSorted((a, b) =>
        readers.str(a.fields.date).localeCompare(readers.str(b.fields.date))
      )) {
      if (e.type === 'spend' && e.fields.head && e.fields.note)
        noteHeads[readers.str(e.fields.note).trim().toLowerCase()] = wire.hex(
          readers.bytes(e.fields.head)
        );
      const waiting =
        (e.type === 'spend' || e.type === 'income') &&
        e.fields.import !== undefined &&
        !ws.lastChangeAfter(e.type, e.id, 0);
      for (const [a, n] of effects(e.type, e.fields))
        if (own.has(wire.hex(a)))
          known.push({
            id: wire.hex(e.id),
            type: e.type,
            account: wire.hex(a),
            amount: n,
            date: readers.str(e.fields.date, 'date'),
            waiting,
          });
    }
    const heads = ws
      .entities('head')
      .filter(h => h.fields.kind !== HOME_KIND)
      .map(h => ({
        id: wire.hex(h.id),
        name: readers.str(h.fields.name, 'name'),
        currency: readers.str(h.fields.currency, 'currency'),
        kind: readers.str(h.fields.kind, 'kind'),
      }));
    /**
     * Tell if this member can do an action on a type of record.
     *
     * @param t - The type of the record.
     * @param a - The action. It is `create` if you do not give it.
     * @returns True if the rules let the member do the action.
     */
    const may = (t: string, a = 'create') =>
      rules.may(ws.state, this.userHex, t, a);
    return {
      accounts,
      known,
      heads,
      noteHeads,
      me: this.userHex,
      main: readers.optStr(ws.record()?.currency) ?? null,
      monthDay: readers.optNum(ws.record()?.month_day) ?? null,
      may: {
        import: may('import'),
        spend: may('spend'),
        refund: may('refund'),
        income: may('income'),
        transfer: may('transfer'),
        columns: may('columns'),
        joinSpend: may('spend', 'delete'),
        joinIncome: may('income', 'delete'),
        undo: may('import', 'update'),
      },
    };
  }

  /**
   * Save how to read the bank files of an account (4a).
   *
   * The first save makes the record. After that, a save replaces all of it.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param accountId - The ID of the account, as hex.
   * @param c - The columns: the amounts, the names, the date format and,
   *   if there is one, the decimal mark.
   * @throws ApiError if the device is offline.
   */
  async saveColumns(
    hex: string,
    accountId: string,
    c: {
      amounts: string;
      names: Record<string, string>;
      date_format: string;
      decimal?: string;
    }
  ): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    const had = ws.context().columnsFor(wire.fromHex(accountId));
    const fields = {
      amounts: c.amounts,
      names: c.names,
      date_format: c.date_format,
      ...(c.decimal ? {decimal: c.decimal} : {}),
    }; // The fields keep the decimal mark (review A.1).
    if (had) await this.write(hex, 'columns', had, 'update', fields);
    else
      await this.write(hex, 'columns', f.newId(), 'create', {
        account: wire.fromHex(accountId),
        ...fields,
      });
  }

  /**
   * Save an import (2a): first its record, then its entries, 500 at a time.
   *
   * A join is a row that is the other half of an entry that is already
   * recorded (11a). The transfer replaces that entry.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param importPlan - The accounts, the entries and the joins of the import.
   * @returns The ID of the import as hex, and `done`. `done` is true if the
   *   device sent all the changes. If not, Resume continues the import (12a).
   * @throws ApiError if the device is offline.
   * @throws Error if a transfer is not valid. Then the device saves nothing.
   * @throws Malformed if a field has an incorrect type.
   */
  async saveImport(
    hex: string,
    importPlan: {
      accounts: string[];
      entries: Array<{type: string; fields: wire.Fields}>;
      joins: Array<{known: string; knownType: string; fields: wire.Fields}>;
    }
  ): Promise<{id: string; done: boolean}> {
    this.needOnline();
    const ws = await this.ws(hex);
    const id = f.newId();
    const rows = importPlan.entries.length + importPlan.joins.length;
    // Check each transfer before the save starts. If the rules refused a
    // transfer later, its joined entry could stay deleted, with no entry in
    // its place (review A.3). The check does not include the import, because
    // the import is not written yet. The other checks are the same.
    for (const t of [
      ...importPlan.entries.filter(e => e.type === 'transfer'),
      ...importPlan.joins,
    ]) {
      /**
       * Check the fields of a new transfer with the rules of the client.
       *
       * @param x - The fields of the transfer.
       * @returns The problem, or null if there is no problem.
       */
      const check = (x: wire.Fields) =>
        contentProblem(
          ws.hex,
          'transfer',
          wire.hex(f.newId()),
          'create',
          x,
          {exists: false, deleted: false, fields: undefined},
          RULES_VERSION,
          ws.context()
        );
      // A transfer of an import does not need an amount in the main currency
      // (version 24). Thus the check accepts a transfer that has only that
      // problem.
      const problem =
        check(idsIn(t.fields)) && check({...idsIn(t.fields), amount_main: 1});
      if (problem)
        throw new Fault('transfer_rows', {
          date: readers.str(t.fields.date),
          problem,
        });
    }
    this.toOutbox(ws, 'import', id, 'create', {
      accounts: importPlan.accounts.map(wire.fromHex),
      rows,
    });
    const changes: Array<[string, Bytes, string, wire.Fields]> = [
      ...importPlan.entries.map((e): [string, Bytes, string, wire.Fields] => [
        entryType(e.type),
        f.newId(),
        'create',
        {...idsIn(e.fields), import: id},
      ]),
      ...importPlan.joins.flatMap(
        (j): Array<[string, Bytes, string, wire.Fields]> => {
          const t = f.newId();
          // Delete the known entry only after its transfer is in. `join` names
          // the transfer. The engine removes `join` before it sends the change.
          return [
            ['transfer', t, 'create', {...idsIn(j.fields), import: id}],
            [
              entryType(j.knownType),
              wire.fromHex(j.known),
              'delete',
              {join: t},
            ],
          ];
        }
      ),
    ];
    this.enqueue(ws, id, changes);
    return {id: wire.hex(id), done: await this.drain(hex)};
  }

  /**
   * Add changes to the import queue of a workspace, in one transaction.
   *
   * @param ws - The workspace.
   * @param importId - The ID of the import that the changes are for.
   * @param changes - The changes. Each change has a type, an entity ID, an
   *   action and the fields.
   * @throws The database error, after the rollback.
   */
  private enqueue(
    ws: Workspace,
    importId: Bytes,
    changes: Array<[string, Bytes, string, wire.Fields]>
  ): void {
    this.db.exec('begin');
    try {
      // Put the changes after the rows that already wait under this import.
      // Then no row collides (review A.17). Such rows occur if an undo starts
      // while the import still saves.
      const from = Number(
        this.db.selectValue(
          'select coalesce(max(n) + 1, 0) from import_queue where workspace_id = ? and import_id = ?',
          [ws.id, importId]
        )
      );
      changes.forEach(([type, entity, action, fields], n) =>
        this.db.exec({
          sql: 'insert into import_queue (workspace_id, import_id, n, entity_type, entity_id, action, payload) values (?, ?, ?, ?, ?, ?, ?)',
          bind: [
            ws.id,
            importId,
            from + n,
            type,
            entity,
            action,
            wire.encode(fields),
          ],
        })
      );
      this.db.exec('commit');
    } catch (e) {
      this.db.exec('rollback');
      throw e;
    }
  }

  /**
   * Send the changes in the import queue, SEND_MAX at a time.
   *
   * Each batch goes out of the queue when it goes into the outbox. The engine
   * drops a change that is no longer valid. For example, a member deleted its
   * budget head in the meantime.
   *
   * This method is also the Resume of the page (12a), for an import or undo
   * that stopped. It also tries when the device is marked offline, because
   * the drop in the connection can be over.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns True when the queue is empty and the device sent the outbox.
   *   False if the device is offline, or if the transfers of a batch do not go.
   * @throws The error of a change, if it is not a refusal.
   * @throws The error of the sync, if it is not an `offline` ApiError.
   */
  async drain(hex: string): Promise<boolean> {
    const ws = await this.ws(hex);
    let stalled = 0;
    for (;;) {
      const batch = this.db.selectObjects(
        'select * from import_queue where workspace_id = ? order by import_id, n limit ?',
        [ws.id, SEND_MAX]
      );
      let waiting = 0;
      if (batch.length) {
        this.db.exec('begin');
        try {
          for (const r of batch) {
            const fields = wire.decode(readers.bytes(r.payload));
            const join = readers.optBytes(fields.join);
            delete fields.join;
            try {
              // Delete a joined entry only after its transfer is in the Log. If
              // the server refused the transfer, the entry stays (review A.16).
              const logged = join
                ? ws.db.selectValue(
                    "select deleted from entities where entity_type = 'transfer' and entity_id = ?",
                    [join]
                  )
                : 0;
              if (
                logged === undefined &&
                ws
                  .unsent()
                  .some(
                    u =>
                      u.entity_type === 'transfer' &&
                      wire.equal(u.entity_id, join!)
                  )
              ) {
                waiting += 1;
                continue;
              }
              if (logged === 0)
                this.toOutbox(
                  ws,
                  readers.str(r.entity_type),
                  readers.bytes(r.entity_id),
                  readers.str(r.action),
                  fields
                );
            } catch (e) {
              if (!(e instanceof Refused)) throw e;
            }
            this.db.exec({
              sql: 'delete from import_queue where workspace_id = ? and import_id = ? and n = ?',
              bind: [ws.id, readers.bytes(r.import_id), readers.num(r.n)],
            });
          }
          this.db.exec('commit');
        } catch (e) {
          this.db.exec('rollback');
          // The rows of the batch went out of the outbox with the rollback.
          ws.forgetUnsent();
          throw e;
        }
        this.emit({type: 'workspace', id: hex});
      }
      try {
        await this.sync(hex);
      } catch (e) {
        if (e instanceof ApiError && e.code === 'offline') return false;
        throw e;
      }
      if (!batch.length)
        return !this.db.selectValue(
          'select 1 from outbox where workspace_id = ? limit 1',
          [ws.id]
        );
      stalled = waiting === batch.length ? stalled + 1 : 0;
      // The transfers of the batch did not go. Resume tries again.
      if (stalled > 1) return false;
    }
  }

  /**
   * List the imports of a workspace.
   *
   * Each import has these data:
   * - The names of its accounts.
   * - The number of rows that it saved.
   * - The number of its entries that the Log holds.
   * - The number of its entries that this device must still send.
   * - The number of entries that the undo of the import deleted.
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The imports. Each import also has the number of its rows in the
   *   queue, the member who made it, and the time.
   * @throws Malformed if a field has an incorrect type.
   */
  async imports(hex: string): Promise<ImportSummary[]> {
    const ws = await this.open(hex);
    const [saved, unsent] = [
      new Map<string, number>(),
      new Map<string, number>(),
    ];
    for (const e of ws.liveEntries()) {
      if (e.fields.import === undefined) continue;
      const k = wire.hex(readers.bytes(e.fields.import));
      // This is the same as `entity()`, without one query for each entry.
      const m = e.pending ? unsent : saved;
      m.set(k, (m.get(k) ?? 0) + 1);
    }
    const counts = this.db.selectObjects(
      "select import_id, count(*) as n, sum(action = 'create') as rows from import_queue where workspace_id = ? group by import_id",
      [ws.id]
    );
    const queued = new Map(
      counts.map(r => [wire.hex(readers.bytes(r.import_id)), readers.num(r.n)])
    );
    const queuedRows = new Map(
      counts.map(r => [
        wire.hex(readers.bytes(r.import_id)),
        readers.num(r.rows),
      ])
    );
    // Each entry that the log ever had for an import, deleted ones too. The
    // fields of a deleted entry stay (review B.1.10).
    const logged = new Map<string, number>();
    for (const r of ws.db.selectObjects(
      "select value, count(*) as n from fields where field = 'import' group by value"
    )) {
      const v = wire.decode(readers.bytes(r.value)).v;
      if (v instanceof Uint8Array) logged.set(wire.hex(v), readers.num(r.n));
    }
    const now = Date.now();
    return ws.entities('import').map(i => {
      const k = wire.hex(i.id);
      const made = ws.creator('import', i.id);
      const rows = readers.num(i.fields.rows, 'rows');
      const undone = readers.optNum(i.fields.undone, 'undone') ?? null;
      const mine = (queued.get(k) ?? 0) + (unsent.get(k) ?? 0) > 0;
      return {
        id: k,
        accounts: readers
          .listOf(i.fields.accounts, readers.bytes)
          .map(a => this.accountName(ws, a)),
        rows,
        saved: saved.get(k) ?? 0,
        queued: queued.get(k) ?? 0,
        queuedRows: queuedRows.get(k) ?? 0,
        unsent: unsent.get(k) ?? 0,
        undone,
        by: made ? wire.hex(made.author) : null,
        at: made?.at ?? null,
        // A different device still sends its rows: the log has fewer than it
        // said, in the first day (review B.1.10).
        arriving:
          undone === null &&
          !mine &&
          (logged.get(k) ?? 0) < rows &&
          made?.at != null &&
          now - made.at < ARRIVING_MS,
      };
    });
  }

  /**
   * Show what an undo of an import will do (15a).
   *
   * The undo removes the entries of the import that no person changed since.
   * The changed entries stay. A transfer that the import joined with an
   * entry recorded before also stays, because that entry is gone. Such a
   * transfer has one side that is not in the accounts of the import.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param importId - The ID of the import, as hex.
   * @returns `gone`, the entries that the undo removes, as `type:id`. Also
   *   `stay`, the entries that stay, each with its cause and the name of the
   *   member who changed it.
   * @throws Error if there is no such import.
   * @throws Malformed if a field has an incorrect type.
   */
  async undoView(hex: string, importId: string): Promise<UndoView> {
    const ws = await this.open(hex);
    const imp = ws.entity('import', wire.fromHex(importId));
    if (!imp) throw new Fault('import_gone');
    const importAccounts = new Set(
      readers.listOf(imp.fields.accounts, readers.bytes).map(wire.hex)
    );
    const gone: string[] = [];
    const stay = [];
    for (const e of ws.liveEntries()) {
      if (
        e.fields.import === undefined ||
        wire.hex(readers.bytes(e.fields.import)) !== importId
      )
        continue;
      const changed = ws.lastChangeAfter(e.type, e.id, 0);
      const joined =
        e.type === 'transfer' &&
        effects(e.type, e.fields).some(
          ([a]) => !importAccounts.has(wire.hex(a))
        );
      if (changed || joined || ws.entity(e.type, e.id)?.pending) {
        const a = ws.entity('account', effects(e.type, e.fields)[0][0])?.fields;
        stay.push(
          merged(entryRow(this.entryJson(ws, e.type, e.id)), {
            currency: readers.optStr(a?.currency, 'currency'),
            minor: readers.optNum(a?.minor, 'minor'),
            why: joined && !changed ? 'joined' : 'changed',
            changedBy: changed ? wire.hex(changed.author) : null,
          })
        );
      } else gone.push(`${e.type}:${wire.hex(e.id)}`);
    }
    const names = await this.nameMap(
      hex,
      ws,
      new Set(stay.flatMap(r => (r.changedBy ? [r.changedBy] : [])))
    );
    return {
      gone,
      stay: stay.map(r =>
        merged(r, {
          changedByName: (r.changedBy && names[r.changedBy]?.name) ?? null,
        })
      ),
    };
  }

  /**
   * Undo an import (15a, earners).
   *
   * Delete the entries that no person changed since, 500 at a time. Then tell
   * how many entries went.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param importId - The ID of the import, as hex.
   * @returns The number of entries that the undo removes, and `done`. `done`
   *   is true if the device sent all the changes.
   * @throws ApiError if the device is offline.
   * @throws Refused if the role of the user does not let the user undo.
   * @throws Error if there is no such import.
   */
  async undoImport(
    hex: string,
    importId: string
  ): Promise<{undone: number; done: boolean}> {
    this.needOnline();
    const ws = await this.ws(hex);
    if (!rules.may(ws.state, this.userHex, 'import', 'update'))
      throw new Refused('your role does not let you do this', 'not_allowed');
    const imp = (await this.imports(hex)).find(i => i.id === importId);
    if (imp?.arriving)
      throw new Refused(
        'a different device sends the rows of this import now. Try again when the import is complete',
        'import_arriving'
      );
    const {gone} = await this.undoView(hex, importId);
    const id = wire.fromHex(importId);
    this.enqueue(ws, id, [
      ...gone.map((k): [string, Bytes, string, wire.Fields] => [
        k.split(':')[0],
        wire.fromHex(k.split(':')[1]),
        'delete',
        {},
      ]),
      ['import', id, 'update', {undone: gone.length}],
    ]);
    return {undone: gone.length, done: await this.drain(hex)};
  }

  /**
   * List the imported spends that still have no budget head (14a).
   *
   * The newest spend is first. A spend on a closed budget head also needs a
   * budget head (3a, PR 2). This applies if the date of the spend is in the
   * month of the close or after it.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param today - The date of today.
   * @returns `rows`, the spends. Also `recent`, the recent budget heads that
   *   the user can give to the spends.
   * @throws Malformed if a field has an incorrect type.
   */
  async headless(hex: string, today = localDay()): Promise<HeadlessView> {
    const ws = await this.open(hex);
    const day = monthDays(ws.record());
    const closed = new Map(
      [...this.allMonths(ws, today)]
        .filter(([, x]) => x.stop?.how === 'close' && !x.stop.open)
        .map(([h, x]) => [
          h,
          {
            at: readers.str(x.stop!.from),
            first: monthStart(readers.str(x.fields.from), day),
          },
        ])
    );
    const countsIn = this.countsIn(ws, await this.budget(hex, today), day);
    /**
     * Tell if a spend is on a closed budget head, in its month or later.
     *
     * @param e - The spend.
     * @returns True if the spend needs a new budget head.
     * @throws Malformed if a field has an incorrect type.
     */
    const late = (e: {fields: wire.Fields}) => {
      // A budget head that took over can also be closed since (review A.11).
      const c = e.fields.head
        ? closed.get(
            countsIn(
              wire.hex(readers.bytes(e.fields.head)),
              readers.str(e.fields.date)
            ).head
          )
        : undefined;
      return !!c && flowMonth(readers.str(e.fields.date), c.first, day) >= c.at;
    };
    const rows = ws
      .entities('spend')
      .filter(e => e.fields.head === undefined || late(e))
      .map(e => {
        const a = ws.entity('account', readers.bytes(e.fields.account))?.fields;
        return merged(entryRow(this.entryJson(ws, 'spend', e.id)), {
          currency: readers.optStr(a?.currency, 'currency'),
          minor: readers.optNum(a?.minor, 'minor'),
        });
      })
      .toSorted(byDateDesc);
    const recent: string[] = [];
    for (const e of ws
      .entities('spend')
      .toSorted((a, b) =>
        readers.str(b.fields.date).localeCompare(readers.str(a.fields.date))
      )) {
      const h = readers.optBytes(e.fields.head);
      if (
        h &&
        !recent.includes(wire.hex(h)) &&
        ws.entity('head', h) &&
        !ws.entity('head', h)!.deleted
      )
        recent.push(wire.hex(h));
      if (recent.length === 6) break;
    }
    return {rows, recent};
  }

  /**
   * Give one budget head to a set of imported spends, and send them together.
   *
   * This is review C.4.7. Spends work offline.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param ids - The IDs of the spends, as hex.
   * @param head - The ID of the budget head, as hex.
   * @throws The error of the sync, if it is not an `offline` ApiError.
   */
  async giveHead(hex: string, ids: string[], head: string): Promise<void> {
    for (const id of ids)
      await this.write(
        hex,
        'spend',
        wire.fromHex(id),
        'update',
        {head: wire.fromHex(head)},
        false
      );
    await this.sync(hex).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
  }

  // Groups, budget heads, moves, the month's day and the ratio of Home need a
  // connection. The IDs go in and come out as hex.

  /**
   * Add a group.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param name - The name of the group.
   * @param colour - The color of the group.
   * @returns The ID of the new group, as hex.
   * @throws ApiError if the device is offline.
   */
  async addGroup(hex: string, name: string, colour: string): Promise<string> {
    this.needOnline();
    const id = f.newId();
    await this.write(hex, 'group', id, 'create', {name, colour});
    return wire.hex(id);
  }

  /**
   * Change the name or the color of a group.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the group, as hex.
   * @param changes - The new name, the new color, or both.
   * @throws ApiError if the device is offline.
   */
  editGroup(
    hex: string,
    id: string,
    changes: {name?: string; colour?: string}
  ): Promise<void> {
    this.needOnline();
    return this.write(hex, 'group', wire.fromHex(id), 'update', changes);
  }

  /**
   * Delete a group.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the group, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteGroup(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'group', wire.fromHex(id), 'delete', {});
  }

  /**
   * Add a budget head.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param h - The fields: name, group, currency and kind. Then `amount`,
   *   `every`, or `target` and `by`. Also `shares` as [{member, part}], to
   *   use in place of the ratio of Home.
   * @returns The ID of the new budget head, as hex.
   * @throws ApiError if the device is offline.
   * @throws Malformed if a field has an incorrect type.
   */
  async addHead(hex: string, h: wire.Fields): Promise<string> {
    this.needOnline();
    const id = f.newId();
    await this.write(hex, 'head', id, 'create', {
      ...headIn(h),
      minor: minorUnits(readers.str(h.currency)),
    });
    return wire.hex(id);
  }

  /**
   * Change a budget head.
   *
   * A new kind clears the fields that do not apply now. The engine cannot
   * remove a field. It can only set the field to none.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the budget head, as hex.
   * @param changes - The fields to change.
   * @throws ApiError if the device is offline.
   */
  editHead(hex: string, id: string, changes: wire.Fields): Promise<void> {
    this.needOnline();
    const none: wire.Fields = changes.kind !== undefined ? PLAN_NONE : {};
    return this.write(
      hex,
      'head',
      wire.fromHex(id),
      'update',
      headIn({...none, ...changes})
    );
  }

  /**
   * Delete a budget head.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the budget head, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteHead(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'head', wire.fromHex(id), 'delete', {});
  }

  // --- debts between members (build.md, Step 4, part 2) ----------------------

  /**
   * Record that a member paid for other members.
   *
   * There is one debt for each part, and the debts share a batch (1a). The
   * engine leaves out the part of the payer (7a). A debt needs a connection,
   * as each new record does, except a spend.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param d - The fields: paid_by (a member), parts [{member, amount}],
   *   currency, date and note.
   * @returns The IDs of the new debts, as hex.
   * @throws ApiError if the device is offline.
   * @throws Refused if no part is for a member other than the payer.
   */
  async addDebt(
    hex: string,
    d: {
      paid_by: string;
      parts: Array<{member: string; amount: number}>;
      currency: string;
      date: string;
      note?: string;
    }
  ): Promise<string[]> {
    this.needOnline();
    const ws = await this.ws(hex);
    const parts = d.parts.filter(x => x.member !== d.paid_by && x.amount > 0);
    if (!parts.length)
      throw new Refused(
        'pick who it was for, other than whoever paid',
        'missing_field'
      );
    const batch = f.newId();
    const ids = parts.map(() => f.newId());
    const each = parts.map((x): wire.Fields => ({
      paid_by: wire.fromHex(d.paid_by),
      paid_for: wire.fromHex(x.member),
      amount: x.amount,
      currency: d.currency,
      minor: minorUnits(d.currency),
      date: d.date,
      ...(d.note ? {note: d.note} : {}),
      ...(parts.length > 1 ? {batch} : {}),
      recorded_by: this.account!.user_id,
    }));
    each.forEach((x, i) => this.toOutbox(ws, 'debt', ids[i], 'create', x));
    this.emit({type: 'workspace', id: hex});
    await this.sync(hex).catch(e => {
      if (!(e instanceof ApiError && e.code === 'offline')) throw e;
    });
    return ids.map(wire.hex);
  }

  /**
   * Change the amount, the date or the note of a debt (5a).
   *
   * The members of the debt do not change.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the debt, as hex.
   * @param changes - The fields to change.
   * @throws ApiError if the device is offline.
   */
  editDebt(hex: string, id: string, changes: wire.Fields): Promise<void> {
    this.needOnline();
    return this.write(hex, 'debt', wire.fromHex(id), 'update', changes);
  }

  /**
   * Delete a debt.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the debt, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteDebt(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'debt', wire.fromHex(id), 'delete', {});
  }

  /**
   * Settle up between two members.
   *
   * The transfer goes first. Then the settling goes, and it names the
   * transfer (2a). If the server refuses the settling, the engine removes the
   * transfer.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param s - The fields: paid_by, paid_to, amount, currency, date and
   *   note. For a transfer, also from and to (the IDs of the accounts).
   * @returns The ID of the settling, as hex.
   * @throws ApiError if the device is offline.
   * @throws The error of the transfer or of the settling.
   * @throws Malformed if a field has an incorrect type.
   */
  async settleUp(
    hex: string,
    s: {
      paid_by: string;
      paid_to: string;
      amount: number;
      currency: string;
      date: string;
      note?: string;
      from?: string;
      to?: string;
    }
  ): Promise<string> {
    this.needOnline();
    const id = f.newId();
    const fields: wire.Fields = {
      paid_by: wire.fromHex(s.paid_by),
      paid_to: wire.fromHex(s.paid_to),
      amount: s.amount,
      currency: s.currency,
      minor: minorUnits(s.currency),
      date: s.date,
      ...(s.note ? {note: s.note} : {}),
      recorded_by: this.account!.user_id,
    };
    if (s.from) {
      const t = await this.addEntry(hex, 'transfer', {
        from: s.from,
        to: readers.str(s.to, 'to'),
        amount: s.amount,
        date: s.date,
        ...(s.note ? {note: s.note} : {}),
      });
      try {
        await this.write(hex, 'settle', id, 'create', {
          ...fields,
          transfer: wire.fromHex(t),
        });
      } catch (e) {
        await this.deleteEntry(hex, 'transfer', t).catch(() => {});
        throw e;
      }
    } else await this.write(hex, 'settle', id, 'create', fields);
    return wire.hex(id);
  }

  /**
   * Delete a settling.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the settling, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteSettle(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'settle', wire.fromHex(id), 'delete', {});
  }

  /**
   * Show the debts between members (9a).
   *
   * The engine nets each pair and currency. The oldest is first (3a). Each
   * pair has its debts and settlings. The result also has the names and tells
   * if all the debts are settled. The names are as the members signed them.
   * The engine keeps a name after its member leaves (7a).
   *
   * @param hex - The ID of the workspace, as hex.
   * @returns The pairs, `allSquare`, the names, the active members and the
   *   user.
   */
  async debts(hex: string): Promise<DebtsView> {
    const ws = await this.open(hex);
    // One query for each type, not for each record (review C.4.14).
    const made = new Map(['debt', 'settle'].map(t => [t, ws.creators(t)]));
    /**
     * Get the seq of the change that made a record.
     *
     * @param type - The type of the record.
     * @param id - The ID of the record.
     * @returns The seq, or `Number.MAX_SAFE_INTEGER` if the record is not
     *   sent yet.
     */
    const at = (type: string, id: Bytes) =>
      // A record that is not sent yet goes last.
      made.get(type)!.get(wire.hex(id))?.seq ?? Number.MAX_SAFE_INTEGER;
    /**
     * Get the debts or the settlings, with the fields that the netting needs.
     *
     * @param type - `debt` or `settle`.
     * @returns The records.
     */
    const rec = (type: string) =>
      ws.entities(type).map(e =>
        merged(idsOut(e.fields), {
          id: wire.hex(e.id),
          seq: at(type, e.id),
          paid_by: wire.hex(readers.bytes(e.fields.paid_by, 'paid_by')),
          amount: readers.num(e.fields.amount, 'amount'),
          currency: readers.str(e.fields.currency, 'currency'),
          date: readers.str(e.fields.date, 'date'),
        })
      );
    const debts = rec('debt').map(x =>
      merged(x, {paid_for: readers.str(x.paid_for, 'paid_for')})
    );
    const settles = rec('settle').map(x =>
      merged(x, {paid_to: readers.str(x.paid_to, 'paid_to')})
    );
    const pairs = netDebts(debts, settles);
    const people = new Set(pairs.flatMap(p => [p.a, p.b]));
    for (const [id, m] of ws.state.members) if (m.active) people.add(id);
    const names = await this.nameMap(hex, ws, people);
    const members = [...ws.state.members]
      .filter(([, m]) => m.active)
      .map(([id]) => id);
    return {
      pairs: pairs.map(p => ({
        ...p,
        minor: minorUnits(p.currency),
        left: undefined,
        debts: p.debts.map(d => ({
          ...d,
          left: p.left.get(d.id) ?? 0,
          settled: !p.left.get(d.id),
        })),
        settles: p.settles,
      })),
      allSquare: allSquare(pairs),
      names,
      members,
      me: this.userHex,
    };
  }

  // --- history and restore (build.md, Step 4, part 1) ------------------------

  /**
   * Get the changes of a record. The oldest change is first.
   *
   * Each change tells who made it, when, and each field that it changed,
   * with the old and the new value. The names of accounts, budget heads,
   * groups and persons are as they were at that change. The amounts are in
   * their own currency.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param type - The type of the record.
   * @param id - The ID of the record, as hex.
   * @returns The changes, `deleted` (true if the record is deleted now), and
   *   `now`, the fields that a restore brings back.
   * @throws Error if records of that type have no history.
   * @throws Malformed if a field has an incorrect type.
   */
  async history(hex: string, type: string, id: string): Promise<HistoryView> {
    const ws = await this.open(hex);
    if (
      ![
        ...ENTRY_TYPES,
        'head',
        'group',
        'account',
        ...DEBT_TYPES,
        'rule',
      ].includes(type)
    )
      throw new Fault('no_history');
    const eid = wire.fromHex(id);
    const all = ws.applied(type, eid);
    const names = await this.nameMap(
      hex,
      ws,
      new Set(all.map(c => wire.hex(c.author)))
    );
    const main = readers.optStr(ws.record()?.currency);
    const changes = [];
    let was: wire.Fields = {};
    for (const c of all) {
      const now = {...was, ...c.fields};
      /**
       * Show a value of a field in words, as it was at this change.
       *
       * @param k - The name of the field.
       * @param v - The value.
       * @returns The value in words, or null if there is no value.
       */
      const named = (k: string, v: wire.Value | undefined): string | null =>
        v === undefined
          ? null
          : this.historyValue(ws, type, k, v, now, c.seq, main);
      const fields =
        c.action === 'update' || c.action === 'restore'
          ? Object.keys(c.fields)
              .filter(
                k =>
                  !HISTORY_SKIP.includes(k) && !wire.same(was[k], c.fields[k])
              )
              .map(k => ({
                field: k,
                from: named(k, was[k]),
                to: named(k, c.fields[k]),
              }))
          : [];
      const summary =
        c.action === 'create'
          ? Object.keys(now)
              .filter(k => !HISTORY_SKIP.includes(k))
              .map(k => ({field: k, to: named(k, now[k])}))
          : [];
      const by = wire.hex(c.author);
      changes.push({
        seq: c.seq,
        action: c.action,
        by,
        byName: names[by]?.name ?? null,
        byIsUsername: names[by]?.username ?? false,
        at: c.at,
        fields: c.action === 'create' ? summary : fields,
      });
      was = now;
    }
    // This is what a restore brings back: the fields as they were last
    // changed, with the names that they have today (the note of 2b).
    const today = Object.keys(was)
      .filter(k => !HISTORY_SKIP.includes(k))
      .map(k => ({
        field: k,
        to: this.historyValue(
          ws,
          type,
          k,
          was[k],
          was,
          Number.MAX_SAFE_INTEGER,
          main
        ),
      }));
    return {deleted: !!ws.entity(type, eid)?.deleted, changes, now: today};
  }

  /**
   * Show one value of a history in words.
   *
   * An ID becomes the name that it had at seq. An amount is in its currency.
   * A date is as the database keeps it.
   *
   * @param ws - The workspace.
   * @param type - The type of the record.
   * @param k - The name of the field.
   * @param v - The value.
   * @param rec - The fields of the record at that change.
   * @param seq - The seq of the change.
   * @param main - The main currency, if there is one.
   * @returns The value in words. It is an empty string for a list, and for
   *   an ID in a different field.
   * @throws Malformed if a field has an incorrect type.
   */
  private historyValue(
    ws: Workspace,
    type: string,
    k: string,
    v: wire.Value,
    rec: wire.Fields,
    seq: number,
    main?: string
  ): string {
    /**
     * Get the name of a record as it was at seq.
     *
     * @param t - The type of the record.
     * @param x - The ID of the record.
     * @returns The name, or null if there is no name.
     * @throws Malformed if a field has an incorrect type.
     */
    const at = (t: string, x: wire.Value) =>
      x instanceof Uint8Array
        ? (readers.optStr(ws.fieldsAt(t, x, seq).fields.name) ?? null)
        : null;
    if (v instanceof Uint8Array) {
      if (['account', 'from', 'to', 'loan'].includes(k) && type !== 'head')
        return at('account', v) ?? this.accountName(ws, v) ?? 'an account';
      if (k === 'head') return at('head', v) ?? 'a budget head';
      if (k === 'group') return at('group', v) ?? 'a group';
      if (k === 'whose' || DEBT_PEOPLE.includes(k))
        return (
          at('profile', v) ??
          readers.optStr(ws.entity('profile', v)?.fields.name) ??
          'a member'
        );
      return '';
    }
    if (typeof v === 'number' && HISTORY_AMOUNTS.includes(k)) {
      const cur =
        k === 'amount_main'
          ? main
          : k === 'amount_head'
            ? readers.optStr(
                ws.entity('head', readers.bytes(rec.head))?.fields.currency
              )
            : k === 'amount_to'
              ? this.accountCurrency(ws, readers.bytes(rec.to))
              : type === 'head' ||
                  type === 'account' ||
                  DEBT_TYPES.includes(type)
                ? readers.str(rec.currency)
                : this.accountCurrency(
                    ws,
                    readers.bytes(rec.account ?? rec.from ?? rec.loan)
                  );
      return cur ? formatAmount(v, cur, minorUnits(cur)) : String(v);
    }
    if (typeof v === 'boolean') return v ? 'yes' : 'no';
    if (typeof v === 'string' || typeof v === 'number') return String(v);
    // A list (shares, choices, terms) shows as changed, without its values.
    return '';
  }

  /**
   * Bring back a deleted record as it was (version 15).
   *
   * The record is checked as if it were new. If the group of a budget head is
   * also deleted, the group comes back first. The budget head starts again
   * empty from next month. A member who can add the record can restore it,
   * online.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param type - The type of the record.
   * @param id - The ID of the record, as hex.
   * @param today - The date of today.
   * @throws ApiError if the device is offline.
   * @throws Refused if records of that type cannot be restored.
   * @throws Malformed if a field has an incorrect type.
   */
  async restore(
    hex: string,
    type: string,
    id: string,
    today = localDay()
  ): Promise<void> {
    this.needOnline();
    if (!RESTORABLE.includes(type))
      throw new Refused(
        'that change is not valid (not_restorable)',
        'not_restorable'
      );
    const eid = wire.fromHex(id);
    if (type === 'head') {
      const ws = await this.open(hex);
      const group = readers.optBytes(ws.entity('head', eid)?.fields.group);
      if (group && ws.entity('group', group)?.deleted)
        await this.write(hex, 'group', group, 'restore', {});
      const day = monthDays(ws.record());
      await this.write(hex, type, eid, 'restore', {
        from: nextStart(monthStart(today, day), day),
      });
      return;
    }
    await this.write(hex, type, eid, 'restore', {});
  }

  /**
   * Add a move of money between budget heads.
   *
   * A move does not change. To change it, delete it and make it again.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param m - The fields: from and to, amount, date and note. From and to
   *   are budget heads. Leave one out for "Not yet given to a budget head".
   * @returns The ID of the new move, as hex.
   * @throws ApiError if the device is offline.
   */
  async addMove(hex: string, m: wire.Fields): Promise<string> {
    this.needOnline();
    const id = f.newId();
    await this.write(hex, 'move', id, 'create', idsIn(m));
    return wire.hex(id);
  }

  /**
   * Delete a move.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the move, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteMove(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'move', wire.fromHex(id), 'delete', {});
  }

  /**
   * Record money that a long-term budget head already had in an account (6b).
   *
   * This record does not change. To change it, delete it and add it again
   * (12a).
   *
   * @param hex - The ID of the workspace, as hex.
   * @param x - The fields: head, account and amount.
   * @returns The ID of the new record, as hex.
   * @throws ApiError if the device is offline.
   */
  async addHeld(hex: string, x: wire.Fields): Promise<string> {
    this.needOnline();
    const id = f.newId();
    await this.write(hex, 'held', id, 'create', idsIn(x));
    return wire.hex(id);
  }

  /**
   * Delete a record of money that a budget head already had.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param id - The ID of the record, as hex.
   * @throws ApiError if the device is offline.
   */
  deleteHeld(hex: string, id: string): Promise<void> {
    this.needOnline();
    return this.write(hex, 'held', wire.fromHex(id), 'delete', {});
  }

  /**
   * Record the answer for a target that is reached, or whose month ended short.
   *
   * The answer goes into the draft for next month (18b, 1a in the checklist).
   * If there is no draft, the engine starts one for it. The answer counts
   * from that month after the draft is made live. The month of the question
   * gets nothing (1b, round 2). This works offline.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param headId - The ID of the budget head, as hex.
   * @param c - The answer: {month, choice, target?, by?}.
   * @param today - The date of today.
   * @returns The ID of the draft, as hex.
   * @throws Error if the budget head is not there, or if its month does not
   *   wait for an answer. Also if a draft has an answer for a later month.
   *   Each means that a member answered first, on this device or a different
   *   one.
   * @throws Error from `draftFor` or `planHead`, for example if the draft
   *   cannot change now.
   * @throws Malformed if a field has an incorrect type.
   */
  async answerTarget(
    hex: string,
    headId: string,
    c: wire.Fields,
    today = localDay()
  ): Promise<string> {
    const ws = await this.open(hex);
    const b = await this.budget(hex, today);
    const h = b.heads.find(x => x.id === headId);
    const w = h?.months.find(m => m.start === c.month && m.state === 'waiting');
    if (
      !h ||
      !w ||
      (this.draftAnswers(ws).get(headId)?.month ?? '') > readers.str(c.month)
    )
      // The answer came here, or on another device first.
      throw new Fault('answered_first');
    const {month: _m, ...answer} = c;
    const draft = await this.draftFor(
      hex,
      ws,
      today,
      clip(
        `${h.name} ${w.ask === 'short' ? 'fell short' : 'reached its target'}`,
        NAME_MAX
      )
    );
    await this.planHead(hex, draft, headId, {answer});
    return draft;
  }

  /**
   * Find the draft for next month, or start one.
   *
   * The draft is the newest draft that is not live yet. If there is none,
   * the engine starts a new one with this reason.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param ws - The workspace.
   * @param today - The date of today.
   * @param reason - The reason for a new draft.
   * @returns The ID of the draft, as hex.
   */
  protected async draftFor(
    hex: string,
    ws: Workspace,
    today: string,
    reason: string
  ): Promise<string> {
    const day = monthDays(ws.record());
    const next = nextStart(monthStart(today, day), day);
    const have = ws
      .entities('draft')
      .filter(d => !d.fields.live && d.fields.month === next)
      .map(d => ({
        id: wire.hex(d.id),
        at: ws.creator('draft', d.id)?.at ?? Infinity,
      }))
      .toSorted((x, y) => x.at - y.at)
      .at(-1);
    return have?.id ?? this.startDraft(hex, next, reason, today);
  }

  /**
   * Set the month's day of a workspace.
   *
   * The user sets it one time, and the screen asks for a confirmation. A
   * personal workspace can have no record of its own yet.
   *
   * @param hex - The ID of the workspace, as hex.
   * @param day - The month's day.
   * @throws ApiError if the device is offline.
   */
  async setMonthDay(hex: string, day: number): Promise<void> {
    this.needOnline();
    const ws = await this.open(hex);
    await this.write(
      hex,
      'workspace',
      ws.id,
      ws.existing('workspace', ws.id).exists ? 'update' : 'create',
      {month_day: day}
    );
  }
}
